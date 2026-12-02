import {buildClientSchema, getNamedType, isObjectType, isInterfaceType, isUnionType, isScalarType, isEnumType, isNonNullType, isListType, parse, validate} from 'graphql';
import {PullError} from './pull-policy.js';

/** Only query-visible fields can be copied with a single key; never pretend this is a raw CMS export. */
export function discoverCopy(introspection, languages) {
  let schema;
  try { schema = buildClientSchema(introspection); } catch { throw new PullError('Remote introspection did not describe a usable schema.'); }
  const roots = schema.getQueryType().getFields();
  const content = new Set(); const plans = []; const omissions = new Set();
  // Enumerate concrete content roots exactly once, avoiding duplicates from interface roots.
  for (const [name, field] of Object.entries(roots)) {
    const collection = getNamedType(field.type);
    if (!isObjectType(collection)) continue;
    const item = collection.getFields().items;
    if (!item) continue;
    const type = getNamedType(item.type);
    if (!isObjectType(type) || !type.getFields()._id || !(type.getFields()._metadata || type.getFields()._itemMetadata)) continue;
    if (type.name.startsWith('_') && type.name.endsWith('Generic')) continue;
    if (content.has(type.name)) continue;
    const args = new Map(field.args.map(arg => [arg.name, arg]));
    const totalField = collection.getFields().total;
    if (!args.has('cursor') || !collection.getFields().cursor || !totalField) throw new PullError('Remote content root has no complete cursor enumeration.');
    if (languages.length && !args.has('locale')) throw new PullError('Remote content root cannot select languages.');
    const totalAll = Boolean(totalField.args?.some(arg => arg.name === 'all' && getNamedType(arg.type).name === 'Boolean'));
    content.add(type.name);
    plans.push({name, type, args, totalAll});
  }
  if (!plans.length) throw new PullError('No supported concrete content roots were found. No local data changed.');
  const remoteLocales = new Set();
  for (const plan of plans) if (plan.args.has('locale')) {
    const enumType = getNamedType(plan.args.get('locale').type);
    if (isEnumType(enumType)) for (const value of enumType.getValues()) {
      if (value.name !== 'ALL' && value.name !== 'NEUTRAL') remoteLocales.add(value.name);
    }
  }
  const model = {contentTypes: {}, propertyTypes: {}, languages: languages.length ? languages : [...remoteLocales]};
  const modelName = type => isInterfaceType(type) ? (type.name.startsWith('_I') ? '_' + type.name.slice(2) : type.name.startsWith('I') ? type.name.slice(1) : type.name) : type.name;
  const contentInterfaces = new Set();
  function addInterfaces(type) {
    for (const base of type.getInterfaces?.() ?? []) if (base.name !== 'IData' && !contentInterfaces.has(base.name)) { contentInterfaces.add(base.name); addInterfaces(base); }
  }
  for (const plan of plans) addInterfaces(plan.type);
  const reachable = new Set(); const unionMembers = new Set();
  function reach(type) {
    if (reachable.has(type.name) || type.name.startsWith('__')) return;
    reachable.add(type.name);
    for (const field of Object.values(type.getFields?.() ?? {})) reach(getNamedType(field.type));
    for (const base of type.getInterfaces?.() ?? []) reach(base);
    if (isInterfaceType(type) || isUnionType(type)) for (const concrete of schema.getPossibleTypes(type)) {
      if (!/^_.*Generic$/.test(concrete.name)) {
        if (isUnionType(type)) unionMembers.add(concrete.name);
        reach(concrete);
      }
    }
  }
  for (const plan of plans) reach(plan.type);
  let addedInterface = true;
  while (addedInterface) {
    addedInterface = false;
    for (const type of Object.values(schema.getTypeMap())) {
      if (reachable.has(type.name) && isInterfaceType(type) && type.name !== 'IData' && !contentInterfaces.has(type.name) &&
          (type.getInterfaces?.() ?? []).some(base => contentInterfaces.has(base.name))) {
        contentInterfaces.add(type.name); addedInterface = true;
      }
    }
  }
  function typeString(type) {
    if (isNonNullType(type)) return typeString(type.ofType);
    if (isListType(type)) return `[${typeString(type.ofType)}]`;
    if (isEnumType(type)) { omissions.add(`Enum ${type.name} is represented as String locally.`); return 'String'; }
    if (isUnionType(type)) { omissions.add(`Union ${type.name} uses IData locally.`); return 'IData'; }
    return modelName(type);
  }
  for (const type of Object.values(schema.getTypeMap())) {
    if (!reachable.has(type.name) || !(isObjectType(type) || isInterfaceType(type))) continue;
    const isContent = content.has(type.name) || contentInterfaces.has(type.name) ||
      (type.getInterfaces?.() ?? []).some(base => contentInterfaces.has(base.name));
    const properties = Object.fromEntries(Object.entries(type.getFields()).filter(([name]) => !['_fulltext', '_score', '_track'].includes(name)).map(([name, field]) => [name, {type: typeString(field.type), ...(name === 'item' && getNamedType(field.type).getFields?.()._id ? {ref: {id: '_id'}} : {})}]));
    const definition = {abstract: isInterfaceType(type), properties};
    const bases = (type.getInterfaces?.() ?? []).map(modelName);
    if (isContent) definition.contentType = bases;
    else {
      const propBases = [...bases, ...(unionMembers.has(type.name) && !bases.includes('Data') ? ['Data'] : [])];
      if (propBases.length) definition.base = propBases.length === 1 ? propBases[0] : propBases;
    }
    Object.defineProperty(isContent ? model.contentTypes : model.propertyTypes, modelName(type), {value: definition, enumerable: true, configurable: true, writable: true});
  }
  function selection(type, path = [], parentFields = null, aliasPrefix = '') {
    if (isScalarType(type) || isEnumType(type)) return '';
    if (path.includes(type.name) || path.length >= 8) {
      omissions.add(`Recursive/deep fields on ${type.name} are limited to identity fields.`);
      const idField = type.getFields?.()._id ? '_id' : type.getFields?.().key ? 'key' : '';
      return '{ __typename' + (idField ? ` ${aliasPrefix ? `${aliasPrefix}${idField}: ${idField}` : idField}` : '') + ' }';
    }
    if ((isInterfaceType(type) || isUnionType(type)) && path.length >= 3 && type.getFields?.()._id) {
      omissions.add(`Nested polymorphic fields on ${type.name} beyond depth 3 select identity fields only.`);
      return '{ __typename _id }';
    }
    const next = [...path, type.name]; const fields = ['__typename'];
    for (const [name, field] of Object.entries(type.getFields?.() ?? {})) {
      if (['_fulltext', '_score', '_track'].includes(name)) continue;
      if (parentFields && Object.hasOwn(parentFields, name) && String(parentFields[name].type) === String(field.type)) continue;
      if (field.args.some(arg => isNonNullType(arg.type) && arg.defaultValue === undefined)) { omissions.add(`Field ${type.name}.${name} requires arguments and was omitted.`); continue; }
      const target = getNamedType(field.type);
      const label = aliasPrefix ? `${aliasPrefix}${name}: ${name}` : name;
      fields.push(label + (name === 'item' && target.getFields?.()._id ? ' { __typename _id }' : ' ' + selection(target, next)));
    }
    if (isInterfaceType(type) || isUnionType(type)) {
      const ownFields = type.getFields?.() ?? {};
      for (const concrete of schema.getPossibleTypes(type)) {
        if (!/^_.*Generic$/.test(concrete.name)) {
          fields.push(`... on ${concrete.name} ${selection(concrete, next, ownFields, `_lda_${concrete.name.length}_${concrete.name}_`)}`);
        }
      }
    }
    return '{ ' + fields.join(' ') + ' }';
  }
  const queries = plans.map(plan => {
    const declarations = ['$cursor: String!']; const arguments_ = ['cursor: $cursor']; const variables = {};
    if (plan.args.has('limit')) arguments_.push('limit: 100');
    if (plan.args.has('locale')) {
      const arg = plan.args.get('locale'); const enumType = getNamedType(arg.type);
      const selected = languages.length ? languages : ['ALL'];
      if (isEnumType(enumType) && selected.some(locale => !enumType.getValues().some(value => value.name === locale))) throw new PullError('A selected language is unavailable in the remote schema.');
      declarations.push(`$locale: ${arg.type}`); arguments_.push('locale: $locale'); variables.locale = selected;
    }
    if (plan.args.has('variation')) arguments_.push('variation: {include: ALL}');
    const totalSelection = plan.totalAll ? 'total(all: true)' : 'total';
    const query = `query LdaCopy(${declarations.join(', ')}) { ${plan.name}(${arguments_.join(', ')}) { items ${selection(plan.type)} cursor ${totalSelection} } }`;
    if (validate(schema, parse(query)).length) throw new PullError('The remote schema cannot support a safe complete copy query.');
    return {root: plan.name, query, variables};
  });
  return {model, queries, omissions: [...omissions]};
}

