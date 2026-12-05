import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile, readdir, writeFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {graphql, parse, visit, print, introspectionFromSchema, buildSchema as buildRemoteSchema} from 'graphql';
import {Store} from '../src/store.js';
import {buildSchema} from '../src/schema.js';
import {effectiveModel} from '../src/model.js';
import {readClient, assertReadRequest, FIRST_PULL_NOTICE} from '../src/pull-policy.js';
import {readWindowsCredentials} from '../src/pull-credentials.js';
import {localClient, runPull} from '../src/pull-cli.js';
import {discoverCopy} from '../src/pull-schema.js';
import {RequestLog} from '../src/request-log.js';
import {tenants, A, B, basic} from './tenant-helpers.js';
import {quiet, gateway} from './helpers.js';

// Entirely invented schema, content and credentials. No captured traffic or real service access.
const SINGLE = 'synthetic-public-key-only';
const APP = 'synthetic-developer-app';
const SECRET = 'synthetic-developer-secret-only';
const MODEL = effectiveModel({languages: ['en', 'sv'], contentTypes: {
  CopyPage: {contentType: ['_Content'], properties: {Heading: {type: 'String', searchable: true}, Related: {type: 'ContentReference'}, Image: {type: 'String'}, Body: {type: 'RichText'}}},
}});
const makeDoc = (id, locale = 'en', status = 'Published') => ({_id: id, __typename: 'CopyPage', Heading: 'Synthetic ' + id,
  Heading___searchable: 'Synthetic ' + id,
  _rbac: ['r:Everyone:Read'], _metadata: {__typename: 'InstanceMetadata', key: id, locale, version: '7', status, displayName: id, types: ['CopyPage', '_Content', '_Item'], lastModified: '2026-01-01T00:00:00Z'},
  Related: {__typename: 'ContentReference', key: 'one', item: 'one'}, Image: '/local-image.png', Body: {__typename: 'RichText', html: '<p>Synthetic body</p>', json: {test: true}}});
const QUERY = '{CopyPage(locale:en, orderBy:{_id:ASC}){items{_id Heading _metadata{key locale status version} Related{item{_id}} Body{html json}} total}}';
const normalize = value => JSON.parse(JSON.stringify(value));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const nativeFetch = globalThis.fetch;
const blockedOrigins = new Set(); const blockedAttempts = [];
const onlyLoopback = async (url, options) => {
  const address = new URL(url);
  assert.equal(address.hostname, '127.0.0.1', 'outbound network blocked');
  if (blockedOrigins.has(address.origin)) { blockedAttempts.push(address.origin); throw new Error('Synthetic remote network is blocked'); }
  return nativeFetch(url, options);
};
// Node isolates this test file in its own process. Every real fetch here must stay on loopback.
globalThis.fetch = onlyLoopback;

async function fakeRemote(t, {pageSize = 1, hook = () => null, docs = [makeDoc('one'), makeDoc('two'), makeDoc('sv', 'sv'), makeDoc('draft', 'en', 'Draft')]} = {}) {
  const store = new Store({dataDir: ':memory:', logger: quiet}); store.setTypes(MODEL);
  docs.forEach(doc => store.upsert(doc._id, doc));
  const schema = buildSchema(MODEL, store, {logger: quiet}); const calls = [];
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const call = {method: req.method, path: req.url, body, authorization: req.headers.authorization}; calls.push(call);
    const override = await hook(call, calls);
    if (override?.disconnect) { req.socket.destroy(); return; }
    if (override?.delay) await sleep(override.delay);
    if (res.destroyed) return;
    res.setHeader('Content-Type', 'application/json');
    if (override?.status) { res.writeHead(override.status, override.headers); res.end(JSON.stringify(override.body ?? {message: 'synthetic refusal'})); return; }
    if (override?.body) { res.end(JSON.stringify(override.body)); return; }
    if (req.method === 'GET') { res.end(JSON.stringify(MODEL)); return; }
    let query = body.query;
    const paging = query.includes('query LdaCopy');
    if (paging) query = print(visit(parse(query), {Argument(node) { if (node.name.value === 'cursor') return null; if (node.name.value === 'limit') return {...node, value: {kind: 'IntValue', value: '1000'}}; }, VariableDefinition(node) { if (node.variable.name.value === 'cursor') return null; }}));
    const result = await graphql({schema, source: query, variableValues: body.variables, contextValue: {auth: req.headers.authorization?.startsWith('Basic') ? 'basic' : 'single', headers: {}, slot: 'live'}});
    if (paging && result.data) {
      const offset = body.variables.cursor ? Number(body.variables.cursor) : 0;
      for (const collection of Object.values(result.data)) {
        collection.items = collection.items.slice(offset, offset + pageSize);
        collection.cursor = offset + collection.items.length < collection.total ? String(offset + collection.items.length) : '';
      }
    }
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { store.dispose(); server.close(resolve); server.closeAllConnections(); }));
  return {url: `http://127.0.0.1:${server.address().port}`, calls, server, store, schema};
}

async function setup(t, remoteOptions = {}, gatewayOptions = {}) {
  const remote = await fakeRemote(t, remoteOptions); const gw = await tenants(t, gatewayOptions);
  const local = localClient(gw.base, B.id, {fetchImpl: onlyLoopback}); await local.status();
  await local.action('configure', {remote: remote.url, client: 'Synthetic Client', languages: ['en'], mode: 'published'});
  const waits = [];
  const options = {local, tenant: B.id, allowed: true, output() {}, credentialReader: async () => ({singleKey: SINGLE}),
    clientOptions: {fetchImpl: onlyLoopback, sleep: async ms => { waits.push(ms); }}};
  return {remote, gw, local, options, waits};
}

test('1. fresh install: command/status and dashboard say no remote set; outbound is blocked', async t => {
  const gw = await tenants(t); const local = localClient(gw.base, B.id, {fetchImpl: onlyLoopback}); let reads = 0;
  assert.equal((await local.status()).message, 'no remote set');
  await assert.rejects(runPull({local, credentialReader: () => { reads++; throw Error(); }}), /no remote set/);
  assert.equal(reads, 0); assert.match((await gw.request('/tenants/' + B.id)).data, /no remote set/);
});

