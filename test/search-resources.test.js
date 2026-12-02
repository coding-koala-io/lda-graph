import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import {candidatesFor} from '../src/indexes.js';
import {document, index, MODEL} from './fixtures.js';
import {gateway, success} from './helpers.js';
import {A, basic, preview} from './tenant-helpers.js';

const synonymsPath = '/resources/synonyms';
const collectionsPath = '/api/pinned/collections';
const pinnedKey = '40000000000040008000000000000004';
const sofa = 'Modular sofa';
const couch = 'Folding couch';
const pinnedHeading = 'Furniture care guide';

async function setup(t) {
  const app = await gateway(t);
  const {request, gql} = app;
  assert.equal((await request('/api/content/v3/types', {method: 'PUT', body: MODEL})).status, 200);
  const body = [
    ['40000000000040008000000000000002', sofa, 'en'],
    ['40000000000040008000000000000003', couch, 'en'],
    [pinnedKey, pinnedHeading, 'en'],
    ['40000000000040008000000000000005', 'Reservsofa', 'sv'],
  ].map(([key, heading, locale]) => index(key, document({
    'Heading$$String___searchable': heading,
    metadata: {key, locale},
  }), {language_routing: locale})).join('');
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  async function search(term, {slots, pin, collection = 'furniture', locale = 'en', limit = 20} = {}) {
    const filter = slots ? `synonyms: ${slots}` : '';
    const pinned = pin == null ? '' : `pinned: {phrase: ${JSON.stringify(pin)}, collections: [${JSON.stringify(collection)}]}`;
    const result = success(await gql(`query ($term: String!) {
      ArticlePage(locale: ${locale}, limit: ${limit}, where: {Heading: {contains: $term, ${filter}}}, ${pinned}) {
        total items { Heading _score }
      }
    }`, {term}), 'ArticlePage');
    return {headings: result.items.map(item => item.Heading), total: result.total, scores: result.items.map(item => item._score)};
  }
  return {...app, search};
}

async function putSynonyms(request, body, params = '') {
  const result = await request(synonymsPath + params, {method: 'PUT', body, headers: {'Content-Type': 'text/plain'}});
  assert.equal(result.status, 204);
}

async function pinGuide(request, item = {}) {
  const collection = await request(collectionsPath, {method: 'POST', body: {title: 'Furniture', key: 'furniture', isActive: true}});
  assert.equal(collection.status, 200);
  const itemsPath = `${collectionsPath}/${collection.data.id}/items`;
  const pin = await request(itemsPath, {method: 'POST', body: {phrases: 'modular sofa', targetKey: pinnedKey, language: 'en', ...item}});
  assert.equal(pin.status, 200);
  return `${itemsPath}/${pin.data.id}`;
}

test('synonym slots expand equivalent words in both directions only when selected', async t => {
  const {request, search, gql} = await setup(t);
  await putSynonyms(request, 'sofa, couch', '?language_routing=en');
  await putSynonyms(request, 'settee => sofa\r\nloveseat, couch', '?language_routing=en&synonym_slot=TWO');
  assert.deepEqual((await search('sofa')).headings, [sofa]);
  assert.deepEqual((await search('SOFA', {slots: 'ONE'})).headings, [sofa, couch]);
  assert.deepEqual((await search('couch', {slots: 'ONE'})).headings, [couch, sofa]);
  assert.deepEqual((await search('sofa', {slots: 'TWO'})).headings, [sofa]);
  assert.deepEqual((await search('settee', {slots: 'TWO'})).headings, [sofa]);
  assert.deepEqual((await search('loveseat', {slots: '[ONE, TWO]'})).headings, [couch]);
  assert.deepEqual((await search('folding sofa', {slots: 'ONE'})).headings, [couch]);
  assert.deepEqual((await search('couch', {slots: 'ONE', locale: 'sv'})).headings, []);
  const fulltext = success(await gql('{ArticlePage(locale:en,where:{_fulltext:{contains:"sofa",synonyms:ONE}}){total}}'), 'ArticlePage');
  assert.equal(fulltext.total, 2);
  await putSynonyms(request, `guide, ${pinnedKey}`, '?language_routing=en&synonym_slot=two');
  const indexed = success(await gql('{ArticlePage(locale:en,where:{_metadata:{key:{eq:"guide",synonyms:TWO}}}){items{Heading}}}'), 'ArticlePage');
  assert.deepEqual(indexed.items.map(item => item.Heading), [pinnedHeading]);
});

