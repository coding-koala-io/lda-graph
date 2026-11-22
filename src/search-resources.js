import {randomUUID} from 'node:crypto';
import {parseJson} from './http-utils.js';

export const searchLocale = value => String(value ?? '').replaceAll('_', '-').toLowerCase() || 'neutral';

function handleSynonyms({method, url, text, store, send}) {
  const params = url.searchParams;
  const source = params.get('source_routing') || 'default';
  const locale = searchLocale(params.get('language_routing') ?? 'standard');
  const slot = params.get('synonym_slot') ?? 'one';
  const key = `${locale}:${slot}`;
  const metadata = store.state.metadata;
  // Store synonyms and List synonyms scope files by source, language and slot.
  const sourceFiles = metadata.sourceSynonyms ?? {};
  const files = source === 'default' ? metadata.synonyms : Object.hasOwn(sourceFiles, source) ? sourceFiles[source] : undefined;
  // Synonyms and Store synonyms document two independently configurable files per locale.
  if (!['one', 'two'].includes(slot)) return send(400, {message: 'Unknown synonym slot'});
  if (method === 'GET') return send(200, files?.[key] ?? '', 'text/plain; charset=utf-8');
  if (method === 'PUT' || method === 'DELETE') {
    if (method === 'PUT' && text.trim()) {
      const entries = text.split(/\r?\n/).filter(line => line.trim());
      // Synonyms documents the maximum entry count and UTF-8 entry size.
      if (entries.length > 50000) return send(400, {message: 'A synonym file can contain at most 50,000 entries'});
      if (entries.some(line => Buffer.byteLength(line) > 1000)) return send(400, {message: 'A synonym entry can contain at most 1,000 bytes'});
      const next = {...files, [key]: text};
      if (source === 'default') metadata.synonyms = next;
      else metadata.sourceSynonyms = {...sourceFiles, [source]: next};
    } else if (method === 'PUT' || params.has('synonym_slot')) {
      if (files) delete files[key];
    } else {
      // Delete synonyms filters by source and language when supplied.
      const selected = params.has('source_routing') ? [files] : [metadata.synonyms, ...Object.values(sourceFiles)];
      for (const group of selected) for (const file of Object.keys(group ?? {})) {
        if (!params.has('language_routing') || file.slice(0, file.lastIndexOf(':')) === locale) delete group[file];
      }
    }
    store.changed();
    return send(204, null);
  }
  return false;
}

const collectionResult = ({items, ...collection}) => collection;
const hasText = value => typeof value === 'string' && Boolean(value.trim());

function sortByField(values, field, descending) {
  if (!values.length || !Object.hasOwn(values[0], field)) return values;
  return values.toSorted((left, right) => {
    const a = left[field]; const b = right[field];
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
    store.changed();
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
  store.changed();
  return send(200, collectionResult(value));
}

function handleItems({method, url, text, store, send}, collection, item) {
  if (method === 'GET') {
    if (item) return send(200, item);
    const phrase = url.searchParams.get('phrase');
    const offset = Number(url.searchParams.get('offset')) || 0;
    const limit = Number(url.searchParams.get('limit') ?? collection.items.length);
    const matches = collection.items.filter(value => phrase == null || value.phrases.toLowerCase() === phrase.toLowerCase());
    // Get list of pinned items by collection id documents a minus prefix and newest-first default.
    const sort = url.searchParams.get('sort') || '-created_at';
    const field = sort.replace(/^-/, '');
    const names = new Map([['phrase', 'phrases'], ['created_at', 'createdAt'], ['updated_at', 'updatedAt'],
      ['target_key', 'targetKey'], ['collection_id', 'collectionId'], ['is_active', 'isActive']]);
    const ordered = sortByField(matches, names.get(field) ?? field, sort.startsWith('-'));
    return send(200, ordered.slice(offset, offset + limit));
  }
  if (method === 'DELETE') {
    if (item) collection.items.splice(collection.items.indexOf(item), 1);
    else collection.items = [];
    store.changed();
    return send(204, null);
  }
  if (method !== (item ? 'PUT' : 'POST')) return false;
  const {phrases, targetKey, language = null, priority = 1000, isActive = true} = parseJson(text) ?? {};
  // Create a new pinned item documents the payload fields and their defaults.
  if (!hasText(phrases) || !hasText(targetKey) || (language !== null && typeof language !== 'string') ||
      !Number.isFinite(priority) || typeof isActive !== 'boolean') return send(400, {message: 'Invalid pinned item'});
  // Pinned results requires a unique phrase, content key and language in each collection.
  if (collection.items.some(other => other !== item && other.phrases.toLowerCase() === phrases.toLowerCase() &&
      other.targetKey === targetKey && other.language === language)) return send(409, {message: 'Pinned item already exists'});
  const now = new Date(store.now()).toISOString();
  const value = item ?? {id: randomUUID(), collectionId: collection.id, createdAt: now};
  Object.assign(value, {phrases, targetKey, language, priority, isActive, updatedAt: now});
  if (!item) collection.items.push(value);
  store.changed();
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
