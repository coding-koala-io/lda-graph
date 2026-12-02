import {isDeepStrictEqual} from 'node:util';
import {mergeSourceModels} from './content-sources.js';
import {effectiveModel} from './model.js';

const put = (map, key, value) => Object.defineProperty(map, key, {value, enumerable: true, configurable: true, writable: true});
const modelSetsCache = new WeakMap();

function compiledModels(models) {
  let cached = modelSetsCache.get(models);
  if (cached) return cached;
  const defaultConcrete = new Set();
  // Use only active/live models (not retired rollback slots) when deciding default precedence.
  for (const sources of models.slice(0, 2)) {
    for (const [name, definition] of Object.entries(sources?.default?.contentTypes ?? {})) {
      if (!definition.abstract) defaultConcrete.add(name);
    }
  }
  const external = [];
  for (const sources of models) for (const [source, model] of Object.entries(sources ?? {})) {
    if (source === 'default') continue;
    const concrete = new Set();
    for (const [name, definition] of Object.entries(model?.contentTypes ?? {})) {
      if (!defaultConcrete.has(name) && !definition.abstract) concrete.add(name);
    }
    if (concrete.size) external.push([source, concrete]);
  }
  cached = {defaultConcrete, external};
  modelSetsCache.set(models, cached);
  return cached;
}

/** Only registered concrete types establish ownership; active default wins shared names per protocol.md. */
export function inferOwner(doc, models) {
  if (!doc) return null;
  const names = [doc.__typename, ...(doc._metadata?.types ?? [])];
  const {defaultConcrete, external} = compiledModels(models);
  const owners = new Set();
  if (names.some(name => defaultConcrete.has(name))) owners.add('default');
  for (const [source, concrete] of external) {
    if (names.some(name => concrete.has(name))) owners.add(source);
  }
  return owners.size === 1 ? [...owners][0] : owners.size ? [...owners].sort() : null;
}

export const hasExternalSource = models => models.some(types => Object.keys(types ?? {}).some(source => source !== 'default'));

/** Preserve fallback provenance until a registered concrete type resolves it; re-evaluate arrays after source removal. */
export function recordedOwner(slot, id, models) {
  const saved = Object.hasOwn(slot.owners ?? {}, id) ? slot.owners[id] : null;
  if (typeof saved === 'string') return saved;
  const inferred = inferOwner(Object.hasOwn(slot.docs, id) ? slot.docs[id]?.normalized : null, models);
  if (inferred != null) return inferred;
  if (Array.isArray(saved)) {
    const active = saved.filter(source => models.some(types => Object.hasOwn(types ?? {}, source)));
    return active.length === 1 ? active[0] : active.length ? active : null;
  }
  return saved;
}

export function ownerOf(slot, id, models) {
  const owner = recordedOwner(slot, id, models);
  return owner?.fallback ?? owner;
}

export function partition(slot, cms, models, {strict = true} = {}) {
  const result = {types: {}, docs: {}, tombstones: {}, owners: {}};
  for (const [source, model] of Object.entries(slot.types)) if ((source === 'default') === cms) put(result.types, source, model);
  const ids = new Set([...Object.keys(slot.docs), ...Object.keys(slot.tombstones), ...Object.keys(slot.owners ?? {})]);
  for (const id of ids) {
    const owner = ownerOf(slot, id, models);
    if (strict && Array.isArray(owner)) throw new Error(`Ambiguous source ownership for document ${id}`);
    if ((owner === 'default') !== cms) continue;
    put(result.owners, id, recordedOwner(slot, id, models));
    if (Object.hasOwn(slot.docs, id)) put(result.docs, id, slot.docs[id]);
    if (Object.hasOwn(slot.tombstones, id)) put(result.tombstones, id, slot.tombstones[id]);
  }
  // Keep existing query indexes when a partition already occupies the entire map.
  for (const field of ['docs', 'tombstones']) if (Object.keys(result[field]).length === Object.keys(slot[field]).length) result[field] = slot[field];
  return result;
}

export function combineCms(cms, external, {previousTypes = {}, validate = false, allowAbsentDefault = false} = {}) {
  if (validate) {
    for (const id of Object.keys(cms.owners)) if (Object.hasOwn(external.owners, id) && external.owners[id] != null) throw new Error(`Conflicting source document ID ${id}`);
    const definitions = model => ({...model?.contentTypes, ...model?.propertyTypes});
    const next = definitions(cms.types.default); const previous = definitions(previousTypes.default);
    for (const [source, model] of Object.entries(external.types)) for (const [name, definition] of Object.entries(definitions(model))) {
      if (Object.hasOwn(next, name) && !isDeepStrictEqual(next[name], definition) && !isDeepStrictEqual(next[name], previous[name])) {
        throw new Error(`CMS schema replacement conflicts with ${source}:${name}`);
      }
    }
    if (Object.keys(external.types).length) {
      if (!Object.hasOwn(cms.types, 'default') && !allowAbsentDefault) throw new Error('CMS candidate lacks a default model required by external schemas');
      // External fields can depend on shared CMS-defined bases/property types.
      // Keeping only the external model is insufficient if those dependencies change.
      const before = definitions(effectiveModel(mergeSourceModels({...previousTypes, default: previousTypes.default ?? {}})));
      const after = definitions(effectiveModel(mergeSourceModels({...external.types, default: cms.types.default ?? {}})));
      const pending = Object.values(external.types).flatMap(model => Object.keys(definitions(model)));
      const seen = new Set();
      while (pending.length) {
        const name = pending.pop();
        if (seen.has(name)) continue;
        seen.add(name);
        const old = before[name]; const next = after[name];
        if (!old) continue;
        if (!next || !!old.abstract !== !!next.abstract || !isDeepStrictEqual(old.base, next.base) || !isDeepStrictEqual(old.contentType, next.contentType) ||
          Object.entries(old.properties ?? {}).some(([field, definition]) => !isDeepStrictEqual(definition, next.properties?.[field]))) {
          throw new Error(`CMS schema replacement changes external dependency ${name}`);
        }
        pending.push(...(old.contentType ?? []), ...(old.base ? [old.base] : []));
        for (const property of Object.values(old.properties ?? {})) pending.push(...(property.type?.match(/[_A-Za-z][_0-9A-Za-z]*/g) ?? []));
      }
    }
  }
  // Unowned live records stay retained unless the CMS candidate explicitly stages the same ID.
  const overridden = new Set(Object.keys(cms.owners).filter(id => Object.hasOwn(external.owners, id) && external.owners[id] == null));
  const filterExternal = (field, map) => field === 'types' || !overridden.size ? map : Object.fromEntries(Object.entries(map).filter(([id]) => !overridden.has(id)));
  const combine = field => {
    const ext = filterExternal(field, external[field]);
    return !Object.keys(ext).length ? cms[field] : {...cms[field], ...ext};
  };
  return Object.fromEntries(['types', 'docs', 'tombstones', 'owners'].map(field => [field, combine(field)]));
}
