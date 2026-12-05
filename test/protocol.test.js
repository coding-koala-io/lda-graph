import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {gateway, success, BASIC} from './helpers.js';
import {tenants, A, basic, scratch} from './tenant-helpers.js';
import {MODEL, KEY, GUID, ID, document, stream, index, SEARCH, GET_CONTENT, ARTICLE, CONTENT, ITEM} from './fixtures.js';

test('startup model GET/PUT/POST, minimal schema, source and purge endpoints', async t => {
  const {request, gql, server} = await gateway(t);
  assert.equal((await request('/api/content/v3/types?id=default')).status, 404);
  assert.equal(success(await gql('{ _Content { total items { _id } } }'), '_Content').total, 0);
  await request('/api/content/v3/types', {method: 'PUT', body: MODEL});
  assert.deepEqual((await request('/api/content/v3/types?id=default')).data, MODEL);
  await request('/api/content/v3/types', {method: 'POST', body: {languages: ['fi'], contentTypes: {AnotherPage: {contentType: ['_Page'], properties: {}}}, propertyTypes: {Other: {properties: {label: {type: 'String'}}}}}});
  const merged = (await request('/__debug/types')).data;
  assert.deepEqual(merged.languages, ['fi']);
  assert.ok(merged.contentTypes._Item && merged.contentTypes.ArticlePage && merged.contentTypes.AnotherPage);
  assert.ok(merged.propertyTypes.RichText && merged.propertyTypes.Other);
  assert.equal(merged.preset, 'next');
  assert.deepEqual((await request('/api/content/v3/sources')).data, [{id: 'default', label: 'default', description: ''}]);
  assert.equal((await request('/api/content/v3/sources?id=other')).status, 404);
  await request('/_stream', {method: 'POST', body: index()});
  await request('/api/content/v3/sources?id=default&mode=types', {method: 'DELETE'});
  assert.equal(Object.keys(server.store.state.docs).length, 1);
  assert.equal((await request('/api/content/v3/types')).status, 404);
  await request('/api/content/v2/data?id=default', {method: 'DELETE'});
  assert.equal(Object.keys(server.store.state.docs).length, 0);
  await request('/_stream', {method: 'POST', body: index()});
  await request('/api/content/v3/sources?id=default&mode=reset', {method: 'DELETE'});
  assert.equal(Object.keys(server.store.state.docs).length, 0);
});

test('CMS 12 contenttype replaces the routed model with definitions keyed by name', async t => {
  const {request} = await tenants(t, {dataDir: ':memory:', logDir: ':memory:'});
  const auth = basic(A);
  const path = '/contenttype?id=demo-source';
  const types = '/api/content/v3/types?id=demo-source';
  const name = {helpText: '', type: 'String', searchable: true, index: true};
  const href = {helpText: '', type: 'String', searchable: false, index: true};
  const demo = {abstract: false, base: 'Page', contentType: ['Content']};
  const body = {
    useTypedFieldNames: false, languages: ['en'],
    contentTypes: [{name: 'DemoPage', ...demo, properties: [{name: 'Name', ...name}]}],
    propertyTypes: [{name: 'DemoLink', properties: [{name: 'Href', ...href}]}],
  };
  assert.equal((await request(types, {method: 'PUT', auth, body: MODEL})).status, 200);
  assert.equal((await request(path, {method: 'POST', auth: `epi-single ${A.singleKey}`, body})).status, 401);
  assert.equal((await request(path, {method: 'POST', auth, body})).status, 200);
  assert.deepEqual((await request(types, {auth})).data, {
    useTypedFieldNames: false, languages: ['en'],
    contentTypes: {DemoPage: {...demo, properties: {Name: name}}},
    propertyTypes: {DemoLink: {properties: {Href: href}}},
  });
});

