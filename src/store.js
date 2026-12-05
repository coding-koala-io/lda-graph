import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, renameSync, openSync, readSync, closeSync, fsyncSync, mkdirSync, writeSync, unlinkSync, promises as fs} from 'node:fs';
import {join} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {normalizeDocument, valuesAt} from './normalize.js';
import {updateIndex} from './indexes.js';
import {compactJournal} from './journal.js';
import {inferOwner, ownerOf, recordedOwner, partition, combineCms, hasExternalSource} from './source-state.js';

const EMPTY_TYPES = Object.freeze({});
const emptySlot = () => ({types: {}, docs: {}, tombstones: {}, owners: {}});
const own = (object, key) => Object.hasOwn(object, key);
const objectMap = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const assign = (object, key, value) => Object.defineProperty(object, key, {value, enumerable: true, writable: true, configurable: true});
const emptyState = () => ({...emptySlot(), journals: {}, jobs: {}, webhooks: [], slots: {}, metadata: {}});

function* fileLines(file) {
  const fd = openSync(file, 'r'); const buffer = Buffer.alloc(65536); const decoder = new StringDecoder('utf8');
  let pending = '';
  try {
    let count;
    while ((count = readSync(fd, buffer, 0, buffer.length, null))) {
      pending += decoder.write(buffer.subarray(0, count));
      let end;
      while ((end = pending.indexOf('\n')) !== -1) { yield pending.slice(0, end); pending = pending.slice(end + 1); }
    }
    pending += decoder.end();
    if (pending.trim()) yield pending;
  } finally { closeSync(fd); }
}