test('a synonym mapping never removes a plain contains match inside a longer word', async t => {
  const {request, search} = await setup(t);
  assert.deepEqual((await search('sofa', {locale: 'sv'})).headings, ['Reservsofa']);
  await putSynonyms(request, 'sofa, couch', '?language_routing=sv');
  assert.deepEqual((await search('sofa', {slots: 'ONE', locale: 'sv'})).headings, ['Reservsofa']);
});

test('active collection promotes the pinned result only for its whole phrase', async t => {
  const {request, search} = await setup(t);
  const pinPath = await pinGuide(request);
  const result = await search('modular sofa', {pin: 'MODULAR SOFA'});
  assert.deepEqual(result.headings, [pinnedHeading, sofa]);
  assert.equal(result.total, 2);
  assert.ok(result.scores[0] > result.scores[1]);
  assert.deepEqual((await search('modular sofa', {pin: 'modular sofa', limit: 1})).headings, [pinnedHeading]);
  assert.deepEqual((await search('modular sofa', {pin: 'sofa'})).headings, [sofa]);
  assert.deepEqual((await search('modular sofa', {pin: 'new modular sofa'})).headings, [sofa]);
  assert.deepEqual((await search('modular sofa', {pin: 'modular sofa', collection: 'other'})).headings, [sofa]);
  assert.deepEqual((await search('couch', {pin: 'couch'})).headings, [couch]);
  assert.equal((await request(pinPath, {method: 'PUT', body: {
    phrases: 'modular sofa', targetKey: pinnedKey, language: 'en', isActive: false,
  }})).status, 200);
  assert.deepEqual((await search('modular sofa', {pin: 'modular sofa'})).headings, [sofa]);
});

test('clearing synonym files and deleting pins restore their respective earlier results', async t => {
  const {request, search} = await setup(t);
  const options = {slots: 'ONE', pin: 'modular sofa'};
  const baseline = await search('modular sofa', options);
  await putSynonyms(request, 'modular sofa, folding couch');
  const pinPath = await pinGuide(request);
  assert.deepEqual((await search('modular sofa', options)).headings, [pinnedHeading, sofa, couch]);
  assert.equal((await request(pinPath, {method: 'DELETE'})).status, 204);
  assert.deepEqual((await search('modular sofa', options)).headings, [sofa, couch]);
  await putSynonyms(request, '');
  assert.deepEqual(await search('modular sofa', options), baseline);
  await putSynonyms(request, 'modular sofa, folding couch');
  assert.equal((await request(synonymsPath, {method: 'DELETE'})).status, 204);
  assert.deepEqual(await search('modular sofa', options), baseline);
});

test('ordinary searches retain their original results and scores', async t => {
  const {request, search} = await setup(t);
  const baseline = await search('modular sofa');
  assert.deepEqual(baseline, {headings: [sofa], total: 1, scores: [0]});
  assert.deepEqual(await search('modular sofa', {slots: 'ONE', pin: 'modular sofa'}), baseline);
  await putSynonyms(request, 'modular sofa, folding couch');
  await pinGuide(request);
  assert.deepEqual(await search('modular sofa'), baseline);
});

test('one exact match ranks above three synonym-only field matches', async t => {
  const {request, gql} = await setup(t);
  await putSynonyms(request, 'sofa, couch', '?language_routing=en');
  const body = index('three-expanded-fields', document({
    'Heading$$String___searchable': 'couch', 'Tags$$String': ['couch'],
    metadata: {displayName___searchable: 'couch'},
  }));
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  const {items} = success(await gql(`{
    ArticlePage(locale: en, where: {_or: [
      {Heading: {contains: "sofa", synonyms: ONE}},
      {Tags: {contains: "sofa", synonyms: ONE}},
      {_metadata: {displayName: {contains: "sofa", synonyms: ONE}}}
    ]}) {items {Heading _score}}
  }`), 'ArticlePage');
  assert.deepEqual(items.map(item => item.Heading), [sofa, 'couch', couch]);
  assert.ok(items[0]._score > items[1]._score);
  assert.ok(items[1]._score > items[2]._score);
});