test('stream index/delete/delete_by_paths, ordered operations, journals and jobs', async t => {
  const {request, seed, server} = await gateway(t); await seed();
  const body = stream({index: {_id: 'extra', language_routing: 'sv'}, _hashVersion: 1}, document(), {delete: {_id: 'extra', _hardDeleted: true}}, {index: {_id: 'old'}}, document({metadata: {version: '11'}}), {delete_by_paths: {_hardDeleted: true}}, {paths: [['_metadata.key', KEY], ['_metadata.version', '11'], ['_metadata.locale', 'en']]});
  const result = await request('/_stream', {method: 'POST', body});
  const id = result.data.journalId;
  const journal = (await request(`/journal/stream/stream/${id}`)).data;
  assert.equal(journal.status, 'Completed'); assert.equal(journal.errors, false);
  assert.deepEqual(journal.items.map(i => i.index.Result), ['created', 'deleted', 'created', 'deleted']);
  assert.deepEqual(Object.keys(server.store.state.docs), [ID]);
  const job = {id: 'job', details: [{id, status: 'Processing'}]};
  await request('/journal/indexing', {method: 'POST', body: job});
  const storedJob = (await request('/journal/indexing/job')).data;
  assert.deepEqual(storedJob, {id: 'job', details: [{id, status: 'Completed'}]});
  assert.deepEqual((await request('/journal/indexing/job/status')).data, {id: 'job', status: 'Success', failingJournals: [], error: null, totalJournalIds: 1, succeededJournalIds: 1, failedJournalIds: 0, queuedJournalIds: 0});
  const detail = {id, Status: 'Processing'};
  await request('/journal/indexing', {method: 'POST', body: {id: 'cms12', Details: [detail]}});
  const cms12Job = (await request('/journal/indexing/cms12')).data;
  assert.deepEqual(cms12Job.details, [{id, Status: 'Completed', status: 'Completed'}]);
  assert.deepEqual(cms12Job.Details, [{id, Status: 'Completed', status: 'Completed'}]);
  assert.equal((await request('/journal/indexing/missing/status')).status, 404);
  assert.equal((await request('/journal/stream/missing')).status, 404);
});

test('full and incremental sync jobs report finished per-journal statuses and accurate item counts', async t => {
  const {request} = await gateway(t);
  await request('/api/content/v3/types', {method: 'PUT', body: MODEL});

  // 1. Full synchronization: multi-batch stream indexing registered with Processing journals.
  const fullBatchA = await request('/_stream', {
    method: 'POST',
    body: ['full-1', 'full-2', 'full-3'].map(docId => index(docId, document({metadata: {key: docId}}))).join(''),
  });
  const fullBatchB = await request('/_stream', {
    method: 'POST',
    body: ['full-4', 'full-5'].map(docId => index(docId, document({metadata: {key: docId}}))).join(''),
  });
  const jA = fullBatchA.data.journalId;
  const jB = fullBatchB.data.journalId;
  await request('/journal/indexing', {
    method: 'POST',
    body: {id: 'full-sync-job', details: [{id: `stream/${jA}`, status: 'Processing'}, {id: jB, status: 'Processing'}]},
  });
  const fullJob = (await request('/journal/indexing/full-sync-job')).data;
  assert.deepEqual(fullJob, {
    id: 'full-sync-job',
    details: [{id: `stream/${jA}`, status: 'Completed'}, {id: jB, status: 'Completed'}],
  });
  assert.deepEqual((await request('/journal/indexing/full-sync-job/status')).data, {
    id: 'full-sync-job', status: 'Success', failingJournals: [], error: null,
    totalJournalIds: 2, succeededJournalIds: 2, failedJournalIds: 0, queuedJournalIds: 0,
  });
  const streamA = (await request(`/journal/stream/stream/${jA}`)).data;
  const streamB = (await request(`/journal/stream/${jB}`)).data;
  assert.equal(streamA.status, 'Completed'); assert.equal(streamA.items.length, 3);
  assert.equal(streamB.status, 'Completed'); assert.equal(streamB.items.length, 2);

  // 2. Incremental (delta) synchronization: updates + deletions in batch 1, partial error in batch 2, CMS 12 PascalCase Details/Id/Status.
  const deltaOk = (await request('/_stream', {
    method: 'POST',
    body: stream(
      {index: {_id: 'full-1'}}, document({metadata: {key: 'full-1', displayName___searchable: 'Updated'}}),
      {delete: {_id: 'full-2', _hardDeleted: true}},
      {delete_by_paths: {_hardDeleted: true}}, {paths: [['_metadata.key', 'full-3']]},
    ),
  })).data.journalId;
  const deltaErr = (await request('/_stream', {
    method: 'POST',
    body: stream({index: {_id: 'full-4'}}, document({metadata: {key: 'full-4'}}), 'malformed-delta-line'),
  })).data.journalId;
  await request('/journal/indexing', {
    method: 'POST',
    body: {id: 'delta-sync-job', Details: [{Id: deltaOk, Status: 'Processing'}, {Id: `stream/${deltaErr}`, Status: 'Processing'}]},
  });
  const deltaJob = (await request('/journal/indexing/delta-sync-job')).data;
  assert.deepEqual(deltaJob.details, [
    {Id: deltaOk, id: deltaOk, Status: 'Completed', status: 'Completed'},
    {Id: `stream/${deltaErr}`, id: `stream/${deltaErr}`, Status: 'CompletedWithErrors', status: 'CompletedWithErrors'},
  ]);
  assert.deepEqual(deltaJob.Details, deltaJob.details);
  assert.deepEqual((await request('/journal/indexing/delta-sync-job/status')).data, {
    id: 'delta-sync-job', status: 'Error', failingJournals: [`stream/${deltaErr}`], error: null,
    totalJournalIds: 2, succeededJournalIds: 1, failedJournalIds: 1, queuedJournalIds: 0,
  });
  const deltaStreamOk = (await request(`/journal/stream/${deltaOk}`)).data;
  const deltaStreamErr = (await request(`/journal/stream/${deltaErr}`)).data;
  assert.equal(deltaStreamOk.status, 'Completed');
  assert.deepEqual(deltaStreamOk.items.map(i => i.index.Result), ['updated', 'deleted', 'deleted']);
  assert.equal(deltaStreamErr.status, 'CompletedWithErrors');
  assert.equal(deltaStreamErr.items.length, 2);
});

