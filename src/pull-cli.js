import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {PullError, readClient, INTROSPECTION} from './pull-policy.js';
import {readWindowsCredentials} from './pull-credentials.js';
import {discoverCopy, restoreReferences, inspectLinks} from './pull-schema.js';

export function localClient(base, tenant, {fetchImpl = fetch} = {}) {
  let url;
  try { url = new URL(base); } catch { throw new PullError('Local address must be http://127.0.0.1:<port>.'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || typeof tenant !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant)) throw new PullError('Local address must be http://127.0.0.1:<port> and a valid tenant is required.');
  const path = url.origin + '/tenants/' + tenant + '/pull'; let token;
  async function call(action, values) {
    let response; let data;
    const timeoutMs = action === 'commit' || action === 'delete' ? 120000 : 15000;
    try {
      response = await fetchImpl(path + '/' + action, {method: values ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: values ? {'Content-Type': 'application/json', 'X-LDA-Pull-Token': token ?? ''} : {}, ...(values ? {body: JSON.stringify(values)} : {})});
      data = await response.json();
    } catch { throw new PullError('Local Graph is unreachable. Start it on 127.0.0.1 and retry.'); }
    if (!response.ok) { const error = new PullError(data.message ?? 'Local pull operation failed.'); error.status = response.status; throw error; }
    if (data.token) token = data.token;
    return data;
  }
  return {status: () => call('status'), action: (action, values = {}) => call(action, values)};
}

/** Remote work happens only in this developer process, never in a query handler or service. */
export async function runPull({local, resume = false, replace = false, allowed = false, confirm = async () => false, output = console.log,
  credentialReader = readWindowsCredentials, clientOptions = {}, tenant}) {
  const status = await local.status(); const config = status.config;
  if (!config) throw new PullError('no remote set');
  if (!config.allowed) {
    output(status.notice);
    output(`Remote origin receiving your ${config.mode} credentials: ${config.remote}`);
    if (!allowed && !await confirm(`I’m allowed (${config.remote})`, ['yes', 'cancel'])) return {result: 'cancelled'};
  }
  let begun;
  try { begun = await local.action('begin', {resume, replace, allowed: true, revision: config.revision}); }
  catch (error) {
    if (error.status !== 412 || !error.message.startsWith('Local changes')) throw error;
    output('Local changes found. Choose “replace local” or “cancel”.');
    if (!await confirm('replace local', ['replace local', 'cancel'])) return {result: 'cancelled'};
    begun = await local.action('begin', {resume, replace: true, allowed: true, revision: config.revision});
  }
  const {lease} = begun; let stage = begun.stage;
  try {
    if (stage.progress?.complete === true) {
      const result = await local.action('commit', {lease});
      output(`Copied ${result.count} items into Local Graph from the completed local checkpoint.`);
      return result;
    }
    const credentials = await credentialReader(tenant, config.mode);
    const remote = readClient({...clientOptions, remote: config.remote, mode: config.mode, credentials});
    let restarts = 0;
    for (;;) {
      try {
        const introspection = await remote.graphql(INTROSPECTION);
        const copy = discoverCopy(introspection.data, config.languages);
        const model = config.mode === 'drafts' ? await remote.types(config.source) : copy.model;
        if (!model?.contentTypes || !model?.propertyTypes) throw new PullError('Remote content definitions are incomplete. Last good local copy kept.');
        const planSignature = JSON.stringify(copy.queries);
        if (stage.model && (JSON.stringify(stage.model) !== JSON.stringify(model) || stage.planSignature !== planSignature)) {
          output('Remote schema changed. Restarting the staged copy; the served copy is unchanged.');
          await local.action('stage', {lease, restart: true}); stage = {};
        }
        const limitations = config.mode === 'published'
          ? ['Single key cannot read REST content definitions. The model is reconstructed from query introspection; index/search settings and inaccessible fields are not copied.', ...copy.omissions]
          : copy.omissions;
        const report = stage.report ? {...stage.report, limitations} : {unresolvedLinks: [], limitations};
        if (!stage.report) await local.action('stage', {lease, model, report, planSignature});
        else await local.action('stage', {lease, model, planSignature});
        const identities = new Set(stage.docIds ?? Object.keys(stage.docs ?? {}));
        let rootIndex = stage.progress?.rootIndex ?? 0;
        for (; rootIndex < copy.queries.length; rootIndex++) {
          const plan = copy.queries[rootIndex]; let cursor = stage.progress?.rootIndex === rootIndex ? stage.progress.cursor : '';
          let seen = stage.progress?.rootIndex === rootIndex ? stage.progress.seen : 0;
          let total = stage.progress?.rootIndex === rootIndex ? stage.progress.total : null;
          const cursors = new Set();
          for (;;) {
            const result = (await remote.graphql(plan.query, {...plan.variables, cursor})).data?.[plan.root];
            if (!Array.isArray(result?.items) || !Number.isInteger(result.total) || result.total < 0 || (result.cursor != null && typeof result.cursor !== 'string')) throw new PullError('Remote returned an incomplete cursor page. Last good local copy kept.');
            total ??= result.total;
            if (total !== result.total) throw new PullError('Remote snapshot changed during enumeration. Restart the pull.');
            const pageLinks = [];
            const docs = result.items.map(item => {
              if (!item?._id || !item.__typename) throw new PullError('Remote item is missing its identity or type. Last good local copy kept.');
              if (identities.has(item._id)) throw new PullError('Remote returned duplicate content identities. Last good local copy kept.');
              identities.add(item._id);
              const doc = restoreReferences(item, model);
              if (config.mode === 'published') doc._rbac = ['r:Everyone:Read'];
              inspectLinks(doc, pageLinks, doc._id);
              return doc;
            });
            report.unresolvedLinks.push(...pageLinks);
            seen += docs.length;
            if (seen > total || (seen < total && (!docs.length || !result.cursor || result.cursor === cursor || cursors.has(result.cursor)))) throw new PullError('Remote cursor stopped before all items were copied. Last good local copy kept.');
            const done = seen === total;
            const progress = done ? {rootIndex: rootIndex + 1, cursor: '', seen: 0, total: null} : {rootIndex, cursor: result.cursor, seen, total};
            await local.action('stage', {lease, docs, progress, unresolvedLinks: pageLinks});
            if (done) break;
            cursors.add(result.cursor); cursor = result.cursor;
          }
          stage.progress = null;
        }
        await local.action('stage', {lease, progress: {complete: true}});
        const result = await local.action('commit', {lease});
        output(`Copied ${result.count} items into Local Graph. ${report.unresolvedLinks.length} unresolved external links; see the tenant pull report.`);
        return result;
      } catch (error) {
        if (error.code !== 'CURSOR_EXPIRED' || restarts++ >= 1) throw error;
        output('Remote cursor expired. Restarting the staged copy; the served copy is unchanged.');
        await local.action('stage', {lease, restart: true}); stage = {};
      }
    }
  } catch (error) {
    await local.action('fail', {lease}).catch(() => {});
    // Only our own fixed messages may reach terminals and service-independent diagnostics.
    throw error instanceof PullError ? error : new PullError('Pull failed. Last good local copy kept; use --resume to retry.');
  }
}