test('2. published pull: query parity, languages, IDs, references, provenance and no drafts', async t => {
  const {remote, gw, local, options} = await setup(t);
  await local.action('configure', {remote: remote.url, client: 'Synthetic Client', languages: ['en', 'sv']});
  const result = await runPull(options); assert.equal(result.count, 3);
  for (const query of [QUERY, '{_Content(locale:sv){items{_id _metadata{locale}} total}}', '{CopyPage(locale:ALL,where:{Heading:{match:"Synthetic"}},orderBy:{Heading:ASC}){items{_id Heading} total facets{Heading{ name count }}}}']) {
    const expected = await graphql({schema: remote.schema, source: query, contextValue: {auth: 'single', headers: {}, slot: 'live'}});
    const actual = await gw.gql(query, {}, {auth: 'epi-single ' + B.singleKey});
    assert.equal(actual.errors, undefined); assert.deepEqual(normalize(actual.data), normalize(expected.data));
  }
  assert.deepEqual(Object.keys(gw.server.tenants.get(B.id).store.state.docs).sort(), ['one', 'sv', 'two']);
  assert.equal((await local.status()).config.last.result, 'success');
  assert.match((await gw.request('/tenants/' + B.id)).data, /Remote content|Copied/);
  assert.ok(remote.calls.every(call => call.method === 'POST' && call.path === '/content/v2'));
});

test('drafts require own AppKey + Secret; definitions use the single allowlisted GET', async t => {
  const {remote, gw, local, options} = await setup(t);
  await local.action('configure', {remote: remote.url, client: 'Synthetic Client', mode: 'drafts', languages: ['en'], source: 'synthetic'});
  await runPull({...options, credentialReader: async () => ({appKey: APP, secret: SECRET})});
  assert.equal(Object.keys(gw.server.tenants.get(B.id).store.state.docs).length, 3);
  assert.ok(remote.calls.some(call => call.path === '/api/content/v3/types?id=synthetic' && call.method === 'GET'));
  assert.ok(remote.calls.every(call => call.authorization === 'Basic ' + Buffer.from(APP + ':' + SECRET).toString('base64')));
  const search = '{CopyPage(locale:en,where:{_fulltext:{match:"Synthetic"}},orderBy:{_id:ASC}){items{_id} total}}';
  const expected = await graphql({schema: remote.schema, source: search, contextValue: {auth: 'basic', headers: {}, slot: 'live'}});
  assert.deepEqual(normalize((await gw.gql(search, {}, {auth: basic(B)})).data), normalize(expected.data));
  assert.throws(() => readClient({remote: remote.url, mode: 'drafts', credentials: {singleKey: SINGLE}}), /credential is missing/);
});

test('3. remote unreachable: pull fails within timeout; site still runs on last good copy', async t => {
  let offline = false;
  const {remote, gw, options} = await setup(t, {hook: () => offline ? {disconnect: true} : null});
  await runPull(options); const before = normalize(gw.server.tenants.get(B.id).store.state.docs);
  offline = true; const started = performance.now();
  await assert.rejects(runPull({...options, clientOptions: {...options.clientOptions, timeoutMs: 100}}), /Remote unreachable/);
  assert.ok(performance.now() - started < 2000);
  assert.deepEqual(normalize(gw.server.tenants.get(B.id).store.state.docs), before);
  assert.equal((await gw.gql(QUERY, {}, {auth: 'epi-single ' + B.singleKey})).data.CopyPage.total, 2);
  assert.ok(remote.calls.length > 0);
});

test('4. slow remote and 401/403/429 fail clearly without changing served content', async t => {
  let refusal;
  const {gw, options} = await setup(t, {hook: () => refusal}); await runPull(options);
  const before = normalize(gw.server.tenants.get(B.id).store.state.docs);
  for (const status of [401, 403, 429]) {
    refusal = {status}; await assert.rejects(runPull(options), new RegExp(String(status)));
    assert.deepEqual(normalize(gw.server.tenants.get(B.id).store.state.docs), before);
  }
  refusal = {delay: 200}; await assert.rejects(runPull({...options, clientOptions: {...options.clientOptions, timeoutMs: 30}}), /timed out/);
  assert.deepEqual(normalize(gw.server.tenants.get(B.id).store.state.docs), before);
});

test('4. 1 request/second default and Retry-After seconds/date are honored', async () => {
  let now = 100000; const starts = []; const waits = []; let request = 0;
  const client = readClient({remote: 'https://synthetic.invalid', credentials: {singleKey: SINGLE}, now: () => now,
    sleep: async ms => { waits.push(ms); now += ms; }, fetchImpl: async () => {
      starts.push(now); request++;
      return request < 3 ? new Response('{}', {status: 429, headers: {'Retry-After': request === 1 ? '2' : new Date(now + 4000).toUTCString()}}) : Response.json({data: {ok: true}});
    }});
  await client.graphql('{__typename}'); await client.graphql('{__typename}');
  assert.deepEqual(starts, [100000, 102000, 106000, 107000]); assert.ok(waits.includes(2000)); assert.ok(waits.includes(4000));
});