test('malformed stream recovers, missing source leaves next action intact, job reports Error', async t => {
  const {request, server} = await gateway(t);
  const body = stream('invalid json', {index: {_id: 'missing'}}, {index: {_id: 'bad'}}, '{bad document', {index: {_id: 'good'}}, document(), {delete_by_paths: {}}, {paths: []}, {delete: {_id: 'absent'}});
  const {data: {journalId}} = await request('/_stream', {method: 'POST', body});
  const journal = (await request(`/journal/stream/${journalId}`)).data;
  assert.equal(journal.status, 'CompletedWithErrors');
  assert.equal(journal.errors, true); assert.equal(journal.items.filter(i => i.index.Status === 400).length, 4);
  assert.equal(journal.items.at(-1).index.Result, 'not_found');
  assert.ok(server.store.state.docs.good);
  await request('/journal/indexing', {method: 'POST', body: {id: 'failed', details: [{id: journalId}]}});
  assert.deepEqual((await request('/journal/indexing/failed')).data, {id: 'failed', details: [{id: journalId, status: 'CompletedWithErrors'}]});
  const status = (await request('/journal/indexing/failed/status')).data;
  assert.equal(status.status, 'Error'); assert.deepEqual(status.failingJournals, [journalId]); assert.equal(status.failedJournalIds, 1);
});

test('pre-fix stored jobs and journals report each batch outcome on both endpoints', async t => {
  const dataDir = scratch(t);
  const ts = '2026-01-01T00:00:00.000Z';
  const ids = ['ok', 'stream/bad', 'expired'];
  writeFileSync(join(dataDir, 'store.ndjson'), [
    {record: 'header', version: 1},
    {record: 'journals', id: 'ok', value: {ts, took: 0, errors: false, status: 'done', items: []}},
    {record: 'journals', id: 'bad', value: {ts, took: 1, errors: true, status: 'done', items: []}},
    {record: 'jobs', id: 'old', value: {ts, ogJobId: 'cms-job', id: 'old', details: ids.map(id => ({id, status: 'Processing'}))}},
    {record: 'end'},
  ].map(record => JSON.stringify(record)).join('\n'));
  const {request} = await gateway(t, {dataDir, tenantsFile: join(dataDir, 'absent.json')});
  assert.deepEqual((await request('/journal/indexing/old')).data, {id: 'old', details: [
    {id: 'ok', status: 'Completed'}, {id: 'stream/bad', status: 'CompletedWithErrors'}, {id: 'expired', status: 'Completed'},
  ]});
  assert.deepEqual((await request('/journal/indexing/old/status')).data, {
    id: 'old', status: 'Error', failingJournals: ['stream/bad'], error: null,
    totalJournalIds: 3, succeededJournalIds: 2, failedJournalIds: 1, queuedJournalIds: 0,
  });
  assert.deepEqual((await request('/journal/stream/ok')).data, {took: 0, errors: false, status: 'Completed', items: []});
  assert.deepEqual((await request('/journal/stream/stream/bad')).data, {took: 1, errors: true, status: 'CompletedWithErrors', items: []});
  assert.equal((await request('/journal/stream/expired')).status, 404);
});

