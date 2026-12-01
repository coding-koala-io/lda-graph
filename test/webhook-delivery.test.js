import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {document, index, stream} from './fixtures.js';
import {gateway} from './helpers.js';

async function listener(t, respond = (_req, res) => res.writeHead(204).end()) {
  const received = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const delivery = {path: req.url, method: req.method, headers: req.headers, body: JSON.parse(body)};
    received.push(delivery);
    respond(req, res, received.length);
  });
  async function listen(port = 0) {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }
  async function close() {
    if (!server.listening) return;
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  const port = await listen();
  t.after(close);
  return {received, url: `http://127.0.0.1:${port}`, close, restart: () => listen(port)};
}

async function waitFor(predicate) {
  const signal = AbortSignal.timeout(9000);
  while (!predicate()) await delay(10, undefined, {signal});
}

async function register(gw, url, options = {}) {
  const {status, data} = await gw.request('/api/webhooks', {method: 'POST', body: {request: {url}, ...options}});
  assert.equal(status, 200);
  return data.id;
}

async function writeBatch(gw, body) {
  const result = await gw.request('/_stream', {method: 'POST', body});
  assert.equal(result.status, 200);
  return result.data.journalId;
}

function assertDelivery(delivery, type, data) {
  assert.equal(delivery.method, 'POST');
  assert.equal(delivery.headers['content-type'], 'application/json');
  const {id, timestamp} = delivery.body;
  assert.match(id, /^[0-9a-f-]{36}$/i);
  assert.equal(new Date(timestamp).toISOString(), timestamp);
  assert.deepEqual(delivery.body, {id, timestamp, tenantId: 'default', type, data});
}

test('publishing, unpublishing and deleting send one matching POST each', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  await register(gw, target.url + '/all', {filters: {}});
  await register(gw, target.url + '/filtered', {topics: ['bulk.*'], filters: [
    {status: {eq: 'Draft'}}, {status: {eq: 'Published'}, siteId: {eq: 'demo'}},
  ]});
  await register(gw, target.url + '/wrong-field', {filters: [{SiteId: {eq: 'demo'}}]});
  await register(gw, target.url + '/wrong-status', {filters: [{status: {eq: 'Draft'}, siteId: {eq: 'demo'}}]});
  await register(gw, target.url + '/wrong-topic', {topics: ['*.updated']});
  await register(gw, target.url + '/disabled', {disabled: true});

  const published = document({siteId: 'demo'});
  const chunks = [
    index('page', published) + index('second-page', published),
    stream({delete: {_id: 'page', _hardDeleted: false}}),
    stream({delete_by_paths: {_hardDeleted: true}}, {paths: [['_id', 'page']]}),
  ];
  const journalIds = [];
  for (const chunk of chunks) {
    journalIds.push(await writeBatch(gw, chunk));
    await waitFor(() => target.received.length >= journalIds.length * 2);
  }
  assert.equal(gw.server.tenants.get('default').store.state.docs.page, undefined);
  await writeBatch(gw, stream({delete: {_id: 'missing'}}));
  await writeBatch(gw, index('second-page', published, {_snapshotTime: '2020-01-01T00:00:00Z'}));
  await delay(100);
  assert.equal(target.received.length, 6);
  for (const journalId of journalIds) {
    const deliveries = target.received.filter(({body}) => body.data.journalId === journalId);
    assert.deepEqual(deliveries.map(({path}) => path).sort(), ['/all', '/filtered']);
    assert.deepEqual(deliveries[0].body, deliveries[1].body);
    for (const delivery of deliveries) assertDelivery(delivery, {subject: 'bulk', action: 'completed'}, {journalId});
  }
  assert.equal(new Set(target.received.map(({body}) => body.id)).size, 3);
  await writeBatch(gw, stream({delete: {_id: 'second-page', _hardDeleted: false}}));
  await waitFor(() => target.received.length >= 8);
  await writeBatch(gw, stream({delete: {_id: 'second-page', _hardDeleted: false}}));
  await delay(100);
  assert.equal(target.received.length, 8);
});