test('5. every actual request matches method/address/body allowlist; write-type requests never leave', async t => {
  const {remote, options} = await setup(t); await runPull(options);
  for (const call of remote.calls) assert.doesNotThrow(() => assertReadRequest(remote.url, call.method, call.path, call.body));
  let sent = 0; const client = readClient({remote: remote.url, credentials: {singleKey: SINGLE}, sleep: async () => {}, fetchImpl: async () => { sent++; throw Error(); }});
  for (const query of ['mutation {deleteAll}', 'subscription {event}', 'query {__typename} mutation {deleteAll}', 'mutation Hidden {publish}', 'query Q {__typename}\nmutation R {reindex}']) await assert.rejects(client.graphql(query), /query operation/);
  assert.equal(sent, 0);
  for (const [method, path, body, mode] of [['DELETE', '/account'], ['POST', '/_stream', {index: {}}], ['POST', '/api/content/v3/types', {}], ['PUT', '/api/content/v3/types', {}], ['GET', '/api/content/v3/types?id=x', null, 'published'], ['POST', '/content/v2?auth=x', {query: '{__typename}'}], ['POST', 'https://elsewhere.invalid/content/v2', {query: '{__typename}'}]]) assert.throws(() => assertReadRequest(remote.url, method, path, body, mode), /allowlist/);
  const source = await readFile(new URL('../src/pull-policy.js', import.meta.url), 'utf8');
  assert.match(source, /request\('POST', '\/content\/v2'/); assert.match(source, /request\('GET', '\/api\/content\/v3\/types/);
  assert.equal((source.match(/request\('/g) ?? []).length, 2, 'only two outbound call sites exist');
});

async function filesUnder(root) {
  const entries = await readdir(root, {withFileTypes: true}); const values = [];
  for (const entry of entries) { const file = join(root, entry.name); values.push(...(entry.isDirectory() ? await filesUnder(file) : [[file, await readFile(file, 'utf8')]])); }
  return values;
}

test('6. own credentials and derived Basic header never reach created data/log/request files', async t => {
  const {gw, local, options, remote} = await setup(t);
  await local.action('configure', {remote: remote.url, client: 'Synthetic Client', languages: ['en'], mode: 'drafts'});
  await runPull({...options, credentialReader: async () => ({appKey: APP, secret: SECRET})});
  await sleep(30); await gw.server.tenants.get(B.id).store.flush();
  const derived = Buffer.from(APP + ':' + SECRET).toString('base64');
  for (const [file, text] of await filesUnder(gw.root)) for (const value of [SINGLE, APP, SECRET, derived, 'Basic ' + derived]) assert.equal(text.includes(value), false, file);
  assert.equal(JSON.stringify(gw.server.recentRequests).includes(SECRET), false);
});

test('6. remote errors/echoes cannot leak credentials into terminal or staged data', async t => {
  const {gw, options} = await setup(t, {hook: () => ({body: {errors: [{message: SECRET + APP + SINGLE}]}})});
  const output = []; await assert.rejects(runPull({...options, output: value => output.push(value)}), /credential material/);
  for (const [, text] of await filesUnder(gw.root)) assert.equal(text.includes(SINGLE), false);
  assert.equal(output.join().includes(SINGLE), false);
});

test('6. Windows vault adapter uses CredRead under developer account; no secret in command arguments', async () => {
  let args;
  const credentials = await readWindowsCredentials(B.id, 'drafts', {platform: 'win32', spawnImpl: (program, values, settings) => {
    args = values; assert.equal(program, 'powershell.exe'); assert.equal(settings.windowsHide, true);
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => {};
    queueMicrotask(() => { child.stdout.write(JSON.stringify({username: APP, password: SECRET})); child.emit('close', 0); }); return child;
  }});
  assert.deepEqual(credentials, {appKey: APP, secret: SECRET}); assert.equal(args.join().includes(SECRET), false); assert.match(args.join(), /CredReadW/);
  await assert.rejects(readWindowsCredentials(B.id, 'published', {platform: 'linux'}), /Windows Credential Manager/);
});

test('7. first-pull legal notice is exact; cancel and first local data protection make zero remote calls', async t => {
  const {remote, local, gw, options} = await setup(t);
  const runtime = gw.server.tenants.get(B.id); runtime.store.upsert('local', makeDoc('local'));
  const messages = []; const result = await runPull({...options, allowed: false, output: line => messages.push(line), confirm: async () => false});
  assert.equal(result.result, 'cancelled'); assert.equal(messages[0], FIRST_PULL_NOTICE.replace('[client]', 'Synthetic Client').replace('[service]', 'Optimizely Graph'));
  assert.equal((await runPull({...options, confirm: async () => false})).result, 'cancelled');
  assert.equal(remote.calls.length, 0); assert.ok(runtime.store.state.docs.local);
  await runPull({...options, replace: true}); runtime.store.upsert('one', makeDoc('changed'));
  const count = remote.calls.length; assert.equal((await runPull({...options, confirm: async () => false})).result, 'cancelled');
  assert.equal(remote.calls.length, count); assert.equal(runtime.store.state.docs.one.raw.Heading, 'Synthetic changed');
});

test('8. one delete command removes all pulled content, checkpoints, old files and tenant logs', async t => {
  const {gw, local, options} = await setup(t); await runPull(options); await gw.gql(QUERY, {}, {auth: basic(B)});
  const folder = gw.server.tenants.get(B.id).store.dataDir;
  for (const file of ['store.json.migrated-synthetic', 'store.corrupt-synthetic.ndjson', 'pull-stage.json.tmp']) await writeFile(join(folder, file), 'Synthetic body');
  await mkdir(join(folder, 'pull-next-abandoned')); await writeFile(join(folder, 'pull-next-abandoned', 'client.json'), 'Synthetic body');
  assert.equal((await local.action('delete')).message, 'no remote content');
  const store = gw.server.tenants.get(B.id).store; assert.deepEqual(store.state.docs, {}); assert.deepEqual(store.state.types, {}); assert.deepEqual(store.state.slots, {});
  const page = (await gw.request('/tenants/' + B.id)).data; assert.match(page, /no remote content/);
  const files = await filesUnder(join(gw.root, 'data', B.id)); assert.ok(files.every(([file]) => !file.endsWith('pull-stage.json')));
  for (const [, text] of files) assert.equal(text.includes('Synthetic body'), false);
  assert.equal(gw.server.tenants.get(B.id).log.recent.some(entry => JSON.stringify(entry).includes('Synthetic body')), false);
});

test('9. interruption keeps last good copy; persistent checkpoint resumes and expired cursor restarts', async t => {
  let interrupt = false; let expire = false;
  const {gw, options, remote} = await setup(t, {hook: call => {
    if (!call.body?.query.includes('LdaCopy') || !call.body.variables.cursor) return;
    if (interrupt) return {disconnect: true};
    if (expire) { expire = false; return {body: {errors: [{message: 'synthetic cursor expired', extensions: {code: 'CURSOR_EXPIRED'}}]}}; }
  }});
  await runPull(options); const before = normalize(gw.server.tenants.get(B.id).store.state.docs); interrupt = true;
  await assert.rejects(runPull(options), /Remote unreachable/); assert.deepEqual(normalize(gw.server.tenants.get(B.id).store.state.docs), before);
  await new Promise(resolve => gw.server.close(resolve));
  const restarted = await gateway(t, gw.options);
  const local = localClient(restarted.base, B.id); options.local = local; interrupt = false;
  const calls = remote.calls.length; await runPull({...options, resume: true});
  assert.ok(remote.calls.slice(calls).some(call => call.body?.variables.cursor === '1'));
  interrupt = true; await assert.rejects(runPull(options)); interrupt = false; expire = true;
  await runPull({...options, resume: true}); assert.equal((await local.status()).config.last.count, 2);
});

test('10. site queries succeed while pulling; p95 below documented 250 ms', async t => {
  let slow = false;
  const {gw, options} = await setup(t, {hook: call => slow && call.body?.query.includes('LdaCopy') ? {delay: 120} : null});
  await runPull(options); slow = true; const pending = runPull(options); const latencies = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now(); const result = await gw.gql(QUERY, {}, {auth: 'epi-single ' + B.singleKey});
    latencies.push(performance.now() - start); assert.equal(result.data.CopyPage.total, 2); await sleep(4);
  }
  await pending; latencies.sort((a,b) => a-b); t.diagnostic(`Query p95 during pull: ${latencies[18].toFixed(2)} ms (limit 250 ms)`); assert.ok(latencies[18] < 250, `p95 ${latencies[18]} ms`);
});

test('11. 0 remote calls after a pull with outbound blocked; unresolved URL report covers HTML and fields', async t => {
  const doc = makeDoc('one'); doc.Image = 'https://synthetic-cdn.invalid/a.png'; doc.Body.html = '<img src="https://synthetic-cdn.invalid/b.png?signature=invented">';
  const {gw, options, remote, local} = await setup(t, {docs: [doc]}); await runPull(options);
  const count = remote.calls.length; const attempts = blockedAttempts.length; blockedOrigins.add(remote.url);
  t.after(() => blockedOrigins.delete(remote.url)); remote.server.closeAllConnections();
  await new Promise(resolve => remote.server.close(resolve));
  for (let i = 0; i < 5; i++) assert.equal((await gw.gql(QUERY, {}, {auth: 'epi-single ' + B.singleKey})).data.CopyPage.total, 1);
  await gw.request('/tenants/' + B.id); assert.equal(remote.calls.length - count, 0);
  assert.equal(blockedAttempts.length - attempts, 0, 'zero attempted remote requests after the pull');
  const report = (await local.status()).config.last.report;
  assert.deepEqual(report.unresolvedLinks.map(link => link.address).sort(), ['https://synthetic-cdn.invalid/a.png', 'https://synthetic-cdn.invalid/b.png']);
});

test('12. CMS sync remains separate; pulled site rejects CMS writes and CMS-synced site refuses pull', async t => {
  const {gw, options, remote} = await setup(t); await runPull(options);
  const before = normalize(gw.server.tenants.get(B.id).store.state.docs);
  assert.equal((await gw.request('/api/content/v3/types', {method: 'PUT', body: MODEL, auth: basic(A)})).status, 200);
  assert.equal((await gw.request('/_doc/cms', {method: 'POST', body: makeDoc('cms'), auth: basic(A)})).status, 200);
  const bulk = [{index: {_id: 'cms-bulk'}}, makeDoc('cms-bulk')].map(value => JSON.stringify(value)).join('\n') + '\n';
  const journal = await gw.request('/_stream', {method: 'POST', body: bulk, headers: {'Content-Type': 'application/x-ndjson'}, auth: basic(A)});
  assert.equal(journal.status, 200);
  assert.equal((await gw.request('/journal/indexing', {method: 'POST', body: {id: 'synthetic-cms-job', details: [{id: 'stream/' + journal.data.journalId}]}, auth: basic(A)})).status, 200);
  assert.equal((await gw.request('/journal/indexing/synthetic-cms-job/status', {auth: basic(A)})).data.status, 'Success');
  const cmsStore = gw.server.tenants.get(A.id).store; await cmsStore.flush();
  const reopened = new Store({dataDir: cmsStore.dataDir, logger: quiet}); t.after(() => reopened.dispose());
  assert.equal(reopened.cmsSynced, true, 'CMS provenance survives restart independently of slot metadata');
  assert.deepEqual(normalize(gw.server.tenants.get(B.id).store.state.docs), before);
  assert.equal((await gw.request('/_doc/cms', {method: 'POST', body: makeDoc('cms'), auth: basic(B)})).status, 409);
  const localA = localClient(gw.base, A.id); await localA.status();
  await assert.rejects(localA.action('configure', {remote: remote.url, client: 'Synthetic'}), /site-a-pull/);
});

test('pull requires 127.0.0.1, token and same origin; concurrent pulls and mid-pull edits are protected', async t => {
  const {gw, local, options} = await setup(t); const status = await local.status();
  assert.equal((await gw.request('/tenants/' + B.id + '/pull/begin', {method: 'POST', body: {allowed: true}})).status, 403);
  assert.equal((await gw.request('/tenants/' + B.id + '/pull/status', {headers: {Origin: 'https://synthetic.invalid'}})).status, 403);
  const lease = await local.action('begin', {allowed: true, revision: status.config.revision}); await assert.rejects(local.action('begin', {allowed: true, revision: status.config.revision}), /already running/);
  await local.action('fail', {lease: lease.lease});
  let edited = false;
  await assert.rejects(runPull({...options, clientOptions: {...options.clientOptions, fetchImpl: async (url, init) => {
    if (!edited && JSON.parse(init.body).query.includes('LdaCopy')) { edited = true; gw.server.tenants.get(B.id).store.upsert('edited', makeDoc('edited')); }
    return onlyLoopback(url, init);
  }}}), /changed during the pull/);
  assert.ok(gw.server.tenants.get(B.id).store.state.docs.edited); assert.ok(status.token);
  const external = await tenants(t, {host: '0.0.0.0', adminUser: 'synthetic', adminPassword: 'synthetic'});
  const response = await external.request('/tenants/' + B.id + '/pull/status', {auth: 'Basic ' + Buffer.from('synthetic:synthetic').toString('base64')});
  assert.equal(response.status, 403);
});

test('schema completeness fails explicitly rather than accepting unpageable or missing models', async t => {
  const remote = await fakeRemote(t); const introspection = introspectionFromSchema(remote.schema);
  const query = introspection.__schema.types.find(type => type.name === remote.schema.getQueryType().name);
  for (const field of query.fields) field.args = field.args.filter(arg => arg.name !== 'cursor');
  assert.throws(() => discoverCopy(introspection, ['en']), /cursor enumeration/);
  assert.throws(() => discoverCopy({}, ['en']), /usable schema/);
});

test('source changes and failed first pulls retain truthful provenance, history and local CLI address', async t => {
  let offline = true;
  const {gw, options, local, remote} = await setup(t, {hook: () => offline ? {disconnect: true} : null});
  await assert.rejects(runPull(options));
  let page = (await gw.request('/tenants/' + B.id)).data;
  assert.match(page, /Pull report and history/); assert.match(page, /failed/); assert.ok(page.includes('--local ' + gw.base));
  offline = false; await runPull(options); const last = (await local.status()).config.last;
  const other = await fakeRemote(t, {hook: () => ({disconnect: true})});
  await local.action('configure', {remote: other.url, client: 'Synthetic Other', languages: ['en']});
  await assert.rejects(runPull(options));
  assert.deepEqual((await local.status()).config.last, last);
  page = (await gw.request('/tenants/' + B.id)).data;
  assert.ok(page.includes('Source: ' + remote.url)); assert.ok(page.includes('Next pull: ' + other.url));
});

test('escaped credential echoes, redirects and long Retry-After never expose secrets or retry early', async t => {
  const echoed = JSON.stringify({data: {echo: SINGLE}}).replaceAll('s', '\\u0073');
  const client = readClient({remote: 'https://synthetic.invalid', credentials: {singleKey: SINGLE}, sleep: async () => {}, fetchImpl: async () => new Response(echoed)});
  await assert.rejects(client.graphql('{__typename}'), error => /credential material/.test(error.message) && !error.message.includes(SINGLE));
  let calls = 0;
  const limited = readClient({remote: 'https://synthetic.invalid', credentials: {singleKey: SINGLE}, sleep: async () => {}, fetchImpl: async () => { calls++; return new Response('{}', {status: 429, headers: {'Retry-After': '120'}}); }});
  await assert.rejects(limited.graphql('{__typename}'), /more than 60 seconds/); assert.equal(calls, 1);
  const {remote, options} = await setup(t, {hook: () => ({status: 302, headers: {Location: 'https://synthetic.invalid/stolen'}})});
  await assert.rejects(runPull(options), /redirected/); assert.equal(remote.calls.length, 1);
});

test('duplicate identities cause a failed pull, never a silently truncated committed copy', async t => {
  const {gw, options} = await setup(t, {hook: call => call.body?.query.includes('LdaCopy') && call.body.variables.cursor
    ? {body: {data: {CopyPage: {items: [makeDoc('one')], total: 2, cursor: ''}}}} : null});
  await assert.rejects(runPull(options), /duplicate content identities/);
  assert.deepEqual(gw.server.tenants.get(B.id).store.state.docs, {});
});

test('resume a completed checkpoint without any remote request or vault read after a commit interruption', async t => {
  const {options, local, remote} = await setup(t);
  await assert.rejects(runPull({...options, local: {...local, action: async (action, values) => {
    if (action === 'commit') throw new Error('synthetic local transport interruption before commit');
    return local.action(action, values);
  }}}), /Pull failed/);
  const count = remote.calls.length;
  const result = await runPull({...options, resume: true, credentialReader: () => { throw new Error('vault must not be read'); }});
  assert.equal(result.count, 2); assert.equal(remote.calls.length, count);
});

test('review P1: delayed query finish cannot restore deleted content to memory or disk logs', async t => {
  const {gw, local, options} = await setup(t); await runPull(options);
  const runtime = gw.server.tenants.get(B.id); let finish;
  gw.server.prependListener('request', (request, response) => {
    if (request.headers['x-query-name'] !== 'hold-finish') return;
    const emit = response.emit;
    response.emit = function(event, ...args) {
      if (event !== 'finish') return emit.call(this, event, ...args);
      finish = () => { response.emit = emit; emit.call(response, event, ...args); };
      return true;
    };
  });
  t.after(() => finish?.());
  const result = await gw.gql(QUERY, {}, {auth: basic(B), headers: {'X-Query-Name': 'hold-finish'}});
  assert.equal(result.errors, undefined); assert.ok(JSON.stringify(result).includes('Synthetic body'));
  assert.equal(typeof finish, 'function', 'query finish is held until after deletion');
  await local.action('delete');
  assert.deepEqual(runtime.store.state.docs, {}); assert.deepEqual(runtime.log.recent, []);
  finish(); finish = null;
  assert.deepEqual(runtime.log.recent, [], 'pre-deletion request must not append after clear');
  await gw.gql('{__typename}', {}, {auth: basic(B), headers: {'X-Query-Name': 'after-delete'}});
  assert.ok(runtime.log.recent.some(entry => entry.queryName === 'after-delete'), 'new requests still log');
  const reopened = new RequestLog(runtime.log.dir, quiet); reopened.load();
  assert.ok(reopened.recent.some(entry => entry.queryName === 'after-delete'));
  assert.equal(reopened.recent.some(entry => entry.queryName === 'hold-finish'), false);
  for (const [, text] of await filesUnder(runtime.log.dir)) assert.equal(text.includes('Synthetic body'), false);
});

test('review P1: configuration revision binds consent before credentials, remote reads or staging', async t => {
  const {local, options, remote, gw} = await setup(t);
  const original = (await local.status()).config;
  const other = await fakeRemote(t); let reads = 0;
  for (const change of [{remote: other.url}, {client: 'Synthetic Other Client'}, {mode: 'drafts'}, {source: 'other'}, {languages: ['sv']}, {}]) {
    await local.action('configure', original);
    const stale = (await local.status()).config;
    const racedLocal = {...local, action: async (action, values) => {
      if (action === 'begin') await local.action('configure', {...stale, ...change});
      return local.action(action, values);
    }};
    await assert.rejects(runPull({...options, local: racedLocal, credentialReader: async () => { reads++; return {singleKey: SINGLE}; }}), /configuration changed/i);
    const status = await local.status();
    assert.equal(status.config.allowed, false, 'confirmation for the old revision cannot authorize the new revision');
    assert.equal(status.running, false); assert.deepEqual(status.config.history, []);
    assert.equal(gw.server.tenants.get(B.id).pullStage ?? null, null);
  }
  assert.equal(reads, 0); assert.equal(remote.calls.length, 0); assert.equal(other.calls.length, 0);
  assert.deepEqual(gw.server.tenants.get(B.id).store.state.docs, {});
  await runPull(options);
  const status = await local.status(); assert.equal(status.config.last.client, original.client);
  assert.equal(status.config.last.source, original.remote); assert.equal(status.config.last.result, 'success');
});

test('review P1: replace-local confirmation cannot authorize a configuration changed during the prompt', async t => {
  const {local, options, remote, gw} = await setup(t);
  gw.server.tenants.get(B.id).store.upsert('local', makeDoc('local'));
  let prompts = 0; let reads = 0;
  await assert.rejects(runPull({...options, credentialReader: async () => { reads++; return {singleKey: SINGLE}; }, confirm: async () => {
    prompts++;
    await local.action('configure', {remote: remote.url, client: 'Synthetic Other Client', mode: 'drafts'});
    return true;
  }}), /configuration changed/i);
  assert.equal(prompts, 1); assert.equal(reads, 0); assert.equal(remote.calls.length, 0);
  const status = await local.status(); assert.equal(status.config.allowed, false); assert.equal(status.running, false);
  assert.equal(gw.server.tenants.get(B.id).store.state.docs.local.raw.Heading, 'Synthetic local');
});

test('review P2: published introspection preserves list dimensions through commit and local queries', async t => {
  const remoteSchema = buildRemoteSchema(`
    type Query { CopyPage(cursor: String!, limit: Int): Page! }
    type Page { items: [CopyPage!]!, cursor: String, total: Int! }
    type Metadata { key: String! }
    type Detail { label: String! }
    enum Choice { ALPHA BETA }
    type CopyPage {
      _id: String!, _metadata: Metadata!, Scalar: String!, Nullable: [String],
      Items: [String!]!, InnerRequired: [String!], OuterRequired: [String]!,
      Matrix: [[String!]!]!, Details: [Detail!]!, Choices: [Choice!]!
    }
  `);
  const fields = 'Scalar Nullable Items InnerRequired OuterRequired Matrix Details{label} Choices';
  const doc = {_id: 'lists', __typename: 'CopyPage', _metadata: {key: 'lists'}, Scalar: 'scalar', Nullable: ['alpha', null],
    Items: ['alpha', 'beta'], InnerRequired: ['alpha'], OuterRequired: ['beta', null], Matrix: [['alpha', 'beta'], []],
    Details: [{__typename: 'Detail', label: 'detail'}], Choices: ['ALPHA', 'BETA']};
  const query = `{CopyPage(cursor: ""){items{${fields}} total}}`;
  const expected = await graphql({schema: remoteSchema, source: query, rootValue: {CopyPage: {items: [doc], cursor: '', total: 1}}});
  assert.equal(expected.errors, undefined);
  const introspection = introspectionFromSchema(remoteSchema);
  const {local, options, gw} = await setup(t); const requests = [];
  const config = (await local.status()).config;
  await local.action('configure', {...config, languages: []});
  await runPull({...options, clientOptions: {...options.clientOptions, fetchImpl: async (url, init) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const body = JSON.parse(init.body); requests.push(body);
    return Response.json(body.query.includes('LdaCopy')
      ? {data: {CopyPage: {items: [doc], total: 1, cursor: ''}}} : {data: introspection});
  }}});
  const actual = await gw.gql(`{CopyPage{items{${fields}} total}}`, {}, {auth: basic(B)});
  assert.equal(actual.errors, undefined); assert.deepEqual(normalize(actual.data), normalize(expected.data));
  const properties = (await local.status()).config.last;
  assert.equal(properties.count, 1); assert.equal(requests.length, 2);
  const copied = gw.server.tenants.get(B.id).store.state.types.default.contentTypes.CopyPage.properties;
  assert.equal(copied.Items.type, '[String]'); assert.equal(copied.Matrix.type, '[[String]]');
  assert.equal(copied.Details.type, '[Detail]'); assert.equal(copied.Choices.type, '[String]');
});

test('omitted --languages copies all remote Locales enum values, stages docs incrementally and keeps request-log clear non-dirty', async t => {
  const {remote, gw, local, options} = await setup(t);
  await local.action('configure', {remote: remote.url, client: 'Synthetic Client', languages: [], mode: 'published'});
  const lines = []; const prompts = [];
  assert.equal((await runPull({...options, allowed: false, output: line => lines.push(line), confirm: async prompt => { prompts.push(prompt); return false; }})).result, 'cancelled');
  assert.ok(lines.some(line => line.includes(remote.url)));
  assert.ok(prompts[0].includes(remote.url));
  const result = await runPull(options);
  assert.equal(result.count, 3);
  const svQuery = await gw.gql('{CopyPage(locale:sv){items{_id} total}}', {}, {auth: 'epi-single ' + B.singleKey});
  assert.equal(svQuery.errors, undefined);
  assert.deepEqual(svQuery.data.CopyPage, {items: [{_id: 'sv'}], total: 1});
  assert.equal((await gw.request('/tenants/' + B.id + '/clear', {method: 'POST', body: {what: ['requests']}})).status, 200);
  // Clearing request logs is not a content edit, so the next pull runs without replace-local confirmation.
  const again = await runPull({...options, confirm: async () => { throw new Error('unexpected replace-local prompt'); }});
  assert.equal(again.count, 3);
  assert.throws(() => localClient(gw.base, undefined), /valid tenant is required/);
});

test('polymorphic interfaces and unions with conflicting concrete field shapes copy and query cleanly; client $& is literal and delete resets consent', async t => {
  const remoteSchema = buildRemoteSchema(`
    type Query { CopyPage(cursor: String!, limit: Int): Page! }
    type Page { items: [CopyPage!]!, cursor: String, total: Int! }
    interface _IContent { _id: String!, _metadata: Metadata! }
    type Metadata { key: String! }
    type Rich { html: String! }
    interface IBlock { Title: String! }
    type TextBlock implements IBlock { Title: String!, Body: String! }
    type RichBlock implements IBlock { Title: String!, Body: Rich! }
    type InlineWidget implements _IContent { _id: String!, _metadata: Metadata!, Body: Int! }
    union BlockUnion = TextBlock | RichBlock
    type CopyPage implements _IContent {
      _id: String!, _metadata: Metadata!, Body: String!,
      Blocks: [IBlock!]!, UnionBlocks: [BlockUnion!]!, Area: [_IContent!]!
    }
  `);
  const doc = {
    _id: 'poly-1', __typename: 'CopyPage', _metadata: {__typename: 'Metadata', key: 'poly-1'}, Body: 'page-body',
    Blocks: [
      {__typename: 'TextBlock', Title: 't1', Body: 'plain-text'},
      {__typename: 'RichBlock', Title: 'r1', Body: {__typename: 'Rich', html: '<p>rich</p>'}},
    ],
    UnionBlocks: [
      {__typename: 'TextBlock', Title: 'ut1', Body: 'union-plain'},
      {__typename: 'RichBlock', Title: 'ur1', Body: {__typename: 'Rich', html: '<p>union-rich</p>'}},
    ],
    Area: [{_id: 'w1', __typename: 'InlineWidget', _metadata: {__typename: 'Metadata', key: 'w1'}, Body: 42}],
  };
  const introspection = introspectionFromSchema(remoteSchema);
  const {local, options, gw} = await setup(t);
  await local.action('configure', {remote: (await local.status()).config.remote, client: 'Client $& Co', languages: [], mode: 'published'});
  assert.ok((await local.status()).notice.includes("Client $& Co's content"));
  await runPull({...options, clientOptions: {...options.clientOptions, fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body);
    if (!body.query.includes('LdaCopy')) return Response.json({data: introspection});
    const executed = await graphql({
      schema: remoteSchema, source: body.query, variableValues: body.variables,
      rootValue: {CopyPage: {items: [doc], cursor: '', total: 1}},
      typeResolver: value => value.__typename,
    });
    assert.equal(executed.errors, undefined);
    return Response.json(executed);
  }}});
  const localQuery = `{CopyPage{items{_id Body Blocks{Title ... on TextBlock{TextBody:Body} ... on RichBlock{RichBody:Body{html}}} UnionBlocks{... on TextBlock{TextBody:Body} ... on RichBlock{RichBody:Body{html}}} Area{_id ... on InlineWidget{WidgetBody:Body}}}}} `;
  const actual = await gw.gql(localQuery, {}, {auth: basic(B)});
  assert.equal(actual.errors, undefined);
  assert.deepEqual(normalize(actual.data.CopyPage.items), [{
    _id: 'poly-1', Body: 'page-body',
    Blocks: [{Title: 't1', TextBody: 'plain-text'}, {Title: 'r1', RichBody: {html: '<p>rich</p>'}}],
    UnionBlocks: [{TextBody: 'union-plain'}, {RichBody: {html: '<p>union-rich</p>'}}],
    Area: [{_id: 'w1', WidgetBody: 42}],
  }]);
  await local.action('delete');
  assert.equal((await local.status()).config.allowed, false);
});

test('non-CMS management routes and failed bodies keep cmsSynced false, tenant id pull logs bodies, and absent new view is empty', async t => {
  const remote = await fakeRemote(t);
  const gw = await tenants(t);
  assert.equal((await gw.request('/api/webhooks', {method: 'POST', body: {url: 'http://127.0.0.1:9/hook'}, auth: basic(B)})).status, 200);
  assert.equal((await gw.request('/resources/synonyms?language_routing=en', {method: 'PUT', body: 'a, b', headers: {'Content-Type': 'text/plain'}, auth: basic(B)})).status, 204);
  assert.equal((await gw.request('/api/pinned/collections', {method: 'POST', body: {title: 'Pins', key: 'pins', isActive: true}, auth: basic(B)})).status, 200);
  assert.equal((await gw.request('/api/content/v3/types', {method: 'PUT', body: '{bad-json', headers: {'Content-Type': 'application/json'}, auth: basic(B)})).status, 400);
  assert.equal(Boolean(gw.server.tenants.get(B.id).store.cmsSynced), false);
  const local = localClient(gw.base, B.id, {fetchImpl: onlyLoopback});
  await local.status();
  assert.equal((await local.action('configure', {remote: remote.url, client: 'Synthetic', languages: ['en']})).config.client, 'Synthetic');
  await gw.server.tenants.apply([...gw.server.tenants.entries, {id: 'pull', name: 'Pull Site', appKey: 'app-pull-1', secret: A.secret, singleKey: 'single-pull-1'}]);
  assert.equal((await gw.request('/tenants/pull/docs', {auth: null})).status, 200);
  assert.ok(gw.server.tenants.get('pull').log.recent.at(-1).resBody !== null);
  const cmsStore = gw.server.tenants.get(A.id).store;
  cmsStore.setTypes({contentTypes: {cmp_PublicImageAsset: {contentType: ['_Item'], properties: {Title: {type: 'String'}}}}}, {source: 'cmp'});
  cmsStore.upsert('asset-1', {__typename: 'cmp_PublicImageAsset', Title: 'Asset', _rbac: ['r:Everyone:Read']});
  assert.deepEqual(cmsStore.view('new').docs, {});
  assert.deepEqual(cmsStore.view('new').types, {});
});

test('pulled tenants accept synonyms and pins, slot-only synonym DELETE covers all languages, and string topic webhooks match', async t => {
  const {gw, options, remote} = await setup(t);
  await runPull(options);
  assert.equal((await gw.request('/resources/synonyms?language_routing=en&synonym_slot=two', {method: 'PUT', body: 'one, Synthetic', headers: {'Content-Type': 'text/plain'}, auth: basic(B)})).status, 204);
  assert.equal((await gw.request('/resources/synonyms?language_routing=sv&synonym_slot=two', {method: 'PUT', body: 'ett, Synthetic', headers: {'Content-Type': 'text/plain'}, auth: basic(B)})).status, 204);
  const pinnedRes = await gw.request('/api/pinned/collections', {method: 'POST', body: {title: 'Pulled Pins', key: 'pulled-pins', isActive: true}, auth: basic(B)});
  assert.equal(pinnedRes.status, 200);
  assert.equal((await gw.request('/resources/synonyms?synonym_slot=two', {method: 'DELETE', auth: basic(B)})).status, 204);
  assert.equal((await gw.request('/resources/synonyms?language_routing=en&synonym_slot=two', {auth: basic(B)})).data, '');
  assert.equal((await gw.request('/resources/synonyms?language_routing=sv&synonym_slot=two', {auth: basic(B)})).data, '');
  const delivered = [];
  const hookServer = http.createServer((req, res) => {
    let body = ''; req.on('data', c => { body += c; });
    req.on('end', () => { delivered.push(JSON.parse(body)); res.writeHead(204).end(); });
  });
  await new Promise(resolve => hookServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hookServer.close(resolve)));
  assert.equal((await gw.request('/api/webhooks', {method: 'POST', body: {url: `http://127.0.0.1:${hookServer.address().port}/hook`, topic: 'doc.updated'}, auth: basic(A)})).status, 200);
  assert.equal((await gw.request('/_doc/str-topic', {method: 'POST', body: makeDoc('str-topic'), auth: basic(A)})).status, 200);
  for (let i = 0; i < 40 && !delivered.length; i++) await sleep(20);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].data.docId, 'str-topic');
  const pullHookRes = await gw.request('/api/webhooks', {method: 'POST', body: {url: `http://127.0.0.1:${hookServer.address().port}/pull-hook`, topic: 'bulk.completed'}, auth: basic(B)});
  assert.equal(pullHookRes.status, 200);
  assert.equal((await gw.request('/extract', {method: 'POST', body: 'hello pulled extract', headers: {'Content-Type': 'text/plain'}, auth: basic(B)})).status, 200);
  assert.equal((await gw.request('/clientlog', {method: 'POST', body: {level: 'info', message: 'client ok'}, auth: basic(B)})).status, 204);
  const fortySynonyms = Array.from({length: 40}, (_, idx) => `synterm${idx + 1}`).join(', ');
  await gw.request('/resources/synonyms?language_routing=en', {
    method: 'PUT',
    body: `one, crimson, ${fortySynonyms}\nred => scarlet`,
    headers: {'Content-Type': 'text/plain'},
    auth: basic(B),
  });
  const multiMatch = await gw.gql('{CopyPage(locale:en, where:{Heading:{match:"UnknownWord synterm40", synonyms:ONE}}){items{_id}}}', {}, {auth: 'epi-single ' + B.singleKey});
  assert.deepEqual(multiMatch.data.CopyPage.items, [{_id: 'one'}]);
  const phraseMatch = await gw.gql('{CopyPage(locale:en, where:{Heading:{phrase:"Synthetic crimson", synonyms:ONE}}){items{_id}}}', {}, {auth: 'epi-single ' + B.singleKey});
  assert.deepEqual(phraseMatch.data.CopyPage.items, [{_id: 'one'}]);
  const fuzzyMatch = await gw.gql('{CopyPage(locale:en, where:{Heading:{fuzzy:"UnknonWord crimson", synonyms:ONE}}){items{_id}}}', {}, {auth: 'epi-single ' + B.singleKey});
  assert.deepEqual(fuzzyMatch.data.CopyPage.items, [{_id: 'one'}]);
  const oneWayRank = await gw.gql('{CopyPage(locale:en, orderBy:{_ranking:RELEVANCE}, where:{Heading:{match:"red Synthetic one", synonyms:ONE}}){items{_id _score}}}', {}, {auth: 'epi-single ' + B.singleKey});
  assert.equal(oneWayRank.data.CopyPage.items[0]._id, 'one');
  assert.equal(oneWayRank.data.CopyPage.items[0]._score >= 2, true);
  delivered.length = 0;
  remote.store.upsert('three', makeDoc('three'));
  await runPull(options);
  for (let i = 0; i < 40 && !delivered.length; i++) await sleep(20);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].type, {subject: 'bulk', action: 'completed'});
  const journalRes = await gw.request(`/journal/stream/${delivered[0].data.journalId}`, {auth: basic(B)});
  assert.equal(journalRes.status, 200);
  assert.equal(gw.server.tenants.get(B.id).store.state.metadata.pull.localGeneration, 0);
  assert.equal((await gw.request(`/api/webhooks/${pullHookRes.data.id}`, {method: 'DELETE', auth: basic(B)})).status, 200);
  const corruptDir = join(gw.root, 'corrupt-cms-test');
  await mkdir(corruptDir, {recursive: true});
  await writeFile(join(corruptDir, 'store.ndjson'), '{"record":"header","version":1,"cmsSynced":true}\n{"truncated":\n');
  const recoveredStore = new Store({dataDir: corruptDir, logger: quiet});
  t.after(() => recoveredStore.dispose());
  assert.equal(recoveredStore.cmsSynced, false);
});