test('snapshot protection, soft deletion and _doc event upsert', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  let response = await request('/_stream', {method: 'POST', body: index(ID, document({metadata: {displayName___searchable: 'Stale'}}), {_snapshotTime: '2020-01-01T00:00:00Z'})});
  assert.equal((await request(`/journal/stream/${response.data.journalId}`)).data.items[0].index.Result, 'noop');
  const path = '/_doc/event?language_routing=sv';
  response = await request(path, {method: 'POST', body: document({metadata: {locale: ''}}), headers: {SnapshotTime: '2026-10-14T00:00:00Z'}});
  assert.equal(response.data.result, 'created');
  assert.equal((await request(path, {method: 'POST', body: document()})).data.result, 'updated');
  await request('/_stream', {method: 'POST', body: stream({delete: {_id: ID, _hardDeleted: false}})});
  const query = '{ _Content { total items { _deleted } } }';
  assert.equal(success(await gql(query), '_Content').total, 1);
  assert.equal(success(await gql(query, {}, {headers: {'cg-include-deleted': 'true'}}), '_Content').total, 2);
  assert.equal(success(await gql(query, {}, {auth: 'epi-single public', headers: {'cg-include-deleted': 'true'}}), '_Content').total, 1);
});

test('raw/normalized documents preserve rich text, references, embedded blocks and skip fields', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  const debug = (await request(`/__debug/docs/${ID}`)).data;
  assert.equal(debug.raw['Heading$$String___searchable'], 'x Quick heading');
  assert.equal(debug.normalized.Heading, 'x Quick heading'); assert.equal(debug.normalized.MainBody.html, '<p>Résumé quick content</p>');
  assert.deepEqual(debug.normalized.Payload, {nested: true});
  const result = success(await gql('{ ArticlePage { items { __typename Heading MainBody { html json } Related { key url { default } } ContentArea { __typename _metadata { __typename key ... on ItemMetadata { displayOption } } ... on TeaserBlock { Heading } } Unindexed Payload } } }'), 'ArticlePage');
  assert.equal(result.items[0].ContentArea[0].__typename, 'TeaserBlock');
  assert.equal(result.items[0].ContentArea[0]._metadata.__typename, 'ItemMetadata');
  assert.equal(result.items[0].Related.url.default, '/related');
  assert.equal(result.items[0].Unindexed, 'secret unsearchable');
});

for (const [name, variables, expected] of [
  ['displayName match', {limit: 10, searchPhrase: 'Artic', searchId: null}, 1],
  ['displayName startsWith', {limit: 10, searchPhrase: 'Quick Art', searchId: null}, 1],
  ['key with dashed GUID', {limit: 10, searchPhrase: 'unmatched', searchId: GUID}, 1],
  ['no match', {limit: 10, searchPhrase: 'unmatched', searchId: 'none'}, 0],
]) test(`synthetic SearchProvider: ${name}`, async t => {
  const {gql, seed} = await gateway(t); await seed();
  const result = success(await gql(SEARCH, variables, {headers: {'X-Query-Name': 'SearchProvider'}}), '_Content');
  assert.equal(result.items.length, expected);
  if (expected) assert.deepEqual(result.items[0]._metadata, {__typename: 'InstanceMetadata', Name: 'Quick Article', ContentType: ['ArticlePage', '_Page', '_Content', '_Item'], ContentGuid: KEY, Language: 'en'});
});

