import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {gateway, success, BASIC} from './helpers.js';
import {scratch} from './tenant-helpers.js';
import {MODEL, document, stream} from './fixtures.js';

const NEW = {'cg-deploy-new': 'true'};
const QUERY_NEW = {'cg-query-new': 'true'};
const str = {type: 'String'};
const CMP = {label: 'DAM v1', contentTypes: {
  cmp_PublicImageAsset: {contentType: ['_Item'], properties: {Title: str, Details: {type: 'AssetDetails'}}},
}, propertyTypes: {AssetDetails: {properties: {Caption: str}}}};
const OTHER = {contentTypes: {CatalogPhoto: {contentType: ['_Item'], properties: {Title: str}}}};
const asset = (Title, extra = {}) => ({__typename: 'cmp_PublicImageAsset', _itemMetadata: {key: Title},
  _assetMetadata: {url: `/assets/${Title}.png`}, _rbac: ['r:Everyone:Read'], Title, Details: {Caption: Title}, ...extra});
const page = id => document({metadata: {key: id}, Related: {item: 'asset-a', url: {graph: 'graph://cmp/cmp_PublicImageAsset/asset-a'}}});
async function types(gw, source, body, headers = {}) {
  assert.equal((await gw.request(`/api/content/v3/types?id=${source}`, {method: 'PUT', body, headers})).status, 200);
}
async function put(gw, id, body, headers = {}) {
  assert.equal((await gw.request(`/_doc/${id}`, {method: 'POST', body, headers})).status, 200);
}
async function remove(gw, id, time = '2026-11-17T12:00:00Z', headers = {}) {
  const result = await gw.request('/_stream', {method: 'POST', body: stream({delete: {_id: id, _snapshotTime: time}}), headers});
  assert.equal((await gw.request(`/journal/stream/${result.data.journalId}`)).data.errors, false);
}
async function mutation(gw, name) {
  return success(await gw.gql(`mutation{${name}}`, {}, {headers: {'cg-use-new': 'true'}}), name);
}
async function seed(t, options = {}) {
  const gw = await gateway(t, options);
  await types(gw, 'default', MODEL); await types(gw, 'cmp', CMP);
  await put(gw, 'old-page', page('old-page'));
  await put(gw, 'asset-a', asset('original-a')); await put(gw, 'asset-b', asset('original-b'));
  return gw;
}
async function candidate(gw, id = 'new-page', model = MODEL) {
  await mutation(gw, 'deployNewAccountVersion'); await types(gw, 'default', model, NEW);
  await put(gw, id, page(id), NEW);
}
async function items(gw, type = 'cmp_PublicImageAsset', fields = '_id Title Details{Caption}', options = {}) {
  return success(await gw.gql(`{${type}(orderBy:{_id:ASC}){items{${fields}}}}`, {}, options), type).items;
}
const ids = async (gw, type, options) => (await items(gw, type, '_id', options)).map(item => item._id);
const store = gw => gw.server.store;
const snapshot = gw => JSON.stringify(store(gw).state);
async function reopen(t, gw, dataDir) {
  await new Promise((resolve, reject) => gw.server.close(error => error ? reject(error) : resolve()));
  return gateway(t, {dataDir});
}
async function assertSource(gw, source, expected) {
  assert.equal((await gw.request(`/api/content/v3/sources?id=${source}`)).status, 200);
  assert.deepEqual((await gw.request(`/api/content/v3/types?id=${source}`)).data, expected);
}

test('Smooth rebuild A1: CMS-only rebuild retains DAM bodies, IDs and source/type endpoints', async t => {
  const gw = await seed(t); const before = await items(gw); const raw = store(gw).state.docs['asset-a'].raw;
  await mutation(gw, 'deployNewAccountVersion');
  assert.deepEqual(await items(gw, undefined, undefined, {headers: QUERY_NEW}), before);
  await types(gw, 'default', MODEL, NEW); await put(gw, 'new-page', page('new-page'), NEW);
  assert.equal(await mutation(gw, 'useNewAccountVersion'), 'Done');
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['new-page']);
  assert.deepEqual(await items(gw), before); assert.deepEqual(store(gw).state.docs['asset-a'].raw, raw);
  await assertSource(gw, 'cmp', CMP);
});