test('webhook in filters match exact list entries and unsupported operators fail to match', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  const topics = ['doc.*'];
  const registrations = {
    '/published': {in: ['Published', 'Created']},
    '/wrong-status': {in: ['Draft', 'published']},
    '/empty': {in: []},
    '/malformed': {in: 'Published'},
    '/unsupported': {eq: 'Published', notEq: 'Draft'},
  };
  for (const [url, condition] of Object.entries(registrations)) {
    await register(gw, target.url + url, {topics, filters: [{status: condition}]});
  }
  assert.equal((await gw.request('/_doc/page', {method: 'POST', body: document()})).status, 200);
  await waitFor(() => target.received.some(delivery => delivery.path === '/published'));
  await delay(100);
  assert.deepEqual(target.received.map(delivery => delivery.path), ['/published']);
  assertDelivery(target.received[0], {subject: 'doc', action: 'updated'}, {docId: 'page'});
});

for (const [name, path, removesOther] of [
  ['locale delete', '/account?language_routing=en&softDelete=true', false],
  ['named source reset', '/api/content/v3/sources?id=demo&mode=reset', false],
  ['default source reset', '/api/content/v3/sources?id=default&mode=reset', true],
  ['default source reset with external source', '/api/content/v3/sources?id=default&mode=reset', false],
  ['data purge', '/api/content/v2/data?id=default', true],
  ['dashboard content clear', '/tenants/default/clear', true],
]) {
  test(`${name} sends one bulk callback for the removed documents`, {timeout: 10000}, async t => {
    const target = await listener(t);
    const gw = await gateway(t);
    const store = gw.server.tenants.get('default').store;
    if (name === 'default source reset') {
      await gw.request('/api/content/v3/types?id=default', {method: 'PUT', body: {contentTypes: {ArticlePage: {properties: {}}}}});
    } else if (name === 'default source reset with external source') {
      await gw.request('/api/content/v3/types?id=default', {method: 'PUT', body: {contentTypes: {ArticlePage: {properties: {}}}}});
      await gw.request('/api/content/v3/types?id=demo', {method: 'PUT', body: {contentTypes: {StandardPage: {properties: {}}}}});
    } else {
      await gw.request('/api/content/v3/types?id=demo', {method: 'PUT', body: {contentTypes: {ArticlePage: {properties: {}}}}});
    }
    await writeBatch(gw, index('page', document()) + index('other', document({
      __typename: 'StandardPage', metadata: {locale: 'sv', types: ['StandardPage']},
    }), {language_routing: 'sv'}));
    const topics = ['bulk.completed'];
    await register(gw, target.url + '/removed', {topics, filters: [{id: {eq: 'page'}, status: {in: ['Published']}}]});
    await register(gw, target.url + '/unrelated', {topics, filters: [{id: {eq: 'absent'}}]});
    const options = name === 'dashboard content clear' ? {method: 'POST', body: {what: ['content']}} : {method: 'DELETE'};
    assert.equal((await gw.request(path, options)).status, 200);
    assert.deepEqual(Object.keys(store.state.docs), removesOther ? [] : ['other']);
    assert.equal((await gw.request(path, options)).status, 200);
    await waitFor(() => target.received.length >= 1);
    await delay(100);
    assert.deepEqual(target.received.map(delivery => delivery.path), ['/removed']);
    const {journalId} = target.received[0].body.data;
    assertDelivery(target.received[0], {subject: 'bulk', action: 'completed'}, {journalId});
    const journal = await gw.request('/journal/stream/' + journalId);
    assert.equal(journal.status, 200);
    assert.deepEqual(journal.data.items.map(({index}) => [index._id, index.Result]),
      removesOther ? [['page', 'deleted'], ['other', 'deleted']] : [['page', 'deleted']]);
  });
}

test('slot promotion and revert notify listeners when published content changes', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  await writeBatch(gw, index('live-page'));
  await gw.gql('mutation { deployNewAccountVersion }');
  await writeBatch(gw, index('pending-page', document(), {version: 'new'}));
  await register(gw, target.url, {topics: ['bulk.completed'], filters: [{status: {eq: 'Published'}}]});

  for (const [mutation, removed, added] of [
    ['useNewAccountVersion', 'live-page', 'pending-page'],
    ['useOldAccountVersion', 'pending-page', 'live-page'],
  ]) {
    assert.equal((await gw.gql(`mutation { ${mutation} }`)).data[mutation], 'Done');
    await waitFor(() => target.received.length > 0);
    const delivery = target.received.shift();
    const {journalId} = delivery.body.data;
    assertDelivery(delivery, {subject: 'bulk', action: 'completed'}, {journalId});
    const {data} = await gw.request('/journal/stream/' + journalId);
    assert.deepEqual(data.items.map(({index}) => [index._id, index.Result]), [[removed, 'deleted'], [added, 'created']]);
  }
});