test('SearchProvider type like interpolation', async t => {
  const {gql, seed} = await gateway(t); await seed();
  const result = success(await gql(SEARCH.replace('${searchPhrase}', 'ArticlePage'), {searchPhrase: 'nothing', searchId: null}), '_Content');
  assert.equal(result.items.length, 1);
});

test('synthetic GetContentProvider, ArticlePageQuery, _ContentQuery and CRLF _ItemQuery', async t => {
  const {gql, seed} = await gateway(t); await seed();
  assert.equal(success(await gql(GET_CONTENT, {id: KEY, version: '12', status: 'Published'}), '_Content').item._metadata.lastModified, '2026-10-13T08:15:30.123Z');
  const article = success(await gql(ARTICLE), 'ArticlePage'); assert.equal(article.total, 1); assert.equal(article.items[0]._metadata.version, '12');
  assert.equal(success(await gql(CONTENT.replace('3f2a...32hex', KEY)), '_Content').items.length, 1);
  assert.equal(success(await gql(ITEM, '{}'), '_Item').items[0]._itemMetadata.displayName, 'Quick Article');
});

test('auth checks Basic credentials, configured single key, missing auth and query-param key', async t => {
  const {request, gql, seed} = await gateway(t, {appKey: 'local', secret: 'local', singleKey: 'public'}); await seed();
  for (const auth of [null, 'epi-single wrong', `Basic ${Buffer.from('wrong:wrong').toString('base64')}`, 'Bearer token']) assert.equal((await request('/content/v2', {method: 'POST', body: {query: '{ _Content { total } }'}, auth})).status, 401);
  assert.equal((await request('/api/content/v3/types', {auth: 'epi-single public'})).status, 401);
  assert.equal((await request('/content/v2?auth=public', {method: 'POST', body: {query: '{ _Content { total } }'}, auth: null})).status, 200);
  assert.equal(success(await gql('{ _Content { total } }', {}, {auth: 'epi-single public'}), '_Content').total, 1);
  assert.equal((await request('/content/v2', {auth: null, headers: {Accept: 'text/html'}})).status, 200);
});

test('single-key hides drafts, restricted, expired and deleted; Basic roles/username constrain ACL', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  await request('/_stream', {method: 'POST', body: index('draft', document({metadata: {status: 'Draft'}})) + index('restricted', document({_rbac: ['r:Editors:Read']})) + index('user', document({_rbac: ['u:Jane Doe:Read']})) + index('expired', document({metadata: {expired: '2000-01-01T00:00:00Z'}}))});
  const query = '{ _Content { items { _id } total } }';
  assert.equal(success(await gql(query), '_Content').total, 5);
  assert.equal(success(await gql(query, {}, {auth: null}), '_Content').total, 1);
  assert.equal(success(await gql(query, {}, {headers: {'cg-include-expired': 'false'}}), '_Content').total, 4);
  const role = success(await gql(query, {}, {headers: {'cg-roles': 'Editors%2COther'}}), '_Content');
  assert.equal(role.total, 4); assert.ok(role.items.some(d => d._id === 'restricted')); assert.ok(!role.items.some(d => d._id === 'user'));
  assert.equal(success(await gql(query, {}, {headers: {'cg-username': 'Jane%20Doe'}}), '_Content').total, 4);
});

test('paging cursor overrides skip; facets/autocomplete use full filtered set', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  await request('/_stream', {method: 'POST', body: index('two', document({metadata: {displayName___searchable: 'Quick Second'}})) + index('three', document({__typename: 'StandardPage', metadata: {types: ['StandardPage', '_Page', '_Content', '_Item'], displayName___searchable: 'Third'}}))});
  const query = 'query($cursor:String,$skip:Int){ _Content(limit:1, skip:$skip, cursor:$cursor, orderBy:{_id:ASC}) { items {_id} total(all:true) cursor facets { _metadata { types(filters:["ArticlePage","StandardPage"],limit:10) {name count} } } autocomplete { _metadata { displayName(value:"Quick",limit:10) } } } }';
  const first = success(await gql(query), '_Content'); assert.equal(first.total, 3); assert.ok(first.cursor);
  assert.deepEqual(first.facets._metadata.types, [{name: '_Content', count: 3}, {name: '_Item', count: 3}, {name: '_Page', count: 3}, {name: 'ArticlePage', count: 2}, {name: 'StandardPage', count: 1}]);
  assert.deepEqual(first.autocomplete._metadata.displayName, ['Quick Article', 'Quick Second']);
  const next = success(await gql(query, {cursor: first.cursor, skip: 999}), '_Content'); assert.equal(next.items[0]._id, 'three');
  const last = success(await gql(query, {cursor: next.cursor}), '_Content'); assert.equal(last.cursor, ''); assert.equal(last.items[0]._id, 'two');
});