test('Smooth rebuild A2: references resolve in both views with Basic/public auth and preserve ACLs', async t => {
  const gw = await seed(t); await candidate(gw);
  const query = '{ArticlePage{item{_id Related{item{... on cmp_PublicImageAsset{Title _id}}}}}}';
  for (const headers of [{}, QUERY_NEW]) for (const auth of [BASIC, 'epi-single public']) {
    const result = success(await gw.gql(query, {}, {headers, auth}), 'ArticlePage').item;
    assert.equal(result._id, headers === QUERY_NEW ? 'new-page' : 'old-page');
    assert.deepEqual(result.Related.item, {Title: 'original-a', _id: 'asset-a'});
  }
  await put(gw, 'asset-a', asset('restricted', {_rbac: ['r:Editors:Read']}));
  for (const headers of [{}, QUERY_NEW]) assert.equal(success(await gw.gql(query, {}, {headers, auth: 'epi-single public'}), 'ArticlePage').item.Related.item, null);
  await mutation(gw, 'useNewAccountVersion');
  assert.equal(success(await gw.gql(query), 'ArticlePage').item.Related.item.Title, 'restricted');
  assert.equal(success(await gw.gql(query, {}, {auth: 'epi-single public'}), 'ArticlePage').item.Related.item, null);
});

test('Smooth rebuild A3: complete CMS replacement preserves property types and a non-prefixed external source', async t => {
  const gw = await seed(t); await types(gw, 'catalog', OTHER);
  await put(gw, 'catalog', {__typename: 'CatalogPhoto', Title: 'catalog', _rbac: ['r:Everyone:Read']});
  const model = structuredClone(MODEL); delete model.contentTypes.StandardPage;
  model.contentTypes.NewPage = {contentType: ['_Page'], properties: {Title: str}};
  await candidate(gw, 'new-page', model); await put(gw, 'new-type', document({__typename: 'NewPage', metadata: {types: ['NewPage', '_Page']}}), NEW);
  await mutation(gw, 'useNewAccountVersion');
  assert.ok((await gw.gql('{StandardPage{total}}')).errors);
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['new-page']); assert.deepEqual(await ids(gw, 'NewPage'), ['new-type']);
  assert.equal((await items(gw, undefined, undefined, {auth: 'epi-single public'})).length, 2);
  assert.deepEqual(await items(gw, 'CatalogPhoto', 'Title', {auth: 'epi-single public'}), [{Title: 'catalog'}]);
  await assertSource(gw, 'catalog', OTHER); await assertSource(gw, 'cmp', CMP);
});

test('Smooth rebuild A4: concrete-type ownership survives reload; shared abstract bases do not own documents', async t => {
  const dataDir = scratch(t); let gw = await seed(t, {dataDir});
  await put(gw, 'base-only', {__typename: '_Item', _metadata: {types: ['_Item']}, _rbac: ['r:Everyone:Read']});
  delete store(gw).state.owners['asset-a']; // Legacy concrete-type record with no ownership entry.
  await candidate(gw); gw = await reopen(t, gw, dataDir);
  await mutation(gw, 'useNewAccountVersion');
  assert.equal(store(gw).state.owners['asset-a'], 'cmp');
  assert.equal((await items(gw)).length, 2); assert.ok(store(gw).state.docs['base-only']);
  assert.notEqual(store(gw).state.owners['base-only'], 'default');
});

test('Smooth rebuild A5: legacy unknowns are retained and ambiguous ownership, ID/schema collisions reject atomically', async t => {
  const dataDir = scratch(t);
  let gw = await seed(t, {dataDir});
  await put(gw, 'unknown', {__typename: 'UnregisteredLegacy', Value: 'retain'});
  delete store(gw).state.owners.unknown; // Version-1 record without saved ownership.
  gw = await reopen(t, gw, dataDir);
  await candidate(gw); await mutation(gw, 'useNewAccountVersion');
  assert.ok(store(gw).state.docs.unknown); assert.equal(store(gw).state.owners['new-page'], 'default', 'A DAM URI does not own the CMS page');
  const savedRollback = JSON.stringify(store(gw).state.slots.old);
  for (const problem of ['ambiguous', 'id', 'schema', 'dependency']) {
    await candidate(gw);
    if (problem === 'ambiguous') {
      await types(gw, 'conflict', CMP); await put(gw, 'ambiguous', asset('ambiguous'));
    } else if (problem === 'id') await put(gw, 'asset-a', page('collision'), NEW);
    else {
      const model = structuredClone(MODEL);
      if (problem === 'dependency') model.propertyTypes._ItemMetadata.properties.key = {type: 'Int'};
      else model.propertyTypes.AssetDetails = {properties: {Caption: {type: 'Int'}}};
      await types(gw, 'default', model, NEW);
    }
    const before = snapshot(gw);
    assert.ok((await gw.gql('mutation{useNewAccountVersion}', {}, {headers: {'cg-use-new': 'true'}})).errors, problem);
    assert.equal(snapshot(gw), before); assert.equal(JSON.stringify(store(gw).state.slots.old), savedRollback);
    if (problem === 'ambiguous') {
      await gw.request('/api/content/v3/sources?id=conflict&mode=types', {method: 'DELETE'});
      delete store(gw).state.docs.ambiguous; delete store(gw).state.owners.ambiguous;
    }
  }
});

