import {randomUUID} from 'node:crypto';
import {parseJson, ownValue} from './http-utils.js';
import {extractText} from './extract.js';
import {documentsForUpdate, queueBulkChanges, queueWebhooks} from './webhook-sender.js';
import {handleSearchResources} from './search-resources.js';

const journalStatus = journal => journal?.errors ? 'CompletedWithErrors' : 'Completed';
function wireJob({ts, ogJobId, ...job}, store) {
  if (Array.isArray(job.details)) {
    job.details = job.details.map(detail => {
      const id = typeof detail?.id === 'string' ? detail.id : typeof detail?.Id === 'string' ? detail.Id : undefined;
      if (!id) return detail;
      const status = journalStatus(store.journal(id));
      return Object.hasOwn(detail, 'Status') ? {...detail, Status: status, status} : {...detail, status};
    });
    if (Array.isArray(job.Details)) job.Details = job.details;
  }
  return job;
}
const wireJournal = ({ts, ...journal}) => ({...journal, status: journalStatus(journal)});

function clearSlotDocuments(store, target) {
  const previous = target.docs;
  target.docs = {};
  target.tombstones = {};
  target.owners = {};
  if (target === store.state) {
    delete store.state.slots.old;
    delete store.state.metadata.oldSlotSince;
    if (store.state.webhooks.length) {
      queueBulkChanges(store, Object.values(previous).map(({normalized}) => [normalized]));
    }
  }
}

function deleteMatchingDocuments(store, slot, matches) {
  const changes = [];
  const onChange = slot === 'live' && store.state.webhooks.length ? (_, before) => changes.push([before]) : undefined;
  for (const [id, record] of Object.entries(store.slot(slot).docs)) {
    if (matches(record.normalized)) store.delete(id, {slot, onChange});
  }
  queueBulkChanges(store, changes);
}

function keyedTypes(types) {
  if (!Array.isArray(types)) return types;
  return Object.fromEntries(types.map(({name, properties, ...type}) => [name, {
    ...type,
    properties: Array.isArray(properties) ? Object.fromEntries(properties.map(({name, ...property}) => [name, property])) : properties,
  }]));
}