test('locale, ids and variation choices including originals', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  await request('/_stream', {method: 'POST', body: index('sv', document({metadata: {locale: 'sv'}})) + index('neutral', document({metadata: {locale: ''}}), {language_routing: ''}) + index('us', document({metadata: {locale: 'en-US'}})) + index('variant', document({metadata: {variation: 'a'}}))});
  async function total(args = '') { return success(await gql(`{ _Content${args ? `(${args})` : ''} {total} }`), '_Content').total; }
  assert.equal(await total(), 4); assert.equal(await total('locale:en'), 1); assert.equal(await total('locale:[sv, NEUTRAL]'), 2); assert.equal(await total('locale:en_US'), 1);
  assert.equal(await total('variation:{include:ALL}'), 5); assert.equal(await total('variation:{include:NONE}'), 4); assert.equal(await total('variation:{include:SOME,value:["a"]}'), 1); assert.equal(await total('variation:{include:SOME,value:["a"],includeOriginal:true}'), 5);
  assert.equal(await total(`ids:["${ID}"]`), 1); assert.equal(await total(`ids:["${GUID.toUpperCase()}"]`), 4);
});

test('smooth rebuild keeps new documents/types isolated and mutations accept/revert/discard', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  assert.equal(success(await gql('mutation { deployNewAccountVersion(languages:["en"]) }'), 'deployNewAccountVersion'), 'Done');
  const newModel = structuredClone(MODEL); newModel.contentTypes.NewPage = {contentType: ['_Page'], properties: {NewField: {type: 'String'}}};
  await request('/api/content/v3/types', {method: 'PUT', body: newModel, headers: {'cg-deploy-new': 'true'}});
  await request('/_stream', {method: 'POST', body: index('new', document({__typename: 'NewPage', metadata: {types: ['NewPage', '_Page', '_Content', '_Item']}, 'NewField$$String': 'new field'}), {version: 'new'})});
  assert.equal(success(await gql('{ _Content {items {_id}} }'), '_Content').items[0]._id, ID);
  assert.equal(success(await gql('{ NewPage {items {NewField}} }', {}, {headers: {'cg-use-new': 'true'}}), 'NewPage').items[0].NewField, 'new field');
  assert.ok((await gql('{ NewPage {total} }')).errors);
  assert.equal(success(await gql('mutation { useNewAccountVersion(languages:["en"]) }'), 'useNewAccountVersion'), 'Done');
  assert.equal(success(await gql('{ _Content {items {_id}} }'), '_Content').items[0]._id, 'new');
  assert.deepEqual(Object.keys((await request('/__debug/stats')).data.slots), ['live', 'new', 'old']);
  for (const mutation of ['useOldAccountVersion', 'abandonSlot']) {
    await gql('mutation { deployNewAccountVersion }');
    await request('/_doc/unwanted?version=new', {method: 'POST', body: document()});
    assert.equal(success(await gql(`mutation { ${mutation} }`), mutation), 'Done');
    assert.equal(success(await gql('{ _Content {total} }'), '_Content').total, 1);
    assert.equal(success(await gql('{ _Content {items {_id}} }'), '_Content').items[0]._id, ID);
  }
  assert.ok((await gql('{ NewPage {total} }')).errors);
  assert.ok((await gql('mutation { abandonSlot }', {}, {auth: 'epi-single public'})).errors);
});