test('Smooth rebuild B1: latest external creates/updates/deletes appear in both views and stale staged copies cannot win', async t => {
  const gw = await seed(t); await candidate(gw);
  await types(gw, 'cmp', CMP, NEW); await put(gw, 'asset-a', asset('stale-a'), NEW); await put(gw, 'asset-b', asset('stale-b'), NEW);
  await put(gw, 'asset-c', asset('created')); await put(gw, 'asset-a', asset('updated')); await remove(gw, 'asset-b');
  for (const headers of [{}, QUERY_NEW]) assert.deepEqual((await items(gw, undefined, 'Title', {headers})).map(item => item.Title), ['updated', 'created']);
  await mutation(gw, 'useNewAccountVersion');
  assert.deepEqual((await items(gw, undefined, 'Title')).map(item => item.Title), ['updated', 'created']);
  assert.equal(store(gw).state.owners['asset-b'], 'cmp'); assert.ok(store(gw).state.tombstones['asset-b']);
});

test('Smooth rebuild B2: latest external schema/source metadata survives candidate full-type replacement and accept', async t => {
  const gw = await seed(t); await candidate(gw); await types(gw, 'cmp', CMP, NEW);
  const latest = structuredClone(CMP); latest.label = 'DAM v2'; latest.propertyTypes.AssetDetails.properties.Credit = str;
  latest.contentTypes.cmp_PublicImageAsset.properties.Rating = {type: 'Int'};
  await types(gw, 'cmp', latest); await put(gw, 'asset-a', asset('latest', {Details: {Caption: 'now', Credit: 'author'}, Rating: 42}));
  await types(gw, 'default', MODEL, NEW);
  assert.deepEqual((await gw.request('/api/content/v3/types?id=cmp', {headers: NEW})).data, latest);
  for (const headers of [{}, QUERY_NEW]) assert.equal((await items(gw, undefined, 'Details{Credit} Rating', {headers}))[0].Rating, 42);
  await mutation(gw, 'useNewAccountVersion'); await assertSource(gw, 'cmp', latest);
  assert.deepEqual((await items(gw, undefined, 'Details{Credit} Rating'))[0], {Details: {Credit: 'author'}, Rating: 42});
});

test('Smooth rebuild B3: revert retains later DAM bodies/deletions/schema with and without restart', async t => {
  for (const restart of [false, true]) {
    const dataDir = scratch(t); let gw = await seed(t, {dataDir}); await candidate(gw); await mutation(gw, 'useNewAccountVersion');
    await put(gw, 'asset-c', asset('created')); await put(gw, 'asset-a', asset('updated')); await remove(gw, 'asset-b');
    const latest = structuredClone(CMP); latest.propertyTypes.AssetDetails.properties.Credit = str; latest.label = 'after accept';
    await types(gw, 'cmp', latest);
    if (restart) gw = await reopen(t, gw, dataDir);
    await mutation(gw, 'useOldAccountVersion');
    assert.deepEqual(await ids(gw, 'ArticlePage'), ['old-page']);
    assert.deepEqual((await items(gw, undefined, 'Title Details{Credit}')).map(item => item.Title), ['updated', 'created']);
    assert.ok(store(gw).state.tombstones['asset-b']); await assertSource(gw, 'cmp', latest);
  }
});

