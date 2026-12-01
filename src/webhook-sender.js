import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {documentStatus, valuesAt} from './normalize.js';

// Webhook delivery requirement in docs/protocol.md: give local listeners two chances to recover within the 10-second window.
const retryDelays = [250, 500];
const attemptTimeout = 1000;

function matchesTopic(topics, {subject, action}) {
  // Optimizely's Manage webhooks page defines subject and action wildcards; Add webhook also shows singular topic.
  if (topics == null) return true;
  const list = typeof topics === 'string' ? [topics] : topics;
  return Array.isArray(list) && (!list.length || list.some(topic =>
    typeof topic === 'string' && [subject, '*'].some(s => [action, '*'].some(a => topic === `${s}.${a}`))));
}

function matchesFilters(filters, documents) {
  // Manage webhooks combines fields in a group with AND, and groups with OR. Add webhook accepts an empty filter.
  if (filters == null || (typeof filters === 'object' && !Object.keys(filters).length)) return true;
  return Array.isArray(filters) && documents.some(doc => filters.some(group =>
    group && typeof group === 'object' && !Array.isArray(group) && Object.entries(group).every(([field, condition]) => {
      if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false;
      const operators = Object.entries(condition);
      const values = field === 'status' ? [documentStatus(doc)] : valuesAt(doc, field === 'id' ? '_id' : field);
      // Add webhook demonstrates in. Manage webhooks demonstrates eq.
      return operators.length > 0 && operators.every(([operator, expected]) => {
        if (operator === 'eq') return values.some(value => value === expected);
        return operator === 'in' && Array.isArray(expected) && values.some(value => expected.includes(value));
      });
    })));
}

async function deliver(store, webhook, url, body) {
  const {disposalSignal} = store;
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    // Webhook deletion must stop future requests, including retries already scheduled.
    if (disposalSignal.aborted || !store.state.webhooks.includes(webhook)) return;
    const signal = AbortSignal.timeout(attemptTimeout);
    let failure;
    try {
      const headers = new Headers(webhook.request?.headers);
      headers.set('Content-Type', 'application/json');
      // The registered URL is the POST destination (Manage webhooks).
      const response = await fetch(url, {method: 'POST', headers, body, signal, redirect: 'manual'});
      if (response.body) void response.body.cancel().catch(() => {});
      if (response.ok) return;
      failure = `HTTP ${response.status}`;
    } catch {
      failure = signal.aborted ? 'timed out' : 'request failed';
    }
    const logger = store.logger;
    (logger.warn ?? logger.error).call(logger, `[${store.tenant}] Webhook ${webhook.id} attempt ${attempt + 1}/${retryDelays.length + 1}: ${failure}`);
    if (attempt < retryDelays.length) {
      // Tenant removal disposes the store and cancels retry backoff.
      try { await delay(retryDelays[attempt], undefined, {ref: false, signal: disposalSignal}); }
      catch (error) { if (disposalSignal.aborted) return; throw error; }
    }
  }
}

export function queueWebhooks(store, type, data, documents) {
  if (!documents.length) return;
  const registrations = [...store.state.webhooks];
  const body = JSON.stringify({id: randomUUID(), timestamp: new Date(store.now()).toISOString(), tenantId: store.tenant, type, data});
  // Cache invalidation is asynchronous so a slow listener cannot hold the indexing response open.
  setImmediate(() => {
    for (const webhook of registrations) {
      const url = webhook?.request?.url ?? webhook?.url;
      if (typeof url === 'string' && url && !webhook.disabled &&
          matchesTopic(webhook.topics ?? webhook.topic, type) && matchesFilters(webhook.filters, documents)) {
        void deliver(store, webhook, url, body);
      }
    }
  });
}

export function documentsForUpdate(after, before) {
  if (!after) return [before];
  // A Published subscription also invalidates cached content when a write unpublishes it.
  if (documentStatus(before) === 'Published' && !before._deleted &&
      (documentStatus(after) !== 'Published' || after._deleted)) return [after, before];
  return [after];
}

export function queueBulkChanges(store, changes, {pull = false} = {}) {
  if (!changes.length || !store.state.webhooks.length) return;
  // Manage webhooks uses bulk.completed for multi-document changes. Give the callback a retrievable journal.
  const items = changes.map(([before, after]) => ({index: {
    Status: before ? 200 : 201,
    _index: 'default',
    _id: (after ?? before)._id,
    Result: after ? (before ? 'updated' : 'created') : 'deleted',
  }}));
  const journalId = store.addStreamJournal(items, performance.now(), {pull});
  const documents = changes.flatMap(([before, after]) => documentsForUpdate(after, before));
  queueWebhooks(store, {subject: 'bulk', action: 'completed'}, {journalId}, documents);
}

export function prepareSlotChanges(targetStore, previous, {pull = false} = {}) {
  const current = targetStore.state.docs;
  if (previous === current || !targetStore.state.webhooks.length) return null;
  const changes = [];
  for (const id of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const prevRec = Object.hasOwn(previous, id) ? previous[id] : undefined;
    const currRec = Object.hasOwn(current, id) ? current[id] : undefined;
    if (prevRec === currRec) continue;
    const unchanged = prevRec && currRec && prevRec.rawJson === currRec.rawJson &&
      prevRec.normalized._modified === currRec.normalized._modified &&
      prevRec.normalized._metadata?.locale === currRec.normalized._metadata?.locale &&
      prevRec.normalized._deleted === currRec.normalized._deleted;
    if (!unchanged) changes.push([prevRec?.normalized, currRec?.normalized]);
  }
  if (!changes.length) return null;
  const items = changes.map(([before, after]) => ({index: {
    Status: before ? 200 : 201,
    _index: 'default',
    _id: (after ?? before)._id,
    Result: after ? (before ? 'updated' : 'created') : 'deleted',
  }}));
  const journalId = targetStore.addStreamJournal(items, performance.now(), {pull});
  const documents = changes.flatMap(([before, after]) => documentsForUpdate(after, before));
  return liveStore => queueWebhooks(liveStore, {subject: 'bulk', action: 'completed'}, {journalId}, documents);
}

export function queueSlotChanges(store, previous, {pull = false} = {}) {
  const emit = prepareSlotChanges(store, previous, {pull});
  if (emit) emit(store);
}