function restoreDocument(record, id) {
  const raw = record.raw ?? record;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Invalid stored document ${id}`);
  return normalizeDocument(raw, id, record.snapshotTime ?? record.normalized?._modified, record.locale ?? record.normalized?._metadata?.locale);
}

function restoreSlot(value) {
  const input = objectMap(value); const slot = emptySlot();
  slot.types = objectMap(input.types); slot.tombstones = objectMap(input.tombstones); slot.owners = objectMap(input.owners);
  for (const field of ['typesUpdated', 'typesMethod']) if (own(input, field)) slot[field] = input[field];
  for (const id in objectMap(input.docs)) if (own(input.docs, id)) {
    assign(slot.docs, id, restoreDocument(input.docs[id], id));
    delete input.docs[id];
  }
  return slot;
}

function moveLiveTombstone(slot, id, record) {
  if (record.normalized._deleted || !own(slot.tombstones, id)) return;
  const watermark = Date.parse(slot.tombstones[id]);
  if (!Number.isFinite(watermark)) return;
  record.deleteWatermark = watermark;
  delete slot.tombstones[id];
}

/** Single-process store with atomic, coalesced asynchronous persistence. */
export class Store {
  #disposal = new AbortController();

  constructor({dataDir = './data', logger = console, tenant = 'default', previousSlotHours = process.env.PREVIOUS_SLOT_HOURS ?? 24, now = Date.now, createJournalId = randomUUID} = {}) {
    this.now = now; this.createJournalId = createJournalId;
    this.dataDir = dataDir;
    this.logger = logger;
    this.tenant = tenant;
    this.previousSlotHours = Number(previousSlotHours);
    if (!Number.isFinite(this.previousSlotHours) || this.previousSlotHours < 0 || String(previousSlotHours).trim() === '') {
      (logger.warn ?? logger.error).call(logger, `[${tenant}] Invalid PREVIOUS_SLOT_HOURS ${JSON.stringify(previousSlotHours)}; using default 24`);
      this.previousSlotHours = 24;
    }
    this.savedRevision = -1; this.dirtySince = null;
    this.state = emptyState();
    this.timer = null;
    this.revision = 0;
    this.writing = null; this.pendingWrite = false;
    if (dataDir !== ':memory:') {
      const ndjson = join(dataDir, 'store.ndjson');
      const modernStoreSeen = existsSync(dataDir) && readdirSync(dataDir).some(file => file.startsWith('store.json.migrated') || /^store\.corrupt-.*\.ndjson$/.test(file));
      const file = existsSync(ndjson) || modernStoreSeen ? ndjson : join(dataDir, 'store.json');
      if (existsSync(file)) {
        try {
          let loaded;
          if (file === ndjson) {
            loaded = emptyState(); let header = false; let ended = false;
            for (const line of fileLines(file)) {
              if (!line.trim()) continue;
              const entry = JSON.parse(line);
              if (ended) throw new Error('Records after end marker');
              if (!header) {
                if (entry.record !== 'header' || entry.version !== 1) throw new Error('Invalid NDJSON header');
                this.cmsSynced = entry.cmsSynced === true;
                header = true; continue;
              }
              if (entry.record === 'end') { ended = true; continue; }
              if (entry.slot !== undefined && !['live', 'new', 'old'].includes(entry.slot)) throw new Error('Invalid slot');
              const target = ['new', 'old'].includes(entry.slot) ? (loaded.slots[entry.slot] ??= emptySlot()) : loaded;
              if (entry.record === 'slot') {
                if (!['new', 'old'].includes(entry.slot)) throw new Error('Invalid slot');
                for (const field of ['typesUpdated', 'typesMethod']) if (own(entry, field)) target[field] = entry[field];
              }
              else if (['types', 'docs', 'tombstones', 'owners'].includes(entry.record)) assign(target[entry.record], entry.id, entry.record === 'docs' ? restoreDocument(entry.value, entry.id) : entry.value);
              else if (['journals', 'jobs'].includes(entry.record)) assign(loaded[entry.record], entry.id, entry.record === 'journals' ? compactJournal(entry.value) : entry.value);
              else if (entry.record === 'webhook') loaded.webhooks.push(entry.value);
              else if (entry.record === 'metadata') {
                const {__owners, ...rest} = objectMap(entry.value);
                loaded.metadata = rest;
                const savedOwners = objectMap(__owners);
                for (const [id, owner] of Object.entries(objectMap(savedOwners.live))) assign(loaded.owners, id, owner);
                for (const slot of ['new', 'old']) if (loaded.slots[slot] && savedOwners[slot]) {
                  for (const [id, owner] of Object.entries(objectMap(savedOwners[slot]))) assign(loaded.slots[slot].owners, id, owner);
                }
              }
              else throw new Error(`Unknown record type ${entry.record}`);
            }
            if (!header || !ended) throw new Error('Incomplete NDJSON store');
          } else loaded = JSON.parse(readFileSync(file, 'utf8'));
          if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) throw new Error('Store must be an object');
          if (file === ndjson) this.state = loaded;
          else {
            this.state = {...emptyState(), ...restoreSlot(loaded), journals: objectMap(loaded.journals), jobs: objectMap(loaded.jobs), webhooks: Array.isArray(loaded.webhooks) ? loaded.webhooks : [], metadata: objectMap(loaded.metadata)};
            for (const id in this.state.journals) if (own(this.state.journals, id)) this.state.journals[id] = compactJournal(this.state.journals[id]);
            for (const slot of ['new', 'old']) if (loaded.slots?.[slot]) this.state.slots[slot] = restoreSlot(loaded.slots[slot]);
          }
          const needsTrim = Object.keys(this.state.journals).length > 1000 || Object.keys(this.state.jobs).length > 200;
          for (const slot of [this.state, this.state.slots.new, this.state.slots.old]) {
            if (!slot) continue;
            for (const id of Object.keys(slot.tombstones)) {
              if (own(slot.docs, id)) moveLiveTombstone(slot, id, slot.docs[id]);
            }
          }
          this.trim('journals', 1000); this.trim('jobs', 200);
          if (file === ndjson && !needsTrim) this.savedRevision = this.revision;
        } catch (error) {
          this.logger.error(`Persistence warning: corrupt or partial ${file}; starting empty: ${error.message}`);
          try { renameSync(file, join(dataDir, `store.corrupt-${Date.now()}-${randomUUID()}.${file === ndjson ? 'ndjson' : 'json'}`)); }
          catch (renameError) { this.logger.error(`Could not quarantine corrupt store: ${renameError.message}`); }
          this.cmsSynced = false;
          this.state = emptyState();
        }
      }
    }
    this.expirePrevious();
    this.expiryTimer = setInterval(() => this.expirePrevious(), 600000); this.expiryTimer.unref();
  }
  expirePrevious(now = this.now()) {
    if (!this.state.slots.old) return false;
    const since = Date.parse(this.state.metadata.oldSlotSince);
    if (!Number.isFinite(since)) { this.state.metadata.oldSlotSince = new Date(now).toISOString(); this.changed(); return false; }
    if (!this.previousSlotHours || now - since <= this.previousSlotHours * 3600000) return false;
    delete this.state.slots.old; delete this.state.metadata.oldSlotSince;
    this.logger.log(`[${this.tenant}] dropped previous slot after ${((now - since) / 3600000).toFixed(1)} h`);
    this.changed(); return true;
  }
  previousSlotExpires() {
    return this.state.slots.old && this.previousSlotHours ? new Date(Date.parse(this.state.metadata.oldSlotSince) + this.previousSlotHours * 3600000).toISOString() : null;
  }
  get disposalSignal() { return this.#disposal.signal; }
  dispose({abort = true} = {}) {
    if (abort) this.#disposal.abort();
    clearInterval(this.expiryTimer); clearTimeout(this.timer); this.timer = null;
  }
  slot(name = 'live', create = false) {
    if (name !== 'new') return this.state;
    if (!this.state.slots.new && create) this.state.slots.new = emptySlot();
    return this.state.slots.new ?? emptySlot();
  }
  ownershipModels(slot = this.state) {
    const a = slot.types; const b = this.state.types;
    const c = this.state.slots.new?.types ?? EMPTY_TYPES;
    const d = this.state.slots.old?.types ?? EMPTY_TYPES;
    const key = slot === this.state ? 0 : slot === this.state.slots.new ? 1 : 2;
    const rev = this.typesRevision ?? 0;
    const entry = this._modelsCache?.[key];
    if (entry && entry.rev === rev && entry.models[0] === a && entry.models[1] === b && entry.models[2] === c && entry.models[3] === d) return entry.models;
    const models = [a, b, c, d];
    (this._modelsCache ??= [])[key] = {rev, models};
    return models;
  }
  view(name = 'live') {
    if (name !== 'new') return this.state;
    if (!this.state.slots.new) return emptySlot();
    if (this.viewRevision === this.revision) return this.newView;
    const candidate = this.state.slots.new;
    const models = this.ownershipModels(candidate);
    this.newView = combineCms(partition(candidate, true, models, {strict: false}), partition(this.state, false, models, {strict: false}));
    this.viewRevision = this.revision;
    return this.newView;
  }
  rememberOwners(target) {
    for (const id of new Set([...Object.keys(target.docs), ...Object.keys(target.tombstones)])) {
      const owner = recordedOwner(target, id, this.ownershipModels(target));
      if (owner != null) assign(target.owners, id, owner);
    }
  }
  resetSource(source, {slot = 'live', reset = false, onChange} = {}) {
    // Pending resets are isolated; live external resets also clear stale copies.
    const targets = slot === 'new' || source === 'default' ? [this.slot(slot, true)] : [this.state, ...Object.values(this.state.slots)];
    for (const target of targets) {
      this.rememberOwners(target);
      delete target.types[source];
      this.typesRevision = (this.typesRevision ?? 0) + 1;
      if (reset) {
        const models = this.ownershipModels(target);
        const hasExternal = hasExternalSource(models) ||
          Object.values(target.owners).some(o => typeof o === 'string' && o !== 'default');
        for (const id of new Set([...Object.keys(target.owners), ...Object.keys(target.docs), ...Object.keys(target.tombstones)])) {
          const owner = ownerOf(target, id, models);
          if (owner === source || (source === 'default' && !hasExternal && owner == null)) {
            const old = own(target.docs, id) ? target.docs[id] : null;
            updateIndex(target.docs, id, old, null);
            delete target.docs[id]; delete target.tombstones[id]; delete target.owners[id];
            if (old && target === this.state) onChange?.(undefined, old.normalized, 'live');
          }
        }
      }
    }
    if (slot === 'live' && source === 'default' && reset) { delete this.state.slots.old; delete this.state.metadata.oldSlotSince; }
    this.changed();
  }
  changed({pull = false} = {}) {
    if (!pull && this.state.metadata.pull) this.state.metadata.pull.localGeneration = (this.state.metadata.pull.localGeneration ?? 0) + 1;
    this.revision++;
    if (this.dataDir === ':memory:') return;
    this.dirtySince ??= Date.now();
    if (this.writing) { this.pendingWrite = true; return; }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.flush().catch(error => this.logger.error('Persistence failed:', error.message));
    }, Math.min(500, Math.max(0, 10000 - (Date.now() - this.dirtySince))));
    this.timer.unref();
  }
  flush({onlyIfChanged = false} = {}) {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.dataDir === ':memory:') return Promise.resolve();
    if (this.writing) { this.pendingWrite = this.revision !== this.writingRevision; return this.writing; }
    if (onlyIfChanged && this.revision === this.savedRevision) return Promise.resolve();
    this.pendingWrite = true;
    this.writing = (async () => {
      while (this.pendingWrite) {
        this.pendingWrite = false;
        this.writingRevision = this.revision;
        await this.writeSnapshot();
      }
    })().finally(() => { this.writing = null; });
    return this.writing;
  }
  copyMetadata(metadata = this.state.metadata) {
    const {synonyms, sourceSynonyms, ...rest} = metadata;
    const cloned = structuredClone(rest);
    if (synonyms !== undefined) cloned.synonyms = {...synonyms};
    if (sourceSynonyms !== undefined) cloned.sourceSynonyms = Object.fromEntries(Object.entries(sourceSynonyms).map(([k, v]) => [k, {...v}]));
    return cloned;
  }
  async writeSnapshot() {
    const revision = this.revision;
    this.dirtySince = null;
    // Copy synchronously before the first await. Records are replaced, never edited.
    const copySlot = slot => slot && ({...slot, types: structuredClone(slot.types), docs: {...slot.docs}, tombstones: {...slot.tombstones}, owners: {...slot.owners}});
    const state = {...copySlot(this.state), slots: {new: copySlot(this.state.slots.new), old: copySlot(this.state.slots.old)},
      journals: {...this.state.journals}, jobs: {...this.state.jobs}, webhooks: [...this.state.webhooks], metadata: this.copyMetadata()};
    await fs.mkdir(this.dataDir, {recursive: true});
    const target = join(this.dataDir, 'store.ndjson');
    const handle = await fs.open(`${target}.tmp`, 'w');
    let batch = ''; let size = 0;
    const writeLine = line => {
      batch += line; size += Buffer.byteLength(line);
      if (size >= 65536) { const pending = handle.writeFile(batch); batch = ''; size = 0; return pending; }
    };
    try {
      for (const line of this.snapshotLines(state)) { const pending = writeLine(line); if (pending) await pending; }
      if (batch) await handle.writeFile(batch);
    } finally { await handle.close(); }
    await fs.rename(`${target}.tmp`, target);
    this.savedRevision = revision;
    if (this.revision !== revision) this.pendingWrite = true;
    const legacy = join(this.dataDir, 'store.json');
    try { await fs.rename(legacy, `${legacy}.migrated-${Date.now()}-${randomUUID()}`); }
    catch (error) {
      if (error.code !== 'ENOENT') this.logger.error(`Persistence warning: could not archive legacy store: ${error.message}`);
    }
  }
  *snapshotLines(state) {
    const line = entry => JSON.stringify(entry) + '\n';
    yield line({record: 'header', version: 1, ...(this.cmsSynced ? {cmsSynced: true} : {})});
    const ownersMeta = {};
    for (const [slot, data] of [['live', state], ['new', state.slots.new], ['old', state.slots.old]]) {
      if (!data) continue;
      if (slot !== 'live') yield line({record: 'slot', slot, typesUpdated: data.typesUpdated, typesMethod: data.typesMethod});
      if (Object.keys(data.owners ?? {}).length) ownersMeta[slot] = data.owners;
      // Persist only v1 record types ('types', 'docs', 'tombstones') so 1.4.1 can read stores without quarantining.
      for (const record of ['types', 'docs', 'tombstones']) for (const id of Object.keys(data[record] ?? {})) {
        const value = data[record][id];
        yield record === 'docs'
          ? JSON.stringify({record, slot, id}).slice(0, -1) + ',"value":{"raw":' + value.rawJson + ',' + JSON.stringify({snapshotTime: value.normalized._modified, locale: value.normalized._metadata?.locale}).slice(1) + '}\n'
          : line({record, slot, id, value});
        if (record === 'docs' && Number.isFinite(value.deleteWatermark)) {
          // Keep the existing on-disk tombstone format for older readers.
          yield line({record: 'tombstones', slot, id, value: new Date(value.deleteWatermark).toISOString()});
        }
      }
    }
    for (const record of ['journals', 'jobs']) for (const id of Object.keys(state[record])) yield line({record, id, value: state[record][id]});
    for (const value of state.webhooks) yield line({record: 'webhook', value});
    yield line({record: 'metadata', value: Object.keys(ownersMeta).length ? {...state.metadata, __owners: ownersMeta} : state.metadata});
    yield line({record: 'end'});
  }
  writeTransition(state) {
    // Rare slot transitions use a synchronous atomic rename after draining saves.
    // No ingestion can interleave between the durable commit and publication.
    mkdirSync(this.dataDir, {recursive: true});
    const target = join(this.dataDir, 'store.ndjson'); const temporary = `${target}.transition.tmp`;
    let fd;
    try {
      fd = openSync(temporary, 'w');
      let batch = ''; let size = 0;
      const writeBatch = () => {
        const bytes = Buffer.from(batch); let offset = 0;
        while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
        batch = ''; size = 0;
      };
      for (const line of this.snapshotLines(state)) { batch += line; size += Buffer.byteLength(line); if (size >= 65536) writeBatch(); }
      if (batch) writeBatch();
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
      renameSync(temporary, target);
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') this.logger.error(`Transition cleanup failed: ${error.message}`); }
    }
  }
  async mutateDurably(name, onTransition) {
    if (this.dataDir !== ':memory:') {
      // Persist prior writes first so a rejected transition never loses acknowledged writes,
      // and drain any concurrent save so it cannot overwrite the synchronous transition rename.
      do { await this.flush({onlyIfChanged: true}); } while (this.writing);
    }
    const previous = this.state.docs;
    const result = this.mutate(name, {durable: this.dataDir !== ':memory:'});
    onTransition?.(previous);
    return result;
  }
  setTypes(model, {slot = 'live', merge = false, source = 'default'} = {}) {
    const target = this.slot(slot, true);
    this.rememberOwners(target);
    const old = own(target.types, source) ? target.types[source] : {};
    const next = merge ? {...old, ...model, contentTypes: {...old.contentTypes, ...model.contentTypes}, propertyTypes: {...old.propertyTypes, ...model.propertyTypes}} : structuredClone(model);
    Object.defineProperty(target.types, source, {value: next, enumerable: true, writable: true, configurable: true});
    this.typesRevision = (this.typesRevision ?? 0) + 1;
    if (source === 'default') {
      const models = this.ownershipModels(target);
      for (const [id, record] of Object.entries(target.docs)) {
        if (inferOwner(record.normalized, models) === 'default') assign(target.owners, id, 'default');
      }
    }
    this.state.metadata[`${slot}TypesUpdated`] = new Date(this.now()).toISOString();
    this.state.metadata[`${slot}TypesMethod`] = merge ? 'POST' : 'PUT';
    this.changed();
  }
  upsert(id, raw, {slot = 'live', snapshotTime, locale, onChange} = {}) {
    if (typeof id !== 'string' || !id || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Index requires _id and an object document');
    const target = this.slot(slot, true);
    const old = own(target.docs, id) ? target.docs[id] : null;
    const watermark = own(target.tombstones, id) ? Date.parse(target.tombstones[id]) : old?.deleteWatermark;
    const time = Date.parse(snapshotTime);
    if (snapshotTime && (Date.parse(old?.normalized._modified) > time || watermark > time)) return {Status: 200, _index: 'default', _id: id, Result: 'noop'};
    const record = normalizeDocument(raw, id, snapshotTime, locale);
    const models = this.ownershipModels(target);
    let owner = inferOwner(record.normalized, models);
    const previousOwner = recordedOwner(target, id, models);
    if (owner == null) owner = previousOwner;
    // Candidate-slot ('new') or single-source ingestion is provisional CMS content unless an external schema claims it.
    if (owner == null && (slot === 'new' || !hasExternalSource(models))) owner = {fallback: 'default'};
    if (typeof previousOwner === 'string' && typeof owner === 'string' && previousOwner !== owner) throw new Error(`Conflicting source document ID ${id}`);
    // Keep the original replay cutoff with a restored document. An untimestamped
    // update can replace _modified, so the two timestamps serve different purposes.
    if (old) record.deleteWatermark = old.deleteWatermark;
    moveLiveTombstone(target, id, record);
    assign(target.owners, id, owner);
    updateIndex(target.docs, id, old, record);
    assign(target.docs, id, record);
    this.changed();
    onChange?.(record.normalized, old?.normalized, slot);
    return {Status: old ? 200 : 201, _index: 'default', _id: id, Result: old ? 'updated' : 'created'};
  }
  delete(id, {slot = 'live', hard = true, snapshotTime, onChange} = {}) {
    if (typeof id !== 'string' || !id) throw new Error('Delete requires _id');
    const target = this.slot(slot, true);
    const old = own(target.docs, id) ? target.docs[id] : null;
    const watermark = own(target.tombstones, id) ? Date.parse(target.tombstones[id]) : old?.deleteWatermark;
    const time = Date.parse(snapshotTime);
    if (snapshotTime && (Date.parse(old?.normalized._modified) > time || watermark > time)) return {Status: 200, _index: 'default', _id: id, Result: 'noop'};
    const hasSnapshot = Boolean(snapshotTime && Number.isFinite(time));
    if (hasSnapshot || own(target.tombstones, id) || Number.isFinite(watermark)) {
      const models = this.ownershipModels(target);
      assign(target.owners, id, recordedOwner(target, id, models) ?? (slot === 'new' || !hasExternalSource(models) ? {fallback: 'default'} : null));
    }
    if (hasSnapshot) assign(target.tombstones, id, snapshotTime);
    else if (!own(target.tombstones, id) && Number.isFinite(watermark)) assign(target.tombstones, id, new Date(watermark).toISOString());
    if (old) {
      const record = hard ? null : normalizeDocument({...old.raw, _deleted: true}, id, snapshotTime ?? old.normalized._modified, old.normalized._metadata?.locale);
      if (record) record.normalized = {...old.normalized, _deleted: true, ...(snapshotTime ? {_modified: snapshotTime} : {})};
      updateIndex(target.docs, id, old, record);
      if (hard) {
        delete target.docs[id];
        if (!own(target.tombstones, id)) delete target.owners[id];
      } else assign(target.docs, id, record);
      if (hard || !old.normalized._deleted) onChange?.(undefined, old.normalized, slot);
    }
    this.changed();
    return {Status: 200, _index: 'default', _id: id, Result: old ? 'deleted' : 'not_found'};
  }
  clearDocuments(slot) {
    const target = this.slot(slot, true);
    for (const id in target.docs) if (own(target.docs, id)) {
      const {deleteWatermark} = target.docs[id];
      if (Number.isFinite(deleteWatermark) && !own(target.tombstones, id)) assign(target.tombstones, id, new Date(deleteWatermark).toISOString());
    }
    target.docs = {};
  }
  stream(body, defaultSlot = 'live', onChange) {
    const started = performance.now();
    const lines = body.split('\n').filter(line => line.trim());
    const items = [];
    const isAction = line => {
      try { const obj = JSON.parse(line); return obj && ['index', 'delete', 'delete_by_paths'].some(k => own(obj, k)); } catch { return false; }
    };
    for (let i = 0; i < lines.length; i++) {
      let action;
      try {
        const obj = JSON.parse(lines[i]);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Action must be an object');
        const keys = Object.keys(obj).filter(key => key !== '_hashVersion');
        if (keys.length !== 1 || !['index', 'delete', 'delete_by_paths'].includes(keys[0])) throw new Error('Expected index, delete, or delete_by_paths action');
        const op = keys[0];
        action = obj[op];
        if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error('Action metadata must be an object');
        let source;
        if (op !== 'delete') {
          if (i + 1 >= lines.length || isAction(lines[i + 1])) throw new Error('Missing source line');
          source = JSON.parse(lines[++i]);
        }
        const slot = action.version === 'new' ? 'new' : defaultSlot;
        let result;
        if (op === 'index') result = this.upsert(action._id, source, {slot, snapshotTime: action._snapshotTime, locale: action.language_routing, onChange});
        else if (op === 'delete') result = this.delete(action._id, {slot, hard: action._hardDeleted !== false, snapshotTime: action._snapshotTime, onChange});
        else {
          if (!source || !Array.isArray(source.paths) || !source.paths.length || source.paths.some(p => !Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'string')) throw new Error('delete_by_paths requires nonempty [path,value] pairs');
          let count = 0; let noops = 0;
          for (const [id, record] of Object.entries(this.slot(slot).docs)) {
            if (source.paths.every(([path, value]) => valuesAt(record.normalized, path).some(v => String(v) === String(value)))) {
              const deleted = this.delete(id, {slot, hard: action._hardDeleted !== false, snapshotTime: action._snapshotTime, onChange});
              if (deleted.Result === 'noop') noops++; else count++;
            }
          }
          result = {Status: 200, _index: 'default', _id: action._id ?? '', Result: count ? 'deleted' : noops ? 'noop' : 'not_found'};
        }
        items.push({index: result});
      } catch (error) {
        items.push({index: {Status: 400, _index: 'default', _id: action?._id ?? '', Result: 'not_found', Error: {Type: 'parse_error', Reason: error.message}}});
      }
    }
    return this.addStreamJournal(items, started);
  }
  addStreamJournal(items, started = performance.now(), {pull = false} = {}) {
    const id = this.createJournalId();
    this.state.journals[id] = compactJournal({ts: new Date(this.now()).toISOString(), took: Math.round(performance.now() - started), errors: items.some(i => i.index.Status === 400), status: 'done', items});
    this.trim('journals', 1000);
    this.changed({pull});
    return id;
  }
  trim(name, limit) {
    const keys = Object.keys(this.state[name]);
    for (const key of keys.slice(0, Math.max(0, keys.length - limit))) delete this.state[name][key];
  }
  addJob(job, jobHeader) {
    const {details = job?.Details} = job ?? {};
    const detailId = detail => typeof detail?.id === 'string' && detail.id ? detail.id : typeof detail?.Id === 'string' && detail.Id ? detail.Id : '';
    if (typeof job?.id !== 'string' || !job.id || !Array.isArray(details) || details.some(detail => !detailId(detail))) throw new Error('Job requires a string id and details containing string journal ids');
    const normalizedDetails = details.map(detail => ({
      ...(own(detail, 'Id') && !own(detail, 'id') ? {id: detail.Id} : {}),
      ...(own(detail, 'Status') && !own(detail, 'status') ? {status: detail.Status} : {}),
      ...detail,
    }));
    Object.defineProperty(this.state.jobs, job.id, {value: structuredClone({...job, details: normalizedDetails, ts: new Date(this.now()).toISOString(), ogJobId: jobHeader ?? job.id}), enumerable: true, writable: true, configurable: true});
    this.trim('jobs', 200); this.changed();
  }
  journal(id) {
    const key = id.replace(/^stream\//, '');
    return own(this.state.journals, key) ? this.state.journals[key] : undefined;
  }
  jobStatus(id) {
    if (!own(this.state.jobs, id)) return null;
    const details = Array.isArray(this.state.jobs[id]?.details) ? this.state.jobs[id].details.filter(detail => typeof detail?.id === 'string') : [];
    const failingJournals = details.filter(d => this.journal(d.id)?.errors).map(d => d.id);
    return {id, status: failingJournals.length ? 'Error' : 'Success', failingJournals, error: null, totalJournalIds: details.length, succeededJournalIds: details.length - failingJournals.length, failedJournalIds: failingJournals.length, queuedJournalIds: 0};
  }
  mutate(name, {durable = false} = {}) {
    const previous = this.state;
    const next = {...previous, slots: {...previous.slots}, metadata: this.copyMetadata(previous.metadata)};
    if (name === 'deployNewAccountVersion') {
      next.slots.new = emptySlot();
      delete next.metadata.newTypesUpdated; delete next.metadata.newTypesMethod;
    } else if ((name === 'useNewAccountVersion' && next.slots.new) || (name === 'useOldAccountVersion' && next.slots.old)) {
      const accept = name === 'useNewAccountVersion';
      const replacement = next.slots[accept ? 'new' : 'old'];
      const models = this.ownershipModels(replacement);
      const cms = partition(replacement, true, models);
      // Validate even ignored staged external records: ambiguity must not be hidden.
      partition(replacement, false, models);
      const external = partition(previous, false, models);
      Object.assign(next, combineCms(cms, external, {previousTypes: previous.types, validate: true, allowAbsentDefault: !accept}));
      this.validateTransition?.(next);
      if (accept) {
        const old = partition(previous, true, models);
        for (const id of Object.keys(cms.owners)) {
          if (ownerOf(previous, id, models) != null) continue;
          if (own(previous.docs, id) || own(previous.tombstones, id)) {
            if (old.docs === previous.docs) old.docs = {...old.docs};
            if (old.tombstones === previous.tombstones) old.tombstones = {...old.tombstones};
            assign(old.owners, id, {fallback: 'default'});
            if (own(previous.docs, id)) assign(old.docs, id, previous.docs[id]);
            if (own(previous.tombstones, id)) assign(old.tombstones, id, previous.tombstones[id]);
          }
        }
        next.slots.old = old;
        next.metadata.oldSlotSince = new Date(this.now()).toISOString();
        for (const field of ['Updated', 'Method']) if (previous.metadata[`liveTypes${field}`] !== undefined) next.slots.old[`types${field}`] = previous.metadata[`liveTypes${field}`];
      } else delete next.slots.old;
      for (const field of ['Updated', 'Method']) {
        const value = accept ? next.metadata[`newTypes${field}`] : replacement[`types${field}`];
        if (value !== undefined) next.metadata[`liveTypes${field}`] = value;
        else delete next.metadata[`liveTypes${field}`];
      }
      delete next.slots.new; delete next.metadata.newTypesUpdated; delete next.metadata.newTypesMethod;
    } else if (name === 'useOldAccountVersion' || name === 'abandonSlot') {
      delete next.slots.new; delete next.metadata.newTypesUpdated; delete next.metadata.newTypesMethod;
    } else return 'Done'; // No candidate: keep rollback and all source state unchanged.
    if (!next.slots.old) delete next.metadata.oldSlotSince;
    if (next.metadata.pull) next.metadata.pull.localGeneration = (next.metadata.pull.localGeneration ?? 0) + 1;
    if (durable) this.writeTransition(next); // Failure leaves every in-memory partition intact.
    this.state = next;
    this.changed({pull: true});
    if (durable) { clearTimeout(this.timer); this.timer = null; this.savedRevision = this.revision; this.dirtySince = null; }
    return 'Done';
  }
  reset() {
    this.cmsSynced = false;
    this.state.types = {}; this.state.docs = {}; this.state.tombstones = {}; this.state.owners = {}; this.state.journals = {}; this.state.jobs = {}; this.state.slots = {};
    this.state.metadata = {}; this.state.webhooks = [];
    this.changed();
  }
}