test('Smooth rebuild B4: abandon and two later cycles retain current DAM and the latest CMS rollback', async t => {
  const gw = await seed(t); await candidate(gw); await put(gw, 'asset-a', asset('during abandon'));
  await mutation(gw, 'abandonSlot'); assert.deepEqual(await ids(gw, 'ArticlePage'), ['old-page']);
  assert.equal((await items(gw))[0].Title, 'during abandon');
  await candidate(gw, 'cycle-one'); await mutation(gw, 'useNewAccountVersion');
  await put(gw, 'asset-a', asset('between cycles')); await remove(gw, 'asset-b');
  await candidate(gw, 'cycle-two'); await mutation(gw, 'useNewAccountVersion');
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['cycle-two']);
  assert.deepEqual(Object.keys(store(gw).state.slots.old.docs), ['cycle-one']);
  await mutation(gw, 'useOldAccountVersion'); assert.deepEqual(await ids(gw, 'ArticlePage'), ['cycle-one']);
  assert.deepEqual(await items(gw, undefined, 'Title'), [{Title: 'between cycles'}]);
});

test('Smooth rebuild B5: explicit source reset during rebuild survives accept/revert and keeps unrelated sources', async t => {
  const gw = await seed(t); await types(gw, 'catalog', OTHER);
  await put(gw, 'catalog', {__typename: 'CatalogPhoto', Title: 'keep'}); await candidate(gw);
  await types(gw, 'cmp', CMP, NEW); await put(gw, 'staged-asset', asset('staged'), NEW);
  await gw.request('/api/content/v3/sources?id=cmp&mode=reset', {method: 'DELETE'});
  for (const action of ['useNewAccountVersion', 'useOldAccountVersion']) {
    await mutation(gw, action);
    assert.equal((await gw.request('/api/content/v3/types?id=cmp')).status, 404);
    assert.ok((await gw.gql('{cmp_PublicImageAsset{total}}')).errors);
    assert.deepEqual(await ids(gw, 'CatalogPhoto'), ['catalog']);
    assert.ok(Object.values(store(gw).state.docs).every(record => record.normalized.__typename !== 'cmp_PublicImageAsset'));
  }
});

test('Smooth rebuild C1: restart boundaries retain ownership/schema/tombstones/candidate/rollback', async t => {
  const dataDir = scratch(t); let gw = await seed(t, {dataDir}); await candidate(gw);
  gw = await reopen(t, gw, dataDir); assert.deepEqual(await ids(gw, 'ArticlePage', {headers: QUERY_NEW}), ['new-page']);
  await put(gw, 'asset-a', asset('updated')); await remove(gw, 'asset-b');
  gw = await reopen(t, gw, dataDir);
  assert.deepEqual(await items(gw, undefined, 'Title', {headers: QUERY_NEW}), [{Title: 'updated'}]);
  assert.equal(store(gw).state.owners['asset-b'], 'cmp'); assert.ok(store(gw).state.tombstones['asset-b']);
  await mutation(gw, 'useNewAccountVersion'); gw = await reopen(t, gw, dataDir);
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['new-page']); assert.deepEqual(Object.keys(store(gw).state.slots.old.docs), ['old-page']);
  await assertSource(gw, 'cmp', CMP); await mutation(gw, 'useOldAccountVersion');
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['old-page']); assert.deepEqual(await items(gw, undefined, 'Title'), [{Title: 'updated'}]);
});

test('Smooth rebuild C2: completed external updates/deletes immediately before and after accept survive', async t => {
  const dataDir = scratch(t); const gw = await seed(t, {dataDir}); await candidate(gw);
  await put(gw, 'asset-a', asset('before')); await remove(gw, 'asset-b');
  await mutation(gw, 'useNewAccountVersion'); assert.deepEqual(await items(gw, undefined, 'Title'), [{Title: 'before'}]);
  await put(gw, 'asset-c', asset('after')); await remove(gw, 'asset-a', '2026-11-17T12:00:01Z');
  assert.deepEqual(await items(gw, undefined, 'Title'), [{Title: 'after'}]);
  const reopened = await reopen(t, gw, dataDir);
  assert.deepEqual(await items(reopened, undefined, 'Title'), [{Title: 'after'}]);
  assert.ok(store(reopened).state.tombstones['asset-a']); assert.ok(store(reopened).state.tombstones['asset-b']);
});

