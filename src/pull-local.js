import {randomUUID, createHash} from 'node:crypto';
import {promises as fs, renameSync} from 'node:fs';
import {join, resolve, dirname, basename} from 'node:path';
import {Store} from './store.js';
import {buildSchema} from './schema.js';
import {validateSchema} from 'graphql';
import {PullError, remoteOrigin, noticeFor} from './pull-policy.js';
import {prepareSlotChanges} from './webhook-sender.js';

function fingerprint(store) {
  if (store.fingerprintRevision === store.revision && store.cachedFingerprint) return store.cachedFingerprint;
  const hash = createHash('sha256');
  hash.update(JSON.stringify(store.state.types) + '\n');
  for (const id of Object.keys(store.state.docs).sort()) hash.update(`${JSON.stringify(id)}:${store.state.docs[id].rawJson}\n`);
  hash.update(JSON.stringify(store.state.tombstones) + '\n');
  for (const slot of ['new', 'old']) {
    const data = store.state.slots[slot];
    if (!data) continue;
    hash.update(`${slot}:${JSON.stringify(data.types)}:${JSON.stringify(data.tombstones)}\n`);
    for (const id of Object.keys(data.docs).sort()) hash.update(`${slot}:${JSON.stringify(id)}:${data.docs[id].rawJson}\n`);
  }
  store.cachedFingerprint = hash.digest('hex');
  store.fingerprintRevision = store.revision;
  return store.cachedFingerprint;
}
// Existing saved configurations get a stable revision until their next explicit configure.
const configurationRevision = config => config.revision ?? createHash('sha256').update(JSON.stringify([config.remote, config.client, config.source, config.mode, config.languages])).digest('hex');
const stageFile = runtime => join(runtime.store.dataDir, 'pull-stage.json');
const stageLogFile = runtime => join(runtime.store.dataDir, 'pull-stage.ndjson');
const active = runtime => runtime.pullLease && runtime.pullLease.until > Date.now();
const fail = (message, status = 409) => { const error = new PullError(message); error.status = status; throw error; };
const childPath = (base, name) => {
  const target = resolve(base, name);
  if (dirname(target) !== resolve(base) || basename(target) !== name) fail('Unsafe pull data path.');
  return target;
};
const record = (runtime, result, count = 0) => {
  const pull = runtime.store.state.metadata.pull;
  pull.history = [...(pull.history ?? []), {source: pull.remote, client: pull.client, contentSource: pull.source, mode: pull.mode, languages: pull.languages, time: new Date().toISOString(), count, result}].slice(-50);
  runtime.store.changed({pull: true});
};

const MAX_REPORTED_LINKS = 1000;

async function loadStage(runtime) {
  if (runtime.pullStage) return runtime.pullStage;
  if (runtime.store.dataDir === ':memory:') return null;
  try {
    const raw = await fs.readFile(stageLogFile(runtime), 'utf8');
    const lastNewline = raw.lastIndexOf('\n');
    if (lastNewline < 0) return null;
    if (lastNewline < raw.length - 1) await fs.writeFile(stageLogFile(runtime), raw.slice(0, lastNewline + 1));
    const lines = raw.slice(0, lastNewline).split('\n').filter(Boolean);
    if (!lines.length) return null;
    const first = JSON.parse(lines[0]);
    if (!first?.header) throw new Error('Invalid stage header');
    const stage = {...first.header, docs: {}, progress: null};
    for (let i = 1; i < lines.length; i++) {
      const entry = JSON.parse(lines[i]);
      if (entry.model) stage.model = entry.model;
      if (entry.planSignature) stage.planSignature = entry.planSignature;
      if (entry.report) stage.report = {...entry.report, unresolvedLinks: [...(entry.report.unresolvedLinks ?? [])]};
      for (const link of entry.links ?? []) {
        stage.report ??= {unresolvedLinks: [], limitations: []};
        if (stage.report.unresolvedLinks.length < MAX_REPORTED_LINKS) stage.report.unresolvedLinks.push(link);
        else stage.report.unresolvedLinksTruncated = true;
      }
      for (const doc of entry.docs ?? []) {
        if (doc?._id) Object.defineProperty(stage.docs, doc._id, {value: doc, enumerable: true, configurable: true, writable: true});
      }
      if (entry.progress !== undefined) stage.progress = entry.progress;
    }
    runtime.pullStage = stage;
    return stage;
  } catch (error) { if (error.code === 'ENOENT') return null; fail('Staged pull is unreadable. Delete pulled data before starting again.'); }
}
async function initStageLog(runtime, stage) {
  runtime.pullStage = stage;
  if (runtime.store.dataDir === ':memory:') return;
  await fs.mkdir(runtime.store.dataDir, {recursive: true});
  const header = {before: stage.before, generation: stage.generation, identity: stage.identity};
  const tmp = stageLogFile(runtime) + '.tmp';
  await fs.writeFile(tmp, JSON.stringify({header}) + '\n');
  await fs.rename(tmp, stageLogFile(runtime));
}
async function appendStageBatch(runtime, batch) {
  if (runtime.store.dataDir === ':memory:') return;
  await fs.mkdir(runtime.store.dataDir, {recursive: true});
  await fs.appendFile(stageLogFile(runtime), JSON.stringify(batch) + '\n');
}
async function removeStage(runtime) {
  runtime.pullStage = null;
  if (runtime.store.dataDir !== ':memory:') {
    for (const file of [stageFile(runtime), stageFile(runtime) + '.tmp', stageLogFile(runtime), stageLogFile(runtime) + '.tmp']) await fs.rm(file, {force: true});
  }
}