test('CMS 12 smooth rebuild stages types and documents before promoting them', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  const deploy = await request('/content/v2?slot=new', {method: 'POST', body: {query: 'mutation { deployNewAccountVersion(languages: ["en","sv"]) }'}});
  assert.equal(deploy.status, 200);
  assert.equal(success(deploy.data, 'deployNewAccountVersion'), 'Done');
  const types = {useTypedFieldNames: false, languages: ['en', 'sv'], contentTypes: [{name: 'OrchardPage', base: 'Page', contentType: ['Content'], properties: []}]};
  assert.equal((await request('/contenttype', {method: 'POST', headers: {'cg-deploy-new': 'true'}, body: types})).status, 200);
  const body = stream({index: {_id: 'orchard', language_routing: 'en', version: 'new'}, _hashVersion: 1}, document({__typename: 'OrchardPage', metadata: {types: ['OrchardPage', 'Content']}}));
  assert.equal((await request('/_stream', {method: 'POST', headers: {'Content-Type': 'application/x-ndjson'}, body})).status, 200);
  assert.deepEqual(success(await gql('{ _Content {items {_id}} }'), '_Content').items, [{_id: ID}]);
  const query = '{ OrchardPage {items {_id}} }';
  assert.ok((await gql(query)).errors);
  assert.deepEqual(success(await gql(query, {}, {headers: {'cg-query-new': 'true'}}), 'OrchardPage').items, [{_id: 'orchard'}]);
  assert.deepEqual((await request('/__debug/stats')).data.slots, {live: 1, new: 1, old: null});
  const accept = await request('/content/v2', {method: 'POST', headers: {'cg-use-new': 'true'}, body: {query: 'mutation { useNewAccountVersion(languages: ["en","sv"]) }'}});
  assert.equal(accept.status, 200);
  assert.equal(success(accept.data, 'useNewAccountVersion'), 'Done');
  assert.deepEqual(success(await gql(query), 'OrchardPage').items, [{_id: 'orchard'}]);
  assert.deepEqual((await request('/__debug/stats')).data.slots, {live: 1, new: null, old: 1});
});

test('GraphQL parse/validation/coercion errors, operationName and variables string/null', async t => {
  const {request, gql, seed} = await gateway(t); await seed();
  for (const query of ['{', '{ missing }', 'query($n:Int!){_Content(limit:$n){total}}']) {
    const result = await gql(query); assert.ok(result.errors.length); assert.ok(result.extensions.correlationId);
  }
  assert.ok((await gql('{ _Content {total} }', '{bad')).errors);
  assert.equal(success(await gql('{_Content{total}}', null), '_Content').total, 1);
  assert.equal(success(await gql('query A{_Content{total}} query B{ArticlePage{total}}', '{}', {operationName: 'B'}), 'ArticlePage').total, 1);
  assert.equal((await request('/content/v2', {method: 'POST', body: '{bad'})).status, 400);
  assert.ok((await request('/content/v2?query=' + encodeURIComponent('{_Content{total}}'))).data.data);
});

test('extract text/binary, clientlog, webhooks, locale deletion and debug reset', async t => {
  const {request, seed, server} = await gateway(t); await seed();
  assert.deepEqual((await request('/extract?cache=1s', {method: 'POST', body: 'Résumé', headers: {'Content-Type': 'application/octet-stream'}})).data, {type: 'text/plain', language: '', text: 'Résumé'});
  assert.equal((await request('/extract', {method: 'POST', body: new Uint8Array([255, 0, 12])})).data.text, '');
  assert.equal((await request('/clientlog', {method: 'POST', body: {level: 'Info', content: 'test'}})).status, 204);
  const hook = (await request('/api/webhooks', {method: 'POST', body: {url: 'http://localhost/hook', event: 'publish'}})).data;
  assert.ok(hook.id); assert.deepEqual((await request('/api/webhooks')).data, [hook]);
  await request(`/api/webhooks/${hook.id}`, {method: 'DELETE'}); assert.deepEqual((await request('/api/webhooks')).data, []);
  await request('/account?language_routing=en&softDelete=true', {method: 'DELETE'}); assert.equal(Object.keys(server.store.state.docs).length, 0);
  await seed(); await request('/__debug/reset', {method: 'POST'});
  assert.deepEqual(server.store.state.docs, {}); assert.deepEqual(server.store.state.types, {}); assert.deepEqual(server.store.state.journals, {});
});