test('Smooth rebuild C3: schema/precondition and partial persistence failures preserve all state and recover prior snapshot', async t => {
  const dataDir = scratch(t); const gw = await seed(t, {dataDir}); await candidate(gw); await mutation(gw, 'useNewAccountVersion');
  await candidate(gw, 'second-candidate'); await put(gw, 'asset-a', asset('current')); await remove(gw, 'asset-b');
  await store(gw).flush();
  const before = snapshot(gw); const file = join(dataDir, 'default', 'store.ndjson'); const disk = readFileSync(file);
  const validate = store(gw).validateTransition;
  store(gw).validateTransition = () => { throw new Error('injected schema precondition failure'); };
  assert.ok((await gw.gql('mutation{useNewAccountVersion}')).errors); assert.equal(snapshot(gw), before);
  store(gw).validateTransition = validate;
  const lines = store(gw).snapshotLines;
  store(gw).snapshotLines = function* (state) { yield* [...lines.call(this, state)].slice(0, 3); throw new Error('injected partial write failure'); };
  assert.ok((await gw.gql('mutation{useNewAccountVersion}')).errors);
  assert.equal(snapshot(gw), before); assert.deepEqual(readFileSync(file), disk);
  store(gw).snapshotLines = lines;
  const recovered = await gateway(t, {dataDir}); assert.deepEqual(JSON.parse(snapshot(recovered)), JSON.parse(before));
  await mutation(gw, 'useNewAccountVersion');
  const committed = await gateway(t, {dataDir}); assert.deepEqual(await ids(committed, 'ArticlePage'), ['second-candidate']);
  assert.deepEqual(await items(committed, undefined, 'Title'), [{Title: 'current'}]);
});

test('Smooth rebuild C4: no-candidate accept and retries retain every source and saved CMS rollback', async t => {
  const gw = await seed(t); const before = snapshot(gw);
  await mutation(gw, 'useNewAccountVersion'); assert.equal(snapshot(gw), before);
  await candidate(gw); await mutation(gw, 'useNewAccountVersion'); const accepted = snapshot(gw);
  await mutation(gw, 'useNewAccountVersion'); assert.equal(snapshot(gw), accepted);
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['new-page']); assert.equal((await items(gw)).length, 2);
});

test('Smooth rebuild C5: default-only rebuild/query-new/accept/revert/abandon retain replacement semantics', async t => {
  const gw = await gateway(t); await types(gw, 'default', MODEL); await put(gw, 'old-page', page('old-page'));
  await candidate(gw); assert.deepEqual(await ids(gw, 'ArticlePage', {headers: QUERY_NEW}), ['new-page']);
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['old-page']); await mutation(gw, 'useNewAccountVersion');
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['new-page']); await mutation(gw, 'useOldAccountVersion');
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['old-page']); await candidate(gw);
  await mutation(gw, 'abandonSlot'); assert.deepEqual(await ids(gw, 'ArticlePage'), ['old-page']);
  assert.deepEqual(await ids(gw, '_Content', {headers: QUERY_NEW}), []);
});

for (const restart of [false, true]) test(`Smooth rebuild R1: pre-schema DAM survives CMS accept/revert (restart=${restart})`, async t => {
  const dataDir = scratch(t); let gw = await gateway(t, {dataDir});
  await types(gw, 'default', MODEL);
  await put(gw, 'old-page', page('old-page'));
  await put(gw, 'asset-a', asset('before-schema'));
  // Remembering owners and persisting must preserve the provisional assignment.
  if (restart) {
    await types(gw, 'default', MODEL);
    gw = await reopen(t, gw, dataDir);
  }
  await types(gw, 'cmp', CMP);
  assert.deepEqual(await items(gw, undefined, 'Title'), [{Title: 'before-schema'}]);
  await candidate(gw); await mutation(gw, 'useNewAccountVersion');
  assert.deepEqual(await items(gw, undefined, 'Title'), [{Title: 'before-schema'}]);
  assert.equal(store(gw).state.owners['asset-a'], 'cmp');
  await put(gw, 'asset-a', asset('after-schema'));
  await mutation(gw, 'useOldAccountVersion');
  assert.deepEqual(await items(gw, undefined, 'Title'), [{Title: 'after-schema'}]);
});