export async function main(args = process.argv.slice(2)) {
  const command = args.shift() ?? 'status'; const options = {};
  const flags = new Set(['resume', 'replace-local', 'allowed']);
  const names = new Set(['local', 'tenant', 'remote', 'client', 'source', 'languages', 'mode', ...flags]);
  while (args.length) {
    const arg = args.shift(); const key = arg?.slice(2);
    if (!arg?.startsWith('--') || !names.has(key) || key in options) throw new PullError('Unknown or duplicate pull option. See README: Copy from your Graph into Local Graph.');
    options[key] = flags.has(key) ? true : args.shift();
    if (options[key] == null) throw new PullError('A pull option is missing its value.');
  }
  const local = localClient(options.local ?? 'http://127.0.0.1:8082', options.tenant);
  const status = await local.status();
  if (command === 'status') { console.log(JSON.stringify({...status, token: undefined}, null, 2)); return; }
  if (command === 'configure') {
    await local.action('configure', {remote: options.remote, client: options.client, source: options.source ?? 'default', languages: options.languages?.split(',').filter(Boolean) ?? [], mode: options.mode ?? 'published'});
    console.log('Remote configured. No content has been copied.'); return;
  }
  if (command === 'delete') { console.log((await local.action('delete')).message); return; }
  if (command !== 'pull') throw new PullError('Command must be status, configure, pull or delete.');
  const result = await runPull({local, tenant: options.tenant, resume: options.resume, replace: options['replace-local'], allowed: options.allowed,
    confirm: async (prompt, choices) => {
      if (!process.stdin.isTTY) return false;
      const reader = createInterface({input: process.stdin, output: process.stdout});
      try { return (await reader.question(`${prompt} (${choices.join(' / ')}): `)).trim().toLowerCase() === choices[0]; }
      finally { reader.close(); }
    }});
  if (result.result === 'cancelled') console.log('Pull cancelled. No remote calls were made.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error instanceof PullError ? error.message : 'Pull failed. Last good local copy kept.'); process.exitCode = 1; });
}