export function restoreReferences(value, model) {
  const definitions = {...model.propertyTypes, ...model.contentTypes};
  function properties(name, seen = new Set()) {
    if (!name || seen.has(name)) return {};
    seen.add(name); const type = Object.hasOwn(definitions, name) ? definitions[name] : null;
    const bases = [type?.base, type?.contentType].flat(2).filter(Boolean);
    return Object.assign({}, ...bases.map(base => properties(base, new Set(seen))), type?.properties);
  }
  function unalias(rawKey) {
    const match = /^_lda_(\d+)_/.exec(rawKey);
    const sep = match ? match[0].length + Number(match[1]) : -1;
    return sep >= 0 && rawKey[sep] === '_' ? rawKey.slice(sep + 1) : rawKey;
  }
  const isPlain = obj => Boolean(obj && typeof obj === 'object' && !Array.isArray(obj));
  function restore(item) {
    if (Array.isArray(item)) return item.map(restore);
    if (!item || typeof item !== 'object') return item;
    const fields = properties(item.__typename);
    const out = {};
    for (const [entryKey, child] of Object.entries(item)) {
      const key = unalias(entryKey);
      const property = Object.hasOwn(fields, key) ? fields[key] : undefined;
      const rawKey = property?.index === false ? key + '___skip' : property?.searchable ? key + '___searchable' : key;
      const restored = property?.ref ? (Array.isArray(child) ? child.map(target => target?._id ?? null) : child?._id ?? null) : restore(child);
      const prev = Object.hasOwn(out, rawKey) ? out[rawKey] : undefined;
      Object.defineProperty(out, rawKey, {
        value: isPlain(prev) && isPlain(restored) ? {...prev, ...restored} : restored,
        enumerable: true, configurable: true, writable: true,
      });
    }
    return out;
  }
  return restore(value);
}

/** Graph pulls do not download arbitrary remote URLs. Every remaining external URL is explicit. */
export function inspectLinks(value, report, path = '') {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/(?:https?:)?\/\/[^\s<>"'\\)]+/gi)) {
      let url; try { url = new URL(match[0].startsWith('//') ? 'https:' + match[0] : match[0]); } catch { continue; }
      if (url.hostname === '127.0.0.1') continue;
      // Signed query strings and embedded credentials never enter the report.
      report.push({path, address: url.origin + url.pathname, reason: 'File/link is not held by Local Graph; this address still needs the remote service.'});
    }
  } else if (Array.isArray(value)) value.forEach((child, i) => inspectLinks(child, report, path + '.' + i));
  else if (value && typeof value === 'object') for (const [name, child] of Object.entries(value)) inspectLinks(child, report, path ? path + '.' + name : name);
}
