import {randomUUID} from 'node:crypto';
import {parseJson, ownValue} from './http-utils.js';
import {comparable} from './normalize.js';

export const searchLocale = value => String(value ?? '').replaceAll('_', '-').toLowerCase() || 'neutral';
export const pinPhrases = value => String(value ?? '').split(',').map(phrase => phrase.trim().toLowerCase()).filter(Boolean);

function pruneGroup(group, keep) {
  if (!group) return undefined;
  const next = Object.fromEntries(Object.entries(group).filter(([file]) => keep(file)));
  return Object.keys(next).length ? next : undefined;
}

function handleSynonyms({method, url, text, store, send}) {
  const params = url.searchParams;
  const source = params.get('source_routing') || 'default';
  const locale = searchLocale(params.get('language_routing') ?? 'standard');
  const slot = (params.get('synonym_slot') ?? 'one').toLowerCase();
  const key = `${locale}:${slot}`;
  const metadata = store.state.metadata;
  // Store synonyms and List synonyms scope files by source, language and slot.
  const sourceFiles = metadata.sourceSynonyms ?? {};
  const files = source === 'default' ? metadata.synonyms : ownValue(sourceFiles, source);
  // Synonyms and Store synonyms document two independently configurable files per locale.
  if (!['one', 'two'].includes(slot)) return send(400, {message: 'Unknown synonym slot'});
  if (method === 'GET') return send(200, files?.[key] ?? '', 'text/plain; charset=utf-8');
  if (method === 'PUT' || method === 'DELETE') {
    const updateSource = (id, keep) => {
      const next = pruneGroup(id === 'default' ? metadata.synonyms : ownValue(sourceFiles, id), keep);
      if (id === 'default') { if (next) metadata.synonyms = next; else delete metadata.synonyms; return; }
      if (!Object.hasOwn(sourceFiles, id)) return;
      const updated = {...sourceFiles};
      if (next) updated[id] = next; else delete updated[id];
      if (Object.keys(updated).length) metadata.sourceSynonyms = updated; else delete metadata.sourceSynonyms;
    };
    if (method === 'PUT' && text.trim()) {
      const entries = text.split(/\r?\n/).filter(line => line.trim());
      // Synonyms documents the maximum entry count and UTF-8 entry size.
      if (entries.length > 50000) return send(400, {message: 'A synonym file can contain at most 50,000 entries'});
      if (entries.some(line => Buffer.byteLength(line) > 1000)) return send(400, {message: 'A synonym entry can contain at most 1,000 bytes'});
      const next = {...files, [key]: text};
      if (source === 'default') metadata.synonyms = next;
      else metadata.sourceSynonyms = {...sourceFiles, [source]: next};
    } else if (method === 'PUT') {
      updateSource(source, file => file !== key);
    } else {
      // Delete synonyms filters by source, language and slot when supplied.
      const hasLang = params.has('language_routing');
      const hasSlot = params.has('synonym_slot');
      const keep = file => {
        const sep = file.lastIndexOf(':');
        return (hasLang && file.slice(0, sep) !== locale) || (hasSlot && file.slice(sep + 1) !== slot);
      };
      if (params.has('source_routing')) updateSource(source, keep);
      else {
        updateSource('default', keep);
        const updated = Object.fromEntries(Object.entries(sourceFiles).map(([id, group]) => [id, pruneGroup(group, keep)]).filter(([, next]) => next));
        if (Object.keys(updated).length) metadata.sourceSynonyms = updated; else delete metadata.sourceSynonyms;
      }
    }
    store.changed({pull: Boolean(metadata.pull)});
    return send(204, null);
  }
  return false;
}

const collectionResult = ({items, ...collection}) => collection;
const hasText = value => typeof value === 'string' && Boolean(value.trim());

const sortFieldNames = new Map([['phrase', 'phrases'], ['created_at', 'createdAt'], ['updated_at', 'updatedAt'],
  ['target_key', 'targetKey'], ['collection_id', 'collectionId'], ['is_active', 'isActive']]);

function sortByField(values, field, descending) {
  const property = sortFieldNames.get(field) ?? field;
  if (!values.length || !Object.hasOwn(values[0], property)) return values;
  return values.toSorted((left, right) => {
    const a = left[property]; const b = right[property];
    return (a < b ? -1 : a > b ? 1 : 0) * (descending ? -1 : 1);
  });
}

