import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, open, readFile, rm, stat} from 'node:fs/promises';
import {on, once} from 'node:events';
import {Agent, get} from 'node:http';
import {dirname, join, resolve} from 'node:path';
import {setImmediate, setTimeout} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {getHeapStatistics} from 'node:v8';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';

if (!isMainThread) {
  await sampleHealth(workerData);
  process.exit(0);
}

const {getIndex} = await import('../src/indexes.js');
const {createServer} = await import('../src/server.js');
const {benchModel, syntheticDocument, workloads} = await import('./bench-query.mjs');

const defaultCycles = '15';
const {values: args} = parseArgs({options: {
  docs: {type: 'string', default: '90000'}, cycles: {type: 'string', default: defaultCycles},
  updates: {type: 'string'}, churn: {type: 'string'}, batch: {type: 'string', default: '100'},
  jobs: {type: 'string', default: '12'}, output: {type: 'string', default: 'soak-memory.ndjson'},
  'delete-mode': {type: 'string', default: 'hard'}, 'natural-gc': {type: 'boolean', default: false},
  rebuild: {type: 'boolean', default: false},
  help: {type: 'boolean'},
}});
if (args.help) {
  console.log(`npm run soak:memory -- [--docs 90000] [--cycles ${defaultCycles}] [--updates 3000]
  [--churn 900] [--batch 100] [--jobs 12] [--output soak-memory.ndjson]
  [--delete-mode hard|soft|mixed] [--natural-gc] [--rebuild]
Run on loopback with temporary on-disk storage. The source fingerprint and start time are appended
to the NDJSON filename under perf-results/.
With fewer docs, the default updates and churn scale down. Increase --cycles for a longer run.
Mixed mode alternates hard and soft deletes. Natural GC reports observed heap without forcing GC.
Rebuild mode rebuilds the live schema via the types API in each incremental cycle.
Health samples are grouped by request start, with a 30 s deadline per request.`);
  process.exit(0);
}
if (!args['natural-gc']) assert.equal(typeof global.gc, 'function', 'Run with --expose-gc (npm run soak:memory)');
function positive(name, fallback) {
  const value = Number(args[name] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value > 0, `--${name} must be a positive integer`);
  return value;
}
const docs = positive('docs');
assert.ok(docs >= 2, '--docs must be at least 2');
const options = {
  docs, cycles: positive('cycles'), updates: positive('updates', Math.max(1, Math.floor(docs / 30))),
  churn: positive('churn', Math.max(1, Math.floor(docs / 100))), batch: positive('batch'), jobs: positive('jobs'),
  deleteMode: args['delete-mode'], naturalGc: args['natural-gc'], rebuild: args.rebuild,
};
assert.ok(['hard', 'soft', 'mixed'].includes(options.deleteMode), '--delete-mode must be hard, soft, or mixed');
assert.ok(options.updates + options.churn <= docs, '--updates and --churn must fit inside --docs');
assert.ok(options.batch <= 1000, '--batch must be at most 1000');
assert.match(args.output, /^[a-z\d_-]+\.ndjson$/i, '--output must be an NDJSON filename');