test('an exact match in a locale without synonyms ranks above a synonym-only match', async t => {
  const {request, gql} = await gateway(t);
  assert.equal((await request('/api/content/v3/types', {method: 'PUT', body: MODEL})).status, 200);
  const body = [['en', 'couch'], ['sv', 'sofa']].map(([locale, heading]) => index(locale, document({
    'Heading$$String___searchable': heading, metadata: {locale},
  }), {language_routing: locale})).join('');
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  await putSynonyms(request, 'sofa, couch', '?language_routing=en');
  const {items} = success(await gql(`{
    ArticlePage(locale: ALL, where: {Heading: {contains: "sofa", synonyms: ONE}}) {items {Heading _score}}
  }`), 'ArticlePage');
  assert.deepEqual(items.map(item => item.Heading), ['sofa', 'couch']);
  assert.ok(items[0]._score > items[1]._score);
});

test('synonym-enabled equality preserves case when the requested term has no mapping', async t => {
  const {request, gql} = await setup(t);
  const body = index('exact-sofa', document({'Heading$$String___searchable': 'sofa'}));
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  const query = `query ($term: String!) {
    ArticlePage(locale: en, where: {Heading: {eq: $term, synonyms: TWO}}) {items {Heading}}
  }`;
  async function headings(term) {
    return success(await gql(query, {term}), 'ArticlePage').items.map(item => item.Heading);
  }
  assert.deepEqual(await headings('SOFA'), []);
  await putSynonyms(request, 'sofa, couch', '?language_routing=en&synonym_slot=two');
  assert.deepEqual(await headings('SOFA'), []);
  assert.deepEqual(await headings('sofa'), ['sofa']);
  assert.deepEqual(await headings('couch'), ['sofa']);
});

test('synonym files and query expansion stay scoped to their content source', async t => {
  const {request, gql} = await setup(t);
  const sourceA = '?language_routing=en&source_routing=default';
  const sourceB = '?language_routing=en&source_routing=catalog';
  const model = {contentTypes: {CatalogPage: MODEL.contentTypes.ArticlePage}};
  assert.equal((await request('/api/content/v3/types?id=catalog', {method: 'PUT', body: model})).status, 200);
  const body = [['CatalogPage', 'Catalog couch'], [undefined, 'Metadata-only couch']]
    .map(([__typename, heading]) => index(heading, document({
      __typename, 'Heading$$String___searchable': heading,
      metadata: {types: ['CatalogPage', '_Page', '_Content', '_Item']},
    }))).join('');
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  await putSynonyms(request, 'settee => couch', sourceA);
  await putSynonyms(request, 'loveseat => couch', sourceB);
  assert.equal((await request(synonymsPath + sourceA)).data, 'settee => couch');
  assert.equal((await request(synonymsPath + sourceB)).data, 'loveseat => couch');
  async function results(root, term) {
    return success(await gql(`query ($term: String!) {
      ${root}(locale: en, where: {Heading: {contains: $term, synonyms: ONE}}) {items {Heading}}
    }`, {term}), root).items.map(item => item.Heading);
  }
  assert.deepEqual(await results('ArticlePage', 'settee'), [couch]);
  assert.deepEqual(await results('ArticlePage', 'loveseat'), []);
  assert.deepEqual((await results('CatalogPage', 'loveseat')).toSorted(), ['Catalog couch', 'Metadata-only couch']);
  assert.deepEqual(await results('CatalogPage', 'settee'), []);
  assert.equal((await request(synonymsPath + sourceB, {method: 'DELETE'})).status, 204);
  assert.equal((await request(synonymsPath + sourceB)).data, '');
  assert.deepEqual(await results('ArticlePage', 'settee'), [couch]);
});