function handleCollections({method, url, text, store, send}, collections, collection) {
  if (method === 'GET') {
    if (collection) return send(200, collectionResult(collection));
    // Pinned results documents page and field:ASC or field:DESC for collections.
    const [field, direction] = (url.searchParams.get('sort') ?? '').split(':');
    const ordered = sortByField(collections.map(collectionResult), field, direction?.toUpperCase() === 'DESC');
    const page = Number(url.searchParams.get('page'));
    if (!Number.isInteger(page) || page < 1) return send(200, ordered);
    // The public API leaves the size open. Use the Local Graph query default.
    const pageSize = 20;
    const start = (page - 1) * pageSize;
    return send(200, ordered.slice(start, start + pageSize));
  }
  if (method === 'DELETE' && collection) {
    // Pinned results requires clearing a collection's items before deleting it.
    if (collection.items.length) return send(409, {message: 'Clear the pinned items first'});
    collections.splice(collections.indexOf(collection), 1);
    store.changed({pull: Boolean(store.state.metadata.pull)});
    return send(204, null);
  }
  if (method !== (collection ? 'PUT' : 'POST')) return false;
  const body = parseJson(text);
  const {title, key, isActive = collection?.isActive ?? false} = {...collection, ...body};
  // Pinned results requires a title and a unique key without whitespace.
  if (!hasText(title) || !hasText(key) || /\s/.test(key) || typeof isActive !== 'boolean') return send(400, {message: 'Invalid pinned collection'});
  if (collections.some(other => other !== collection && other.key === key)) return send(409, {message: 'Collection key already exists'});
  const now = new Date(store.now()).toISOString();
  const value = collection ?? {id: randomUUID(), items: [], createdAt: now};
  Object.assign(value, {title, key, isActive, updatedAt: now});
  if (!collection) collections.push(value);
  store.changed({pull: Boolean(store.state.metadata.pull)});
  return send(200, collectionResult(value));
}

function handleItems({method, url, text, store, send}, collection, item) {
  if (method === 'GET') {
    if (item) return send(200, item);
    const phrase = url.searchParams.get('phrase');
    const rawOffset = Number(url.searchParams.get('offset'));
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
    const rawLimit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : collection.items.length;
    const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.trunc(rawLimit) : collection.items.length;
    const matches = collection.items.filter(value => phrase == null || pinPhrases(value.phrases).includes(phrase.trim().toLowerCase()));
    // Get list of pinned items by collection id documents a minus prefix and newest-first default.
    const sort = url.searchParams.get('sort') || '-created_at';
    const field = sort.replace(/^-/, '');
    const ordered = sortByField(matches, field, sort.startsWith('-'));
    return send(200, ordered.slice(offset, offset + limit));
  }
  if (method === 'DELETE') {
    if (item) collection.items.splice(collection.items.indexOf(item), 1);
    else collection.items = [];
    store.changed({pull: Boolean(store.state.metadata.pull)});
    return send(204, null);
  }
  if (method !== (item ? 'PUT' : 'POST')) return false;
  const body = parseJson(text);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, {message: 'Invalid pinned item'});
  const {phrases, targetKey, language = null, priority = 1000, isActive = true} = item ? {...item, ...body} : body;
  const requestedPhrases = pinPhrases(phrases);
  // Create a new pinned item documents the payload fields and their defaults.
  if (!requestedPhrases.length || !hasText(targetKey) || (language !== null && typeof language !== 'string') ||
      !Number.isFinite(priority) || typeof isActive !== 'boolean') return send(400, {message: 'Invalid pinned item'});
  // Pinned results requires a unique phrase, content key and language in each collection.
  const normalizedTarget = comparable(targetKey);
  const normalizedLanguage = language == null ? null : searchLocale(language);
  if (collection.items.some(other => other !== item && comparable(other.targetKey) === normalizedTarget &&
      (other.language == null ? null : searchLocale(other.language)) === normalizedLanguage &&
      pinPhrases(other.phrases).some(p => requestedPhrases.includes(p)))) {
    return send(409, {message: 'Pinned item already exists'});
  }
  const now = new Date(store.now()).toISOString();
  const value = item ?? {id: randomUUID(), collectionId: collection.id, createdAt: now};
  Object.assign(value, {phrases, targetKey, language, priority, isActive, updatedAt: now});
  if (!item) collection.items.push(value);
  store.changed({pull: Boolean(store.state.metadata.pull)});
  return send(200, value);
}

export function handleSearchResources(request) {
  const {path, store, send} = request;
  if (path === '/resources/synonyms') return handleSynonyms(request);
  const match = /^\/api\/pinned\/collections(?:\/([^/]+)(?:\/(items)(?:\/([^/]+))?)?)?$/.exec(path);
  if (!match) return false;
  const [, collectionId, itemsPath, itemId] = match;
  const collections = store.state.metadata.pinnedCollections ??= [];
  const collection = collections.find(value => value.id === collectionId);
  if (collectionId && !collection) return send(404, {message: 'Pinned collection not found'});
  if (!itemsPath) return handleCollections(request, collections, collection);
  const item = collection.items.find(value => value.id === itemId);
  if (itemId && !item) return send(404, {message: 'Pinned item not found'});
  return handleItems(request, collection, item);
}