const root = resolve(import.meta.dirname, '..');
const outputDir = join(root, 'perf-results');
const basic = 'Basic ' + Buffer.from('soak:soak').toString('base64');
const single = 'epi-single soak';
const count = object => Object.keys(object ?? {}).length;
const contentId = i => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}_${i % 2 ? 'sv' : 'en'}_Published`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const mib = bytes => (bytes / 2 ** 20).toFixed(2);

function* publications(start, end, timestamp, cycle, resultFor = () => 'created') {
  for (let i = start; i < end; i++) {
    const doc = syntheticDocument(i);
    doc._metadata.version = String(cycle + 1);
    doc._metadata.lastModified = timestamp;
    doc._metadata.url.internal += `?version=${cycle + 1}`;
    doc.Heading___searchable += ` revision ${cycle + 1}`;
    doc.MainBody.html += `<p>Published revision ${cycle + 1}.</p>`;
    yield {lines: [{index: {_id: contentId(i), language_routing: doc._metadata.locale, _snapshotTime: timestamp}}, doc], result: resultFor(i)};
  }
}

function churnRange(cycle) {
  // The first group comes from outside the seed. Each later cycle restores
  // the same IDs that the preceding cycle removed, keeping live count fixed.
  const groups = Math.floor((docs - options.updates) / options.churn);
  const startOf = group => group === groups ? docs : options.updates + group * options.churn;
  const retiring = startOf((cycle - 1) % (groups + 1));
  const returning = startOf((cycle + groups - 1) % (groups + 1));
  // After the first rotation, a retiring group was restored `groups` cycles ago.
  return {retiring, returning, previousCycle: Math.max(0, cycle - groups)};
}

function isHardDelete(cycle, offset) {
  return options.deleteMode === 'hard' || (options.deleteMode === 'mixed' && (cycle + offset) % 2 === 1);
}

function* incremental(cycle, timestamp) {
  const {retiring, returning} = churnRange(cycle);
  for (let offset = 0; offset < options.churn; offset++) {
    yield {lines: [{delete: {_id: contentId(retiring + offset), _hardDeleted: isHardDelete(cycle, offset), _snapshotTime: timestamp}}], result: 'deleted'};
  }
  yield* publications(returning, returning + options.churn, timestamp, cycle,
    i => cycle === 1 || isHardDelete(cycle - 1, i - returning) ? 'created' : 'updated');
  yield* publications(0, options.updates, timestamp, cycle, () => 'updated');
}

async function request(base, path, {method = 'GET', body, headers, auth = basic} = {}) {
  const response = await fetch(base + path, {method, headers: {Authorization: auth,
    'Content-Type': typeof body === 'string' ? 'application/x-ndjson' : 'application/json', ...headers},
    body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(120000)});
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path} returned ${response.status}`);
  return result;
}

async function pushJob(base, batches) {
  const id = randomUUID();
  const headers = {'og-job-id': id};
  const details = [];
  for (const batch of batches) {
    const {journalId} = await request(base, '/_stream', {method: 'POST', headers,
      body: batch.flatMap(op => op.lines).map(line => JSON.stringify(line)).join('\n') + '\n'});
    const {items, errors, status} = await request(base, `/journal/stream/${journalId}`, {headers});
    assert.equal(status, 'Completed');
    assert.equal(errors, false, `Batch failed in job ${id}`);
    assert.deepEqual(items.map(item => item.index.Result), batch.map(op => op.result));
    details.push({id: journalId, status: 'Processing'});
  }
  await request(base, '/journal/indexing', {method: 'POST', headers, body: {id, details}});
  const status = await request(base, `/journal/indexing/${id}/status`, {headers});
  assert.equal(status.status, 'Success');
  assert.equal(status.succeededJournalIds, details.length);
}

async function sync(base, operations, total, jobs) {
  const batchesPerJob = Math.min(1000, Math.ceil(Math.ceil(total / options.batch) / jobs));
  let batches = [], batch = [];
  for (const operation of operations) {
    batch.push(operation);
    if (batch.length < options.batch) continue;
    batches.push(batch);
    batch = [];
    if (batches.length === batchesPerJob) {
      await pushJob(base, batches);
      batches = [];
    }
  }
  if (batch.length) batches.push(batch);
  if (batches.length) await pushJob(base, batches);
}

async function query(base, name, query) {
  const result = await request(base, '/content/v2?cache=false', {method: 'POST', auth: single,
    headers: {'x-query-name': name}, body: {query}});
  assert.ok(result.data && !result.errors, `Query ${name}: ${JSON.stringify(result.errors)}`);
  return result.data;
}

function assertIds(result, expected, label) {
  assert.equal(result.total, expected.length, `${label} total`);
  assert.deepEqual(result.items.map(item => item._id).sort(), expected.map(contentId).sort(), `${label} IDs`);
}