test('a full administration reset removes webhook registrations with content', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  await writeBatch(gw, index('page'));
  await register(gw, target.url);
  assert.equal((await gw.request('/__debug/reset', {method: 'POST', body: {}})).status, 200);
  assert.deepEqual((await gw.request('/api/webhooks')).data, []);
  assert.deepEqual(Object.keys(gw.server.tenants.get('default').store.state.docs), []);
  await delay(100);
  assert.equal(target.received.length, 0);
});

test('overwriting a published document with a draft also matches its old Published status', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  await writeBatch(gw, index('page'));
  await register(gw, target.url, {filters: [{status: {eq: 'Published'}}]});
  const draft = document({metadata: {status: 'Draft'}});
  assert.equal((await gw.request('/_doc/page', {method: 'POST', body: draft})).status, 200);
  await waitFor(() => target.received.length > 0);
  assertDelivery(target.received[0], {subject: 'doc', action: 'updated'}, {docId: 'page'});
});

test('Published filters match CMS 12 top-level status on publish and unpublish', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  await register(gw, target.url + '/all');
  await register(gw, target.url + '/published', {filters: [{status: {eq: 'Published'}}]});

  for (const Status of ['Published', 'Draft']) {
    const body = document({metadata: {status: undefined}, Status});
    assert.equal((await gw.request('/_doc/page', {method: 'POST', body})).status, 200);
    await waitFor(() => target.received.length >= 2);
    const deliveries = target.received.splice(0);
    assert.deepEqual(deliveries.map(({path}) => path).sort(), ['/all', '/published']);
    for (const delivery of deliveries) assertDelivery(delivery, {subject: 'doc', action: 'updated'}, {docId: 'page'});
  }
});

test('delivery is off with no registration and starts with a matching individual document update', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  const write = async id => {
    const result = await gw.request('/_doc/' + id, {method: 'POST', body: document()});
    assert.equal(result.status, 200);
  };
  assert.deepEqual((await gw.request('/api/webhooks')).data, []);
  await write('page');
  await delay(100);
  assert.equal(target.received.length, 0);
  const id = await register(gw, target.url, {topic: ['doc.updated'], filters: [{id: {eq: 'page'}}],
    request: {url: target.url, headers: {'x-demo': 'local-test'}},
  });
  assert.equal((await gw.request('/api/webhooks')).data[0].id, id);
  const managementLogs = gw.server.tenants.get('default').log.recent.filter(entry => entry.url === '/api/webhooks');
  assert.equal(managementLogs.length, 3);
  assert.ok(managementLogs.every(entry => entry.reqBody === null && entry.resBody === null));
  await write('other-page');
  await write('page');
  await waitFor(() => target.received.length > 0);
  assertDelivery(target.received[0], {subject: 'doc', action: 'updated'}, {docId: 'page'});
  assert.equal(target.received[0].headers['x-demo'], 'local-test');
  assert.equal((await gw.request(`/api/webhooks/${id}`, {method: 'DELETE'})).status, 200);
  await write('page');
  await delay(100);
  assert.equal(target.received.length, 1);
});

test('slow and failing listeners leave publishing and healthy delivery independent, then retry', {timeout: 10000}, async t => {
  const warnings = [];
  const slow = await listener(t, (_req, res, attempt) => { if (attempt > 1) res.writeHead(204).end(); });
  const failing = await listener(t, (_req, res) => res.writeHead(503).end());
  const healthy = await listener(t);
  const gw = await gateway(t, {logger: {log() {}, error() {}, warn: message => warnings.push(message)}});
  await gw.seed();
  const slowId = await register(gw, slow.url);
  const failingId = await register(gw, failing.url);
  await register(gw, healthy.url);
  await writeBatch(gw, index('updated'));
  const query = await gw.gql('{ _Content { total } }');
  assert.equal(query.data._Content.total, 2);
  await waitFor(() => healthy.received.length === 1);
  assert.ok(!warnings.some(message => message.includes(slowId)));
  await waitFor(() => slow.received.length === 2 && warnings.some(message => message.includes(`${failingId} attempt 3/3`)));
  assert.ok(warnings.some(message => message.includes(`${slowId} attempt 1/3: timed out`)));
  assert.deepEqual(warnings.filter(message => message.includes(failingId)), [1, 2, 3].map(attempt =>
    `[default] Webhook ${failingId} attempt ${attempt}/3: HTTP 503`));
  await delay(600);
  assert.equal(healthy.received.length, 1);
  assert.equal(slow.received.length, 2);
  assert.equal(failing.received.length, 3);
  for (const {body} of [...slow.received, ...failing.received]) assert.deepEqual(body, healthy.received[0].body);
});