test('synonym uploads accept the entry limits and reject oversized replacements', async t => {
  const {request} = await gateway(t);
  const maxSize = 'é'.repeat(498) + ',foo';
  await putSynonyms(request, maxSize);
  const tooWide = await request(synonymsPath, {method: 'PUT', body: maxSize + 'a'});
  assert.equal(tooWide.status, 400);
  assert.match(tooWide.data.message, /1,000 bytes/);
  assert.equal((await request(synonymsPath)).data, maxSize);
  const maxEntries = 'sofa,couch\r\n'.repeat(50000);
  await putSynonyms(request, maxEntries);
  const tooMany = await request(synonymsPath, {method: 'PUT', body: maxEntries + 'seat,chair'});
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.data.message, /50,000 entries/);
  assert.equal((await request(synonymsPath)).data, maxEntries);
});

test('synonyms and pins accept signed HMAC requests and pins accept a tenant Bearer token', async t => {
  const appKey = 'test-app';
  const key = Buffer.from('synthetic signing material');
  const {request} = await gateway(t, {appKey, secret: key.toString('base64')});
  let nonceCount = 0;
  function hmac(method, path, body = '', timestamp = Date.now(), nonce = `local-test-${++nonceCount}`) {
    const digest = createHash('md5').update(body).digest('base64');
    const signature = createHmac('sha256', key).update([appKey, method, path, timestamp, nonce, digest].join('')).digest('base64');
    return `epi-hmac ${appKey}:${timestamp}:${nonce}:${signature}`;
  }
  const path = synonymsPath + '?language_routing=en&source_routing=default';
  const file = 'sofa,couch';
  const auth = hmac('PUT', path, file);
  assert.equal((await request(path, {method: 'PUT', auth, body: file})).status, 204);
  assert.equal((await request(path, {method: 'PUT', auth, body: file})).status, 401);
  assert.equal((await request(path, {method: 'PUT', auth: hmac('PUT', path, file, Date.now() - 600_000), body: file})).status, 401);
  assert.equal((await request(path, {method: 'PUT', auth: hmac('PUT', path, file), body: 'sofa,settee'})).status, 401);
  assert.equal((await request(synonymsPath, {method: 'PUT', auth: hmac('PUT', path, file), body: file})).status, 401);
  const body = JSON.stringify({title: 'Local pins', key: 'local-pins'});
  const collectionAuth = hmac('POST', collectionsPath, body);
  const created = await request(collectionsPath, {method: 'POST', auth: collectionAuth, body});
  assert.equal(created.status, 200);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = `${encode({alg: 'HS256'})}.${encode({iss: 'graph', aud: 'graph', appKey})}`;
  const signature = createHmac('sha256', key).update(claims).digest('base64url');
  const bearer = `Bearer ${claims}.${signature}`;
  const collection = await request(`${collectionsPath}/${created.data.id}`, {auth: bearer});
  assert.equal(collection.status, 200);
  assert.equal(collection.data.key, 'local-pins');
  const item = await request(`${collectionsPath}/${created.data.id}/items`, {
    method: 'POST', auth: bearer, body: {phrases: 'sofa', targetKey: 'guide'},
  });
  assert.equal(item.status, 200);
  assert.equal((await request(collectionsPath, {auth: `${bearer}a`})).status, 401);
  assert.equal((await request(path, {auth: bearer})).status, 401);
  assert.equal((await request('/api/content/v3/types', {auth: bearer})).status, 401);
  assert.equal((await request(collectionsPath, {auth: null})).status, 401);
});

test('pin management rejects writes with an expired preview token', async t => {
  const {request} = await gateway(t, {appKey: A.appKey, secret: A.secret});
  const expired = preview(A, A, {exp: 1});
  const body = {title: 'Local pins', key: 'local-pins'};
  assert.equal((await request(collectionsPath, {method: 'POST', auth: expired, body})).status, 401);
  assert.deepEqual((await request(collectionsPath, {auth: basic(A)})).data, []);
  const current = preview(A, A, {exp: Math.floor(Date.now() / 1000) + 60});
  assert.equal((await request(collectionsPath, {method: 'POST', auth: current, body})).status, 200);
});

test('pinned collection pages are sorted before slicing and never repeat collections', async t => {
  const {request} = await gateway(t);
  const titles = Array.from({length: 21}, (_, i) => `Collection ${String(i + 1).padStart(2, '0')}`);
  for (const title of titles.toReversed()) {
    const result = await request(collectionsPath, {method: 'POST', body: {title, key: title.replace(' ', '-')}});
    assert.equal(result.status, 200);
  }
  const sorted = `${collectionsPath}?sort=title:ASC`;
  for (const [path, expected] of [[sorted, titles], [`${sorted}&page=1`, titles.slice(0, 20)],
    [`${sorted}&page=2`, titles.slice(20)], [`${sorted}&page=3`, []]]) {
    const result = await request(path);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.map(value => value.title), expected);
  }
});