for (const mode of ['types', 'reset']) test(`Smooth rebuild R2: pending external ${mode} preserves live DAM and rollback`, async t => {
  const gw = await seed(t); await candidate(gw); await mutation(gw, 'useNewAccountVersion');
  await candidate(gw, 'next-page');
  await types(gw, 'cmp', CMP, NEW); await put(gw, 'staged-asset', asset('staged'), NEW);
  const live = structuredClone(Object.fromEntries(['types', 'docs', 'tombstones', 'owners'].map(key => [key, store(gw).state[key]])));
  const rollback = JSON.stringify(store(gw).state.slots.old);
  const before = await items(gw);
  const result = await gw.request(`/api/content/v3/sources?id=cmp&mode=${mode}`, {method: 'DELETE', headers: NEW});
  assert.equal(result.status, 200);
  assert.deepEqual(await items(gw), before);
  await assertSource(gw, 'cmp', CMP);
  for (const key of Object.keys(live)) assert.deepEqual(store(gw).state[key], live[key], key);
  assert.equal(JSON.stringify(store(gw).state.slots.old), rollback);
  assert.equal(store(gw).state.slots.new.types.cmp, undefined);
  assert.equal(!!store(gw).state.slots.new.docs['staged-asset'], mode === 'types');
  assert.deepEqual(await items(gw, undefined, undefined, {headers: QUERY_NEW}), before);
  await mutation(gw, 'useNewAccountVersion');
  assert.deepEqual(await items(gw), before);
  await mutation(gw, 'useOldAccountVersion');
  assert.deepEqual(await items(gw), before);
});

test('Smooth rebuild R3: default wins concrete type clash on swap and content clear resets recorded owners', async t => {
  const gw = await seed(t);
  const clashing = structuredClone(CMP);
  clashing.contentTypes.ArticlePage = structuredClone(MODEL.contentTypes.ArticlePage);
  await types(gw, 'cmp', clashing);
  await candidate(gw, 'rebuilt-page');
  assert.equal(await mutation(gw, 'useNewAccountVersion'), 'Done');
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['rebuilt-page']);
  assert.equal((await items(gw)).length, 2);
  await gw.request('/api/content/v2/data', {method: 'DELETE'});
  assert.deepEqual(store(gw).state.owners, {});
  await put(gw, 'asset-a', page('reused-id'));
  assert.equal(store(gw).state.owners['asset-a'], 'default');
});