test('a down listener is retried after it comes back', {timeout: 10000}, async t => {
  const warnings = [];
  const target = await listener(t);
  const gw = await gateway(t, {logger: {log() {}, error() {}, warn: message => warnings.push(message)}});
  const id = await register(gw, target.url);
  await target.close();
  const journalId = await writeBatch(gw, index());
  await waitFor(() => warnings.some(message => message.includes(`${id} attempt 1/3: request failed`)));
  await target.restart();
  await waitFor(() => target.received.length > 0);
  assertDelivery(target.received[0], {subject: 'bulk', action: 'completed'}, {journalId});
});

test('deleting a registration after a failed delivery cancels its retry', {timeout: 10000}, async t => {
  // The registration is deleted before the first attempt answers, so the retry check never races a timer.
  let gw, id;
  const deleted = Promise.withResolvers();
  const target = await listener(t, async (_req, res) => {
    deleted.resolve((await gw.request(`/api/webhooks/${id}`, {method: 'DELETE'})).status);
    res.writeHead(503).end();
  });
  const warnings = [];
  gw = await gateway(t, {logger: {log() {}, error() {}, warn: message => warnings.push(message)}});
  id = await register(gw, target.url);
  await writeBatch(gw, index());
  assert.equal(await deleted.promise, 200);
  await waitFor(() => warnings.some(message => message.includes(`${id} attempt 1/3: HTTP 503`)));
  await delay(900);
  assert.equal(target.received.length, 1);
  assert.equal(warnings.filter(message => message.includes(id)).length, 1);
});

test('removing a tenant after a failed delivery cancels its pending retries', {timeout: 10000}, async t => {
  // The tenant is removed before the first attempt answers, so the retry check never races a timer.
  let gw;
  const removed = Promise.withResolvers();
  const target = await listener(t, async (_req, res) => {
    await gw.server.tenants.apply([]);
    removed.resolve();
    res.writeHead(503).end();
  });
  const warnings = [];
  const failed = Promise.withResolvers();
  gw = await gateway(t, {logger: {log() {}, error() {}, warn(message) {
    warnings.push(message);
    if (message.includes('attempt 1/3: HTTP 503')) failed.resolve();
  }}});
  const id = await register(gw, target.url);
  await writeBatch(gw, index());
  await removed.promise;
  await failed.promise;
  assert.deepEqual(gw.server.tenants.health(), {});
  await delay(900);
  assert.equal(target.received.length, 1);
  assert.deepEqual(warnings.filter(message => message.includes(id)), [`[default] Webhook ${id} attempt 1/3: HTTP 503`]);
});

test('pending-slot writes and clears do not fire webhooks until promoted', {timeout: 10000}, async t => {
  const target = await listener(t);
  const gw = await gateway(t);
  await register(gw, target.url);
  assert.deepEqual((await gw.gql('mutation { deployNewAccountVersion }')).data, {deployNewAccountVersion: 'Done'});
  assert.equal((await gw.request('/_stream', {
    method: 'POST', headers: {'cg-deploy-new': 'true'}, body: index('pending-1'),
  })).status, 200);
  assert.equal((await gw.request('/_stream', {
    method: 'POST', body: JSON.stringify({index: {_id: 'pending-2', version: 'new'}}) + '\n' + JSON.stringify(document()) + '\n',
  })).status, 200);
  assert.equal((await gw.request('/_doc/pending-3?version=new', {method: 'POST', body: document()})).status, 200);
  assert.equal((await gw.request('/api/content/v2/data?id=default', {method: 'DELETE', headers: {'cg-deploy-new': 'true'}})).status, 200);
  assert.equal((await gw.request('/_doc/pending-3?version=new', {method: 'POST', body: document()})).status, 200);
  await delay(100);
  assert.equal(target.received.length, 0);
  assert.deepEqual((await gw.gql('mutation { useNewAccountVersion }')).data, {useNewAccountVersion: 'Done'});
  await waitFor(() => target.received.length > 0);
  assert.equal(typeof target.received[0].body.data.journalId, 'string');
  assertDelivery(target.received[0], {subject: 'bulk', action: 'completed'}, {journalId: target.received[0].body.data.journalId});
});