test('pinned lists sort collections and sort filtered items before applying offset and limit', async t => {
  const {request} = await gateway(t);
  const addCollection = title => request(collectionsPath, {method: 'POST', body: {title, key: title}});
  const first = await addCollection('Zulu');
  assert.equal(first.status, 200);
  assert.equal((await addCollection('Alpha')).status, 200);
  const collections = await request(`${collectionsPath}?sort=created_at:DESC`);
  assert.equal(collections.status, 200);
  assert.ok(collections.data[0].createdAt >= collections.data[1].createdAt);
  const byTitle = await request(`${collectionsPath}?sort=title:ASC`);
  assert.equal(byTitle.status, 200);
  assert.deepEqual(byTitle.data.map(value => value.title), ['Alpha', 'Zulu']);
  const itemsPath = `${collectionsPath}/${first.data.id}/items`;
  for (const [priority, phrases] of [[1, 'sofa'], [30, 'SOFA'], [20, 'sofa'], [100, 'desk']]) {
    const result = await request(itemsPath, {method: 'POST', body: {phrases, priority, targetKey: `key-${priority}`}});
    assert.equal(result.status, 200);
  }
  const items = await request(`${itemsPath}?sort=-priority&phrase=sofa&offset=1&limit=1`);
  assert.equal(items.status, 200);
  assert.deepEqual(items.data.map(value => value.priority), [20]);
});

test('facet filtering makes the sixth pin eligible for promotion', async t => {
  const {request, gql} = await setup(t);
  const lastPin = await pinGuide(request, {priority: 1});
  const itemsPath = lastPin.slice(0, lastPin.lastIndexOf('/'));
  let body = '';
  for (let i = 0; i < 5; i++) {
    const targetKey = `5000000000004000800000000000000${i}`;
    const added = await request(itemsPath, {method: 'POST', body: {phrases: 'modular sofa', targetKey, priority: 10 + i}});
    assert.equal(added.status, 200);
    body += index(targetKey, document({
      'Heading$$String___searchable': `Pinned ${i}`, 'Tags$$String': ['Exclude'], metadata: {key: targetKey},
    }));
  }
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  const query = facets => `{ArticlePage(locale: en, where: {Heading: {contains: "modular sofa"}},
    pinned: {phrase: "modular sofa"}) {total items {Heading} ${facets}}}`;
  const unfiltered = success(await gql(query('')), 'ArticlePage');
  assert.deepEqual(unfiltered.items.map(item => item.Heading), ['Pinned 4', 'Pinned 3', 'Pinned 2', 'Pinned 1', 'Pinned 0', sofa]);
  const filtered = success(await gql(query('facets {Tags(filters: ["News"]) {name count}}')), 'ArticlePage');
  assert.equal(filtered.total, 2);
  assert.deepEqual(filtered.items.map(item => item.Heading), [pinnedHeading, sofa]);
  assert.equal(filtered.facets.Tags.find(tag => tag.name === 'Exclude').count, 5);
});

test('selecting a synonym slot keeps indexed equality candidates when no files are configured', async t => {
  const {server, gql} = await setup(t);
  const docs = server.store.slot('live').docs;
  const args = {where: {_metadata: {key: {eq: pinnedKey, synonyms: ['ONE']}}}};
  assert.deepEqual(candidatesFor(docs, 'ArticlePage', args), [pinnedKey]);
  const {items} = success(await gql(`{ArticlePage(where: {_metadata: {key: {eq: "${pinnedKey}", synonyms: ONE}}}) {items {Heading}}}`), 'ArticlePage');
  assert.deepEqual(items.map(item => item.Heading), [pinnedHeading]);
});