async function verifyChanges(base, docs, cycle) {
  const {retiring, returning, previousCycle} = churnRange(cycle);
  const republished = (cycle - 1) % options.updates;
  const offset = Math.floor(options.churn / 2);
  const offsets = options.deleteMode === 'mixed' && offset > 0 ? [offset, offset - 1] : [offset];
  const deleted = offsets.map(offset => retiring + offset);
  const restored = offsets.map(offset => returning + offset);
  const url = (i, versionCycle) => `internal-${i}?version=${versionCycle + 1}`;
  const urlFilter = (op, value) => `where:{_metadata:{url:{internal:{${op}:${JSON.stringify(value)}}}}}`;
  const fields = 'total items {_id}';
  const obsolete = [url(republished, cycle - 1), ...deleted.map(i => url(i, previousCycle))];
  const results = await query(base, 'incremental-ids', `{
    byId:_Content(locale:ALL ids:${JSON.stringify([republished, ...deleted, ...restored].map(contentId))}){${fields}}
    republished:_Content(locale:ALL ${urlFilter('eq', url(republished, cycle))}){${fields}}
    restored:_Content(locale:ALL ${urlFilter('eq', url(restored[0], cycle))}){${fields}}
    obsolete:_Content(locale:ALL ${urlFilter('in', obsolete)}){${fields}}
  }`);
  assertIds(results.byId, [republished, ...restored], `cycle ${cycle} after delete and restore`);
  assertIds(results.republished, [republished], `cycle ${cycle} republished URL`);
  assertIds(results.restored, [restored[0]], `cycle ${cycle} restored URL`);
  assertIds(results.obsolete, [], `cycle ${cycle} obsolete URLs`);

  // Query predicates can hide stale candidates, so check the old URL buckets too.
  const urls = getIndex(docs).byValue.get('_metadata.url.internal');
  for (let i = 0; i < options.updates; i++) {
    const obsolete = url(i, cycle - 1);
    assert.ok(!urls.has(obsolete), `cycle ${cycle} retained obsolete URL ${obsolete}`);
  }
  for (let offset = 0; offset < options.churn; offset++) {
    const i = retiring + offset;
    const id = contentId(i);
    const obsolete = url(i, previousCycle);
    if (isHardDelete(cycle, offset)) {
      assert.ok(!Object.hasOwn(docs, id), `cycle ${cycle} retained hard-deleted document ${id}`);
      assert.ok(!urls.has(obsolete), `cycle ${cycle} retained deleted URL ${obsolete}`);
    } else {
      assert.equal(docs[id]?.normalized._deleted, true, `cycle ${cycle} soft-deleted document ${id}`);
      assert.ok(urls.get(obsolete)?.has(id), `cycle ${cycle} missing soft-deleted URL ${obsolete}`);
    }
    const restored = contentId(returning + offset);
    assert.equal(docs[restored]?.normalized._deleted, false, `cycle ${cycle} restored document ${restored}`);
  }
}

function indexSizes(docs) {
  const index = getIndex(docs); // The GraphQL workload has already populated this index.
  const sizes = buckets => ({buckets: buckets.size,
    memberships: [...buckets.values()].reduce((sum, ids) => sum + ids.size, 0)});
  return {sequence: index.sequence.size, byType: sizes(index.byType),
    byValue: Object.fromEntries([...index.byValue].map(([path, buckets]) => [path, sizes(buckets)])),
    unindexedIds: index.idsUnindexed.size, malformed: index.malformed.size};
}

function measure(runtime) {
  const {state} = runtime.store;
  const slots = Object.fromEntries(Object.entries({live: state, new: state.slots.new, old: state.slots.old})
    .map(([name, slot]) => [name, slot ? {docs: count(slot.docs), tombstones: count(slot.tombstones)} : null]));
  let supersededTombstones = 0;
  for (const [id, timestamp] of Object.entries(state.tombstones)) {
    const doc = state.docs[id]?.normalized;
    if (doc && !doc._deleted && Date.parse(doc._modified) >= Date.parse(timestamp)) supersededTombstones++;
  }
  let liveDeleteWatermarks = 0;
  let softDeletedDocs = 0;
  for (const id in state.docs) {
    if (!Object.hasOwn(state.docs, id)) continue;
    if (Number.isFinite(state.docs[id].deleteWatermark)) liveDeleteWatermarks++;
    if (state.docs[id].normalized._deleted) softDeletedDocs++;
  }
  const journals = Object.values(state.journals);
  const bodyBytes = body => Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body));
  return {docs: slots.live.docs, slots, supersededTombstones, liveDeleteWatermarks, softDeletedDocs, journals: journals.length,
    journalItems: journals.reduce((sum, journal) => sum + (journal.itemCount ?? journal.items.length), 0),
    journalItemBytes: journals.reduce((sum, journal) => sum + Buffer.byteLength(journal.itemsJson ?? JSON.stringify(journal.items)), 0),
    jobs: count(state.jobs), requests: runtime.log.recent.length,
    requestBodyBytes: runtime.log.recent.reduce((sum, entry) => sum + bodyBytes(entry.reqBody) + bodyBytes(entry.resBody), 0),
    index: indexSizes(state.docs)};
}