test('Smooth rebuild R4: persisted store.ndjson uses only 1.4.1-compatible record types while preserving owners across reload', async t => {
  const dataDir = scratch(t);
  let gw = await seed(t, {dataDir});
  await candidate(gw, 'next-page');
  await mutation(gw, 'useNewAccountVersion');
  await store(gw).flush();
  const ndjson = readFileSync(join(dataDir, 'default', 'store.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const allowedV1Records = new Set(['header', 'slot', 'types', 'docs', 'tombstones', 'journals', 'jobs', 'webhook', 'metadata', 'end']);
  assert.ok(ndjson.every(entry => allowedV1Records.has(entry.record)));
  gw = await reopen(t, gw, dataDir);
  assert.equal(store(gw).state.owners['asset-a'], 'cmp');
  assert.equal(store(gw).state.slots.old.owners['old-page'], 'default');
});

test('Smooth rebuild R5: removing a clashing external source resolves ambiguous ownership and source reset clears stale owner markers', async t => {
  const gw = await seed(t);
  await types(gw, 'conflict', CMP);
  await put(gw, 'ambiguous-asset', asset('ambiguous'));
  await candidate(gw, 'after-clash');
  assert.ok((await gw.gql('mutation{useNewAccountVersion}', {}, {headers: {'cg-use-new': 'true'}})).errors);
  // Operator removes the clashing source via normal HTTP API (no manual memory edit).
  assert.equal((await gw.request('/api/content/v3/sources?id=conflict&mode=types', {method: 'DELETE'})).status, 200);
  assert.equal(await mutation(gw, 'useNewAccountVersion'), 'Done');
  assert.equal((await items(gw)).length, 3);
  await put(gw, 'ambiguous-asset', asset('resolved-update'));
  // Resetting cmp removes its owner markers so a later CMS candidate can reuse those IDs cleanly.
  assert.equal((await gw.request('/api/content/v3/sources?id=cmp&mode=reset', {method: 'DELETE'})).status, 200);
  await candidate(gw, 'asset-a');
  await put(gw, 'asset-a', page('reused-after-source-reset'), NEW);
  assert.equal(await mutation(gw, 'useNewAccountVersion'), 'Done');
  assert.deepEqual(await ids(gw, 'ArticlePage'), ['asset-a']);
});

test('Smooth rebuild R6: candidate unregistered/abstract documents promote, update, delete and revert cleanly alongside DAM', async t => {
  const gw = await seed(t);
  await put(gw, 'legacy-keep', {__typename: 'UnregisteredKeep', v: 1});
  await put(gw, 'legacy-update', {__typename: 'Unregistered1', v: 1});
  await put(gw, 'legacy-delete', {__typename: 'UnregisteredDelete', v: 1});
  await candidate(gw, 'next-page');
  await put(gw, 'n-unknown', {__typename: 'Unregistered2', v: 1}, NEW);
  await put(gw, 'legacy-update', {__typename: 'Unregistered1', v: 2}, NEW);
  await remove(gw, 'legacy-delete', '2026-11-17T12:00:00Z', NEW);
  assert.ok(store(gw).view('new').docs['n-unknown']);
  assert.equal(store(gw).view('new').docs['legacy-update'].raw.v, 2);
  assert.equal(store(gw).view('new').docs['legacy-delete'], undefined);
  assert.equal(await mutation(gw, 'useNewAccountVersion'), 'Done');
  assert.ok(store(gw).state.docs['n-unknown']);
  assert.equal(store(gw).state.docs['legacy-update'].raw.v, 2);
  assert.equal(store(gw).state.docs['legacy-delete'], undefined);
  assert.ok(store(gw).state.docs['legacy-keep']);
  assert.equal((await items(gw)).length, 2);
  // Colliding an unregistered candidate document ID with a concrete DAM asset still rejects atomically.
  await candidate(gw, 'collision-check');
  await put(gw, 'asset-a', {__typename: 'UnregisteredCollision'}, NEW);
  assert.ok((await gw.gql('mutation{useNewAccountVersion}', {}, {headers: {'cg-use-new': 'true'}})).errors);
  await mutation(gw, 'abandonSlot');
  // Reverting restores the pre-swap unregistered CMS records and drops candidate-only ones while keeping DAM.
  assert.equal(await mutation(gw, 'useOldAccountVersion'), 'Done');
  assert.equal(store(gw).state.docs['n-unknown'], undefined);
  assert.equal(store(gw).state.docs['legacy-update'].raw.v, 1);
  assert.equal(store(gw).state.docs['legacy-delete'].raw.v, 1);
  assert.equal((await items(gw)).length, 2);
});

test('Smooth rebuild R7: rejected transition flushes prior writes and default claiming a shared type updates existing owner on re-index', async t => {
  const dataDir = scratch(t);
  let gw = await seed(t, {dataDir});
  await candidate(gw, 'bad-candidate');
  await put(gw, 'asset-live-pending-save', asset('must-persist'));
  const validate = store(gw).validateTransition;
  store(gw).validateTransition = () => { throw new Error('synthetic validation rejection'); };
  assert.ok((await gw.gql('mutation{useNewAccountVersion}')).errors);
  store(gw).validateTransition = validate;
  assert.equal(store(gw).savedRevision, store(gw).revision);
  const diskText = readFileSync(join(dataDir, 'default', 'store.ndjson'), 'utf8');
  assert.ok(diskText.includes('asset-live-pending-save'));
  const defaultWithSharedAsset = structuredClone(MODEL);
  defaultWithSharedAsset.contentTypes.cmp_PublicImageAsset = structuredClone(CMP.contentTypes.cmp_PublicImageAsset);
  await types(gw, 'default', defaultWithSharedAsset);
  await put(gw, 'asset-a', asset('reindexed-under-default'));
  assert.equal(store(gw).state.owners['asset-a'], 'default');
  // Reverting a first CMS Smooth Rebuild back to a pre-CMS state where only DAM was registered succeeds.
  const preCms = await gateway(t);
  await types(preCms, 'cmp', CMP);
  await put(preCms, 'asset-first', asset('pre-cms-dam'));
  await candidate(preCms, 'first-cms-page');
  assert.equal(await mutation(preCms, 'useNewAccountVersion'), 'Done');
  assert.deepEqual(await ids(preCms, 'ArticlePage'), ['first-cms-page']);
  assert.equal(await mutation(preCms, 'useOldAccountVersion'), 'Done');
  assert.equal(store(preCms).state.types.default, undefined);
  assert.equal(store(preCms).state.docs['asset-first'].normalized.Title, 'pre-cms-dam');
});