test('strong direct non-synonym _or match outranks direct synonym-field match', async t => {
  const {request, gql} = await setup(t);
  await putSynonyms(request, 'sofa, couch', '?language_routing=en');
  const body = index('boosted-direct-plus-synonym', document({
    'Heading$$String___searchable': 'sofa',
    'Tags$$String': ['couch'],
  }));
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  const {items} = success(await gql(`{
    ArticlePage(locale: en, where: {_or: [
      {Heading: {match: "sofa", boost: 5}},
      {Tags: {contains: "sofa", synonyms: ONE}}
    ]}) {items {_id Heading _score}}
  }`), 'ArticlePage');
  assert.equal(items[0]._id, 'boosted-direct-plus-synonym');
  assert.ok(items[0]._score > 1);
});

test('synonym-enabled non-scoring filters preserve newest-first tie order', async t => {
  const {request, gql} = await setup(t);
  await putSynonyms(request, 'news, bulletin', '?language_routing=en');
  const body = [
    ['older', 'news', '2026-01-01T00:00:00Z'],
    ['newer', 'news', '2026-02-01T00:00:00Z'],
    ['synonym', 'bulletin', '2026-03-01T00:00:00Z'],
  ].map(([id, heading, lastModified]) => index(id, document({
    'Heading$$String___searchable': heading,
    metadata: {lastModified},
  }))).join('');
  assert.equal((await request('/_stream', {method: 'POST', body})).status, 200);
  const {items} = success(await gql(`{
    ArticlePage(locale: en, where: {Heading: {eq: "news", synonyms: ONE}}) {items {_id _score}}
  }`), 'ArticlePage');
  assert.deepEqual(items.map(item => item._id), ['newer', 'older', 'synonym']);
  assert.ok(items[0]._score > items[2]._score);
});

test('comma-separated pin phrases, GUID targetKey formats and PUT field preservation work together', async t => {
  const {request, gql} = await setup(t);
  const cms12Guid = '60000000-0000-4000-8000-000000000006';
  const cms12Doc = {
    ContentType: ['ArticlePage', 'Content'],
    ContentLink: {GuidValue: cms12Guid},
    Language: {Name: 'en'},
    Status: 'Published',
    Name: 'CMS 12 Pinned',
    Heading: 'CMS 12 Pinned',
    _rbac: ['r:Everyone:Read'],
  };
  assert.equal((await request('/_stream', {
    method: 'POST',
    body: JSON.stringify({index: {_id: 'cms12-pin-doc', language_routing: 'en'}}) + '\n' + JSON.stringify(cms12Doc) + '\n',
  })).status, 200);
  const collection = await request(collectionsPath, {method: 'POST', body: {title: 'Synonyms & Pins', key: 'sp', isActive: true}});
  assert.equal(collection.status, 200);
  const itemsPath = `${collectionsPath}/${collection.data.id}/items`;
  const created = await request(itemsPath, {method: 'POST', body: {
    phrases: 'sofa, couch', targetKey: cms12Guid.replaceAll('-', '').toUpperCase(),
    language: 'en', priority: 5, isActive: false,
  }});
  assert.equal(created.status, 200);
  assert.equal((await request(itemsPath, {method: 'POST', body: {
    phrases: 'couch, loveseat', targetKey: cms12Guid.toLowerCase(), language: 'en',
  }})).status, 409);
  assert.equal((await request(`${itemsPath}?phrase=couch`)).data.length, 1);
  // PUT omitting priority/isActive/language preserves existing fields.
  const partialPut = await request(`${itemsPath}/${created.data.id}`, {method: 'PUT', body: {
    phrases: 'sofa, couch', targetKey: cms12Guid.replaceAll('-', '').toUpperCase(),
  }});
  assert.equal(partialPut.status, 200);
  assert.equal(partialPut.data.isActive, false);
  assert.equal(partialPut.data.priority, 5);
  assert.equal(partialPut.data.language, 'en');
  assert.equal((await request(`${itemsPath}/${created.data.id}`, {method: 'PUT', body: {isActive: true}})).status, 200);
  const {items} = success(await gql(`{
    ArticlePage(locale: en, where: {Heading: {contains: "modular sofa"}}, pinned: {phrase: "couch", collections: [${JSON.stringify(collection.data.id)}]}) {
      items { Heading }
    }
  }`), 'ArticlePage');
  assert.equal(items[0].Heading, 'CMS 12 Pinned');
});