async function sampleHealth(base) {
  // A separate event loop can send a probe while Local Graph's event loop is blocked.
  const agent = new Agent({keepAlive: true, maxSockets: 1});
  let stopping = false;
  parentPort.once('message', () => { stopping = true; });
  parentPort.postMessage('ready');
  try {
    while (!stopping) {
      const startedAt = performance.now();
      const signal = AbortSignal.timeout(30_000);
      let timedOut = false;
      try {
        const [response] = await once(get(base + '/health', {agent, signal}), 'response');
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        assert.equal(response.statusCode, 200);
        assert.equal(JSON.parse(Buffer.concat(chunks)).status, 'ok');
      } catch (error) {
        if (!signal.aborted) throw error;
        timedOut = true;
      }
      const ms = performance.now() - startedAt;
      parentPort.postMessage({startedAt, ms, timedOut});
      if (!stopping) await setTimeout(Math.max(0, 100 - ms));
    }
  } finally {
    agent.destroy();
    parentPort.close();
  }
}

function healthStats(samples) {
  samples.sort((a, b) => a.ms - b.ms);
  const percentile = p => samples.length ? Math.round(samples[Math.ceil(samples.length * p) - 1].ms) : null;
  return {
    healthMaxMs: percentile(1), healthSamples: samples.length,
    healthP50Ms: percentile(0.5), healthP95Ms: percentile(0.95), healthP99Ms: percentile(0.99),
    healthOver1s: samples.filter(sample => sample.ms > 1000).length,
    healthTimeouts: samples.filter(sample => sample.timedOut).length,
  };
}

async function reportCycles(messages, rows, output) {
  let samples = [];
  async function report({row, snapshotBytes, retained}) {
    Object.assign(row, healthStats(samples), {snapshotBytes}, retained);
    samples = [];
    await output.writeFile(JSON.stringify(row) + '\n');
    console.log(`${row.cycle} heap=${mib(row.heapUsed)} MiB rss=${mib(row.rss)} MiB external=${mib(row.external)} MiB` +
      ` docs=${row.docs} tombstones=${row.slots.live.tombstones} superseded=${row.supersededTombstones}` +
      ` journals=${row.journals} jobs=${row.jobs} requests=${row.requests} healthMax=${row.healthMaxMs ?? 'n/a'} ms` +
      ` healthSamples=${row.healthSamples} healthP50=${row.healthP50Ms ?? 'n/a'} ms` +
      ` healthP95=${row.healthP95Ms ?? 'n/a'} ms healthP99=${row.healthP99Ms ?? 'n/a'} ms` +
      ` healthOver1s=${row.healthOver1s} healthTimeouts=${row.healthTimeouts} softDeleted=${row.softDeletedDocs}`);
  }
  // Samples arrive in start order. A request crossing a cycle boundary belongs to its start cycle.
  for await (const [sample] of messages) {
    while (rows[0]?.endedAt <= sample.startedAt) await report(rows.shift());
    samples.push(sample);
  }
  for (const row of rows) await report(row);
}