export async function pullStatus(runtime) {
  const saved = runtime.store.state.metadata.pull;
  const config = saved ? {...saved, revision: configurationRevision(saved)} : null;
  return {config, message: !config ? 'no remote set' : config.last ? 'Remote content copied' : 'no remote content',
    notice: config ? noticeFor(config) : null, running: Boolean(active(runtime))};
}

/** Local data-only IPC. Remote keys never enter this module or the server process. */
export async function pullAction(runtime, action, values, {host = '127.0.0.1'} = {}) {
  if (host !== '127.0.0.1') fail('Pull requires HOST=127.0.0.1. No remote calls were made.', 403);
  if (runtime.pullOperation) fail('A pull operation is already running for this site.');
  runtime.pullOperation = true;
  try { return await perform(runtime, action, values); }
  finally { runtime.pullOperation = false; }
}

async function perform(runtime, action, values) {
  const store = runtime.store; let config = store.state.metadata.pull;
  if (action === 'configure') {
    if (active(runtime)) fail('A pull is already running for this site.');
    if (store.cmsSynced || (!config && (store.state.metadata.liveTypesMethod || Object.keys(store.state.journals).length || Object.keys(store.state.jobs).length))) fail(`CMS-synced content cannot be replaced. Create a separate tenant such as ${runtime.tenant.id}-pull; keep CMS synchronization on ${runtime.tenant.id}.`);
    const remote = remoteOrigin(values.remote);
    const client = typeof values.client === 'string' ? values.client.trim() : '';
    const source = values.source ?? 'default'; const mode = values.mode ?? 'published';
    const languages = values.languages ?? [];
    if (!client || client.length > 120 || !['published', 'drafts'].includes(mode) || !/^[a-zA-Z0-9_-]{1,100}$/.test(source) ||
        !Array.isArray(languages) || languages.some(value => !/^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(value))) fail('Invalid pull configuration.', 400);
    // Confirm again when the source or visibility changes; never reuse a checkpoint from another remote.
    config = {...config, remote, client, source, mode, languages, revision: randomUUID(), allowed: false,
      normalTenant: runtime.tenant.id.endsWith('-pull') ? runtime.tenant.id.slice(0, -5) : 'your normal CMS tenant', history: config?.history ?? []};
    store.state.metadata.pull = config; store.changed({pull: true}); await store.flush({onlyIfChanged: true});
    await removeStage(runtime); return pullStatus(runtime);
  }
  if (!config) fail('no remote set', 400);
  if (action === 'begin') {
    if (active(runtime)) fail('A pull is already running for this site.');
    const revision = configurationRevision(config);
    if (values.revision !== revision) fail('Pull configuration changed. Review the current configuration and confirm again.');
    if (!config.allowed && values.allowed !== true) fail(noticeFor(config) + ' Confirm “I’m allowed” before pulling.', 412);
    const localChanges = config.last ? (config.lastGeneration !== (config.localGeneration ?? 0) || config.lastFingerprint !== fingerprint(store)) : Object.keys(store.state.docs).length || Object.keys(store.state.types).length || Object.keys(store.state.slots).length;
    if (localChanges && values.replace !== true) fail('Local changes found. Choose “replace local” or “cancel”.', 412);
    const before = fingerprint(store); const generation = config.localGeneration ?? 0;
    let stage = values.resume ? await loadStage(runtime) : null;
    if (stage && (stage.before !== before || stage.generation !== generation || stage.identity !== revision)) fail('Local content or pull configuration changed since the interrupted pull. Start a new pull after choosing replace local.');
    const fresh = !stage;
    stage ??= {before, generation, identity: revision, docs: {}, progress: null};
    const lease = randomUUID(); runtime.pullLease = {id: lease, revision, until: Date.now() + 300000};
    config.allowed = true; store.changed({pull: true});
    const docIds = Object.keys(stage.docs);
    record(runtime, 'running', docIds.length);
    if (fresh) await initStageLog(runtime, stage);
    await store.flush({onlyIfChanged: true});
    const {docs: _docs, ...clientStage} = stage;
    return {lease, stage: {...clientStage, docIds}};
  }
  if (action === 'delete') {
    if (active(runtime)) fail('A pull is running. Cancel it before deleting pulled data.');
    // This dedicated tenant contains only pulled content and local experiments on that content.
    store.reset(); store.state.metadata.pull = {...config, allowed: false, last: null, history: []};
    runtime.log.clear(); runtime.rebuild(); await store.flush(); await removeStage(runtime);
    if (store.dataDir !== ':memory:') {
      // Old migration/quarantine files can contain the same client data. Keep no previous copy.
      for (const file of await fs.readdir(store.dataDir)) if (/^store\.(json|corrupt-)|^pull-next-/.test(file)) {
        await fs.rm(childPath(store.dataDir, file), {force: true, recursive: file.startsWith('pull-next-')});
      }
    }
    return pullStatus(runtime);
  }
  if (!active(runtime) || values.lease !== runtime.pullLease.id) fail('Pull lease expired or does not belong to this process. Resume the pull.');
  if (runtime.pullLease.revision !== configurationRevision(config)) fail('Pull configuration changed. Review the current configuration and confirm again.');
  runtime.pullLease.until = Date.now() + 300000;
  if (action === 'fail') {
    record(runtime, 'failed', Object.keys(runtime.pullStage?.docs ?? {}).length);
    runtime.pullLease = null; await store.flush({onlyIfChanged: true}); return {message: 'Pull failed; last good local copy kept. Resume is available.'};
  }
  if (action === 'stage') {
    let stage = await loadStage(runtime);
    if (values.docs?.length) {
      for (const doc of values.docs) {
        if (typeof doc?._id !== 'string' || !doc._id || !doc.__typename) fail('A remote content item is missing its identity or type.', 400);
      }
    }
    if (values.restart === true) {
      const restarted = {before: stage.before, generation: stage.generation, identity: stage.identity, docs: {}, progress: null};
      await initStageLog(runtime, restarted);
      stage = restarted;
    }
    const batch = {};
    if (values.model) batch.model = values.model;
    if (values.planSignature) batch.planSignature = values.planSignature;
    let nextReport = stage.report ? {...stage.report, unresolvedLinks: [...(stage.report.unresolvedLinks ?? [])]} : null;
    if (values.report) {
      const incoming = (Array.isArray(values.report.unresolvedLinks) ? values.report.unresolvedLinks : []).slice(0, MAX_REPORTED_LINKS);
      nextReport = {...values.report, unresolvedLinks: incoming};
      batch.report = nextReport;
    }
    if (Array.isArray(values.unresolvedLinks) && values.unresolvedLinks.length) {
      nextReport ??= {unresolvedLinks: [], limitations: []};
      const added = [];
      for (const link of values.unresolvedLinks) {
        if (nextReport.unresolvedLinks.length < MAX_REPORTED_LINKS) { nextReport.unresolvedLinks.push(link); added.push(link); }
        else nextReport.unresolvedLinksTruncated = true;
      }
      if (added.length) batch.links = added;
    }
    if (values.docs?.length) batch.docs = values.docs;
    if (values.progress !== undefined) batch.progress = values.progress;
    // Commit docs and progress cursor to disk first so a failed write never advances in-memory stage.
    if (Object.keys(batch).length) await appendStageBatch(runtime, batch);
    if (values.model) stage.model = values.model;
    if (values.planSignature) stage.planSignature = values.planSignature;
    if (nextReport) stage.report = nextReport;
    if (values.docs?.length) {
      for (const doc of values.docs) Object.defineProperty(stage.docs, doc._id, {value: doc, enumerable: true, configurable: true, writable: true});
    }
    if (values.progress !== undefined) stage.progress = values.progress;
    runtime.pullStage = stage;
    return {count: Object.keys(stage.docs).length};
  }
  if (action === 'commit') {
    const stage = await loadStage(runtime);
    if (!stage?.model || stage.progress?.complete !== true) fail('The staged copy is incomplete. Last good local copy kept.');
    const unchanged = () => {
      if (stage.identity !== configurationRevision(store.state.metadata.pull)) fail('Pull configuration changed. Review the current configuration and confirm again.');
      if (stage.before !== fingerprint(store) || stage.generation !== (config.localGeneration ?? 0)) fail('Local content changed during the pull. Last good local copy kept; start again and choose replace local.');
    };
    unchanged();
    const nextDir = store.dataDir === ':memory:' ? ':memory:' : childPath(store.dataDir, 'pull-next-' + randomUUID());
    const next = new Store({dataDir: nextDir, logger: {log() {}, error() {}}, tenant: runtime.tenant.id});
    let promoted = false;
    try {
      next.setTypes(stage.model);
      for (const doc of Object.values(stage.docs)) next.upsert(doc._id, doc);
      const errors = []; const candidate = buildSchema(stage.model, next, {logger: {error: message => errors.push(message)}});
      if (errors.length || validateSchema(candidate).length) fail('Copied definitions cannot build a valid local schema. Last good local copy kept.');
      const last = {source: config.remote, client: config.client, contentSource: config.source, mode: config.mode, languages: config.languages, time: new Date().toISOString(), count: Object.keys(stage.docs).length, result: 'success', report: stage.report ?? {unresolvedLinks: []}};
      const {report, ...summary} = last;
      const baseMetadata = {...next.state.metadata};
      const lastFingerprint = fingerprint(next);
      const previousDocs = store.state.docs;
      const syncTenantSettings = () => {
        const currentConfig = store.state.metadata.pull;
        const preserved = store.copyMetadata();
        delete preserved.pull; delete preserved.liveTypesUpdated; delete preserved.liveTypesMethod; delete preserved.newTypesUpdated; delete preserved.newTypesMethod; delete preserved.oldSlotSince;
        next.state.webhooks = [...store.state.webhooks];
        next.state.metadata = {...baseMetadata, ...preserved,
          pull: {...currentConfig, last, localGeneration: 0, lastGeneration: 0, lastFingerprint, history: [...currentConfig.history, summary].slice(-50)},
        };
        next.changed({pull: true});
      };
      await store.flush({onlyIfChanged: true});
      let syncedRevision = -1;
      let emitPullWebhooks = null;
      let journalPrepared = false;
      for (let pass = 0; pass < 2 && store.revision !== syncedRevision; pass++) {
        if (!active(runtime) || values.lease !== runtime.pullLease.id) fail('Pull lease expired or does not belong to this process. Resume the pull.');
        unchanged();
        syncedRevision = store.revision;
        syncTenantSettings();
        if (!journalPrepared && next.state.webhooks.length) {
          emitPullWebhooks = prepareSlotChanges(next, previousDocs, {pull: true});
          journalPrepared = true;
        }
        await next.flush();
      }
      if (!active(runtime) || values.lease !== runtime.pullLease.id) fail('Pull lease expired or does not belong to this process. Resume the pull.');
      unchanged();
      const unsavedLateSettings = store.revision !== syncedRevision;
      if (unsavedLateSettings) {
        syncTenantSettings();
        if (!journalPrepared && next.state.webhooks.length) {
          emitPullWebhooks = prepareSlotChanges(next, previousDocs, {pull: true});
          journalPrepared = true;
        }
      }
      // Atomic disk promotion followed synchronously by the in-memory swap. Serving never sees staging.
      if (store.dataDir !== ':memory:') renameSync(join(nextDir, 'store.ndjson'), join(store.dataDir, 'store.ndjson'));
      store.state = next.state; store.cmsSynced = false; store.revision++;
      if (unsavedLateSettings) store.changed({pull: true});
      else store.savedRevision = store.revision;
      promoted = true;
      runtime.rebuild(); runtime.pullLease = null;
      if (emitPullWebhooks) emitPullWebhooks(store);
      await removeStage(runtime).catch(() => store.logger.error('Pull committed; stale checkpoint cleanup failed. Delete pulled data when finished.'));
      return last;
    } finally {
      next.dispose();
      if (nextDir !== ':memory:') await fs.rm(nextDir, {recursive: true, force: true}).catch(error => {
        if (!promoted) throw error;
        store.logger.error('Pull committed; staging folder cleanup failed. Delete pulled data when finished.');
      });
    }
  }
  fail('Unknown pull action.', 400);
}