test('non-default pulled contentSource honours source-routed synonyms over default, keeps statusless visibility across reconfigure, and expirePrevious uses injectable clock', async t => {
  const {gw, local, options, remote} = await setup(t);
  remote.store.upsert('ext-1', {
    _id: 'ext-1', __typename: 'CopyPage', Heading: 'Alpha External', Heading___searchable: 'Alpha External',
    _rbac: ['r:Everyone:Read'],
    _metadata: {__typename: 'InstanceMetadata', key: 'ext-1', locale: 'en', types: ['CopyPage', '_Content', '_Item']},
  });
  await local.action('configure', {remote: remote.url, client: 'Synthetic Client', mode: 'drafts', languages: ['en'], source: 'ext'});
  await runPull({...options, credentialReader: async () => ({appKey: APP, secret: SECRET})});
  await gw.request('/resources/synonyms?language_routing=en', {method: 'PUT', body: 'beta, yankee', headers: {'Content-Type': 'text/plain'}, auth: basic(B)});
  await gw.request('/resources/synonyms?source_routing=ext&language_routing=en', {method: 'PUT', body: 'Alpha, zulu', headers: {'Content-Type': 'text/plain'}, auth: basic(B)});
  const found = await gw.gql('{CopyPage(locale:en, where:{_fulltext:{match:"zulu", synonyms:ONE}}){items{_id}}}', {}, {auth: 'epi-single ' + B.singleKey});
  assert.deepEqual(found.data.CopyPage.items, [{_id: 'ext-1'}]);
  // Reconfiguring to default source before pulling must not hide already-pulled ext content or drop ext synonyms.
  await local.action('configure', {remote: remote.url, client: 'Synthetic Client', mode: 'published', languages: ['en'], source: 'default'});
  const stillVisible = await gw.gql('{CopyPage(locale:en, where:{_fulltext:{match:"zulu", synonyms:ONE}}){items{_id}}}', {}, {auth: 'epi-single ' + B.singleKey});
  assert.deepEqual(stillVisible.data.CopyPage.items, [{_id: 'ext-1'}]);

  let fakeNow = 1_000_000;
  const clockStore = new Store({dataDir: ':memory:', logger: quiet, previousSlotHours: 0.25, now: () => fakeNow});
  t.after(() => clockStore.dispose());
  clockStore.setTypes(MODEL);
  clockStore.upsert('live-1', makeDoc('live-1'));
  clockStore.setTypes(MODEL, {slot: 'new'});
  clockStore.upsert('new-1', makeDoc('new-1'), {slot: 'new'});
  clockStore.mutate('useNewAccountVersion');
  assert.equal(Boolean(clockStore.state.slots.old), true);
  assert.equal(clockStore.expirePrevious(), false);
  fakeNow += 15 * 60 * 1000 + 1;
  assert.equal(clockStore.expirePrevious(), true);
  assert.equal(clockStore.state.slots.old, undefined);
});

test('required legal notice and documentation wording are present in README, PRIVACY, and LEGAL-NOTICE', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const privacy = await readFile(new URL('../PRIVACY.md', import.meta.url), 'utf8');
  const legalNotice = await readFile(new URL('../LEGAL-NOTICE.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('Pulled data may include personal information. Keep it on an encrypted computer and delete it when the work ends.'));
  assert.ok(privacy.includes("**Pull (off by default).** If you set up a remote and run a pull, the tool connects from your computer to the Optimizely service you name, using your own credentials, and makes read-only requests to copy that content to this computer. Nothing is sent to Coding Koalas Pty Ltd. Your credentials are not stored in the tool's files or logs. Pulled content stays in the tool's data folder until you delete it."));
  assert.ok(legalNotice.includes("**Pulling from a real service.** You are responsible for having permission from the site owner to copy its content to your computer, and for following your Optimizely subscription terms. The pull only reads; it doesn't change anything on the real service."));
  assert.ok(legalNotice.includes('Not affiliated with or endorsed by Optimizely.'));
});