async function run(base, runtime, rows, started) {
  const origin = Date.now();
  const rebuild = () => request(base, '/api/content/v3/types', {method: 'PUT', body: benchModel()});
  await rebuild();
  const queries = Object.entries(workloads(options.updates));
  for (let cycle = 0; cycle <= options.cycles; cycle++) {
    const cycleStarted = performance.now();
    const timestamp = new Date(origin + cycle * 1000).toISOString();
    if (cycle === 0) await sync(base, publications(0, docs, timestamp, cycle), docs, 1);
    else {
      await sync(base, incremental(cycle, timestamp), options.updates + 2 * options.churn, options.jobs);
      if (options.rebuild) await rebuild();
    }
    for (const [name, gql] of queries) {
      const data = await query(base, name, gql);
      if (name === 'facets') assert.equal(data._Content.total, docs);
      if (name === 'key' || name === 'url') {
        assertIds(data._Content, [Math.floor(options.updates / 2)], `cycle ${cycle} ${name}`);
      }
    }
    if (cycle > 0) await verifyChanges(base, runtime.store.state.docs, cycle);

    await runtime.store.flush({onlyIfChanged: true});
    const {size: snapshotBytes} = await stat(join(runtime.store.dataDir, 'store.ndjson'));
    const retained = measure(runtime);
    assert.equal(retained.docs - retained.softDeletedDocs, docs);
    if (!options.naturalGc) {
      await setImmediate();
      global.gc();
      await setImmediate();
      global.gc();
    }
    const {heapUsed, rss, external, arrayBuffers} = process.memoryUsage();
    const endedAt = performance.now();
    const row = {type: 'sample', cycle, elapsedMs: Math.round(endedAt - started),
      cycleMs: Math.round(endedAt - cycleStarted), heapUsed, rss, external, arrayBuffers};
    rows.push({endedAt: cycle === options.cycles ? Infinity : endedAt, row, snapshotBytes, retained});
  }
}

async function runWithHealth(base, runtime, output) {
  const sampler = new Worker(new URL(import.meta.url), {workerData: base, execArgv: []});
  const messages = on(sampler, 'message', {close: ['exit']});
  try {
    assert.equal((await messages.next()).value?.[0], 'ready');
    const rows = [];
    const [work, reports] = await Promise.allSettled([
      run(base, runtime, rows, performance.now()).finally(() => sampler.postMessage('stop')),
      reportCycles(messages, rows, output),
    ]);
    if (work.status === 'rejected') throw work.reason;
    if (reports.status === 'rejected') throw reports.reason;
  } finally {
    await messages.return();
    await sampler.terminate();
  }
}

const git = (...args) => execFileSync('git', args, {cwd: root, maxBuffer: 32 * 2 ** 20});
const gitHead = git('rev-parse', 'HEAD').toString().trim();
const workingDiffSha256 = sha256(git('diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', gitHead, '--'));
const harnessSha256 = sha256(await readFile(import.meta.filename));
const fingerprint = sha256(`${gitHead}\n${workingDiffSha256}\n${harnessSha256}`);
const started = new Date().toISOString();
const runName = `${args.output.slice(0, -'.ndjson'.length)}-${fingerprint}-${started.replace(/[:.]/g, '-')}.ndjson`;
const outputPath = join(outputDir, runName);
await mkdir(outputDir, {recursive: true});
const scratch = await mkdtemp(join(outputDir, 'soak-data-'));
assert.equal(dirname(scratch), outputDir);
try {
  const output = await open(outputPath, 'wx');
  try {
    await output.writeFile(JSON.stringify({type: 'settings', ...options, node: process.version,
      gitHead, workingDiffSha256, harnessSha256, fingerprint, heapLimit: getHeapStatistics().heap_size_limit,
      started}) + '\n');
    const server = createServer({host: '127.0.0.1', tenantsFile: join(scratch, 'tenants.json'),
      dataDir: join(scratch, 'data'), logDir: join(scratch, 'logs'), logBodies: true,
      appKey: 'soak', secret: 'soak', singleKey: 'soak', adminUser: '', adminPassword: '',
      memoryRecycleMb: 0, previousSlotHours: 24, logger: {log() {}, error: console.error}});
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      await runWithHealth(`http://127.0.0.1:${server.address().port}`, server.tenants.get('default'), output);
    } finally {
      await new Promise(done => server.close(done));
    }
  } finally {
    await output.close();
  }
} finally {
  await rm(scratch, {recursive: true, maxRetries: 5});
}
console.log(`Results written to ${outputPath}`);