/** CMS push API, operating only on the already-routed tenant. */
export async function handleProtocol({path, method, url, text, bytes, headers, store, rebuild, slot, source, send, diagnostic}) {
  if (handleSearchResources({path, method, url, text, store, send})) return true;
  if (method === 'POST' && path === '/extract') {
    const {text: extracted} = await extractText(bytes);
    return send(200, {type: 'text/plain', language: '', text: extracted});
  }
  if (method === 'POST' && path === '/clientlog') return send(204, null);
  if (path === '/api/webhooks') {
    if (method === 'GET') return send(200, store.state.webhooks);
    if (method === 'POST') {
      const body = parseJson(text);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, {message: 'Webhook must be an object'});
      const webhook = {...body, id: randomUUID()}; store.state.webhooks.push(webhook); store.changed({pull: Boolean(store.state.metadata.pull)}); return send(200, webhook);
    }
  }
  if (method === 'DELETE' && path.startsWith('/api/webhooks/')) {
    const id = decodeURIComponent(path.slice('/api/webhooks/'.length));
    store.state.webhooks = store.state.webhooks.filter(w => w.id !== id); store.changed({pull: Boolean(store.state.metadata.pull)}); return send(200, {});
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && store.state.metadata.pull) {
    return send(409, {message: `This is a pulled tenant. Keep CMS synchronization on ${store.state.metadata.pull.normalTenant}; use that tenant's local keys.`});
  }
  const cms12Types = path === '/contenttype' && method === 'POST';
  if (path === '/api/content/v3/types' || cms12Types) {
    if (method === 'GET') {
      const model = ownValue(store.view(slot).types, source);
      return send(model ? 200 : 404, model ?? {message: 'Types not found'});
    }
    if (['PUT', 'POST'].includes(method)) {
      const model = parseJson(text);
      if (!model || typeof model !== 'object' || Array.isArray(model)) return send(400, {message: 'Types model must be an object'});
      if (cms12Types) {
        model.contentTypes = keyedTypes(model.contentTypes);
        model.propertyTypes = keyedTypes(model.propertyTypes);
      }
      store.cmsSynced = true;
      store.setTypes(model, {slot, source, merge: !cms12Types && method === 'POST'}); rebuild(); return send(200, {});
    }
  }
  if (path === '/api/content/v3/sources') {
    if (method === 'GET') {
      const sources = Object.keys(store.view(slot).types).map(id => ({id, label: id, description: ''}));
      if (!url.searchParams.has('id')) return send(200, sources);
      const found = sources.find(s => s.id === source); return send(found ? 200 : 404, found ?? {message: 'Source not found'});
    }
    if (method === 'DELETE') {
      store.cmsSynced = true;
      const changes = [];
      const onChange = slot === 'live' && store.state.webhooks.length ? (_, before) => changes.push([before]) : undefined;
      store.resetSource(source, {slot, reset: url.searchParams.get('mode') === 'reset', onChange});
      rebuild();
      queueBulkChanges(store, changes);
      return send(200, {});
    }
  }
  if (method === 'DELETE' && path === '/api/content/v2/data') {
    store.cmsSynced = true;
    clearSlotDocuments(store, store.slot(slot, true));
    store.changed();
    return send(200, {});
  }
  if (method === 'POST' && path === '/_stream') {
    store.cmsSynced = true;
    const documents = [];
    const journalId = store.stream(text, slot, store.state.webhooks.length ?
      (after, before, actionSlot) => { if (actionSlot === 'live') for (const doc of documentsForUpdate(after, before)) documents.push(doc); } : undefined);
    const journal = store.state.journals[journalId]; diagnostic.ops = journal.itemCount ?? journal.items.length; diagnostic.journal = journalId;
    queueWebhooks(store, {subject: 'bulk', action: 'completed'}, {journalId}, documents);
    return send(200, {journalId});
  }
  if (method === 'POST' && path.startsWith('/_doc/')) {
    const id = decodeURIComponent(path.slice(6));
    const targetSlot = url.searchParams.get('version') === 'new' ? 'new' : slot;
    const onChange = targetSlot === 'live' && store.state.webhooks.length ? (after, before) => {
      queueWebhooks(store, {subject: 'doc', action: 'updated'}, {docId: id}, documentsForUpdate(after, before));
    } : undefined;
    const result = store.upsert(id, parseJson(text), {slot: targetSlot, locale: url.searchParams.get('language_routing') ?? undefined, snapshotTime: headers.snapshottime, onChange});
    store.cmsSynced = true;
    return send(200, {result: result.Result});
  }
  if (method === 'POST' && path === '/journal/indexing') { store.addJob(parseJson(text), headers['og-job-id']); store.cmsSynced = true; return send(200, {}); }
  if (method === 'GET' && path.startsWith('/journal/indexing/')) {
    const status = path.endsWith('/status');
    const id = decodeURIComponent(path.slice('/journal/indexing/'.length).replace(/\/status$/, ''));
    const job = ownValue(store.state.jobs, id);
    const result = status ? store.jobStatus(id) : job && wireJob(job, store);
    return send(result ? 200 : 404, result ?? {message: 'Job not found'});
  }
  if (method === 'GET' && path.startsWith('/journal/stream/')) {
    const id = decodeURIComponent(path.slice('/journal/stream/'.length));
    const journal = store.journal(id);
    const result = journal && wireJournal(journal); return send(result ? 200 : 404, result ?? {message: 'Journal not found'});
  }
  if (method === 'DELETE' && path === '/account') {
    store.cmsSynced = true;
    const locale = (url.searchParams.get('language_routing') ?? '').toLowerCase();
    deleteMatchingDocuments(store, slot, doc => (doc._metadata?.locale ?? '').toLowerCase() === locale);
    return send(200, {});
  }
  return false;
}
