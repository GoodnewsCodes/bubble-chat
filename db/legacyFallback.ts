import mongoose from 'mongoose';
import type { mongo } from 'mongoose';
type Collection<T extends mongo.BSON.Document = mongo.BSON.Document> = mongo.Collection<T>;
type Document = mongo.BSON.Document;
import { getLegacyDb } from './connections';

/**
 * Read-through + lazy-copy from the LEGACY cluster into the PRIMARY one.
 *
 * Wraps `Query.prototype.exec`, so every existing `Model.find/findOne/update…` call site works unchanged.
 * Rule of thumb: legacy is only ever READ (through `legacyReader`, which exposes no write methods);
 * anything a request touches is first copied into primary, then the original query runs against primary.
 *
 *  find / findOne     → copy any matching legacy docs missing from primary, then run the real query on primary
 *                       (so populate / select / lean / sort / pagination all behave normally)
 *  update* / findOneAnd* → promote the target doc into primary first, then write to primary
 *  delete*            → write a tombstone so the legacy copy can never be resurrected by a later read
 *  countDocuments     → primary count + legacy docs not yet in primary
 *
 * Known gaps (documented, not hidden): `aggregate`, `distinct`, `Model.populate()` / `doc.populate()` and
 * `bulkWrite` are not wrapped. `populate()` inside a wrapped query promotes one level of refs.
 */

const TOMBSTONES = 'legacy_tombstones';
const MAX_SCAN = parseInt(process.env.LEGACY_MAX_SCAN || '5000', 10);
const READ_TIMEOUT_MS = parseInt(process.env.LEGACY_READ_TIMEOUT_MS || '3000', 10);
const COPY_ON_READ = process.env.LEGACY_COPY_ON_READ !== 'false';

const DEFAULT_SKIP = ['Otp', 'SecurityCode', 'PushToken', 'Device', 'OneTimePreKey', 'OneTimeKyberPreKey'];
const skipModels = new Set(
  (process.env.LEGACY_SKIP_MODELS ? process.env.LEGACY_SKIP_MODELS.split(',') : DEFAULT_SKIP)
    .map(s => s.trim())
    .filter(Boolean)
);

type AnyQuery = any;
type Model = mongoose.Model<any>;

const SINGLE_WRITE_OPS = new Set(['updateOne', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace']);
const SINGLE_DELETE_OPS = new Set(['deleteOne', 'findOneAndDelete', 'findOneAndRemove']);

// ─── raw helpers ────────────────────────────────────────────────────────────

const withTimeout = <T>(p: Promise<T>): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('legacy read timeout')), READ_TIMEOUT_MS)),
  ]);

const primaryColl = (model: Model): Collection<Document> =>
  (model.db as any).db.collection(model.collection.collectionName);

/**
 * READ-ONLY view of a legacy collection. Deliberately exposes no insert/update/delete.
 */
const legacyReader = (name: string) => {
  const db = getLegacyDb();
  if (!db) return null;
  const coll = db.collection(name);
  return {
    ids: (filter: Document, sort: any, limit: number) =>
      coll
        .find(filter, { projection: { _id: 1 }, ...(sort ? { sort } : {}), limit })
        .toArray()
        .then(rows => rows.map(r => r._id)),
    docs: (filter: Document) => coll.find(filter).toArray(),
    one: (filter: Document, sort?: any) => coll.findOne(filter, sort ? { sort } : undefined),
  };
};

const idKey = (id: any): string => String(id);

const tombstonedSet = async (model: Model, ids: any[]): Promise<Set<string>> => {
  if (ids.length === 0) return new Set();
  const rows = await (model.db as any).db
    .collection(TOMBSTONES)
    .find({ c: model.collection.collectionName, id: { $in: ids } })
    .toArray();
  return new Set(rows.map((r: any) => idKey(r.id)));
};

const writeTombstones = async (model: Model, ids: any[]): Promise<void> => {
  if (ids.length === 0) return;
  const c = model.collection.collectionName;
  await (model.db as any).db.collection(TOMBSTONES).bulkWrite(
    ids.map(id => ({ updateOne: { filter: { c, id }, update: { $setOnInsert: { c, id } }, upsert: true } })),
    { ordered: false }
  );
};

/** Which of `ids` already exist in primary. */
const existingInPrimary = async (model: Model, ids: any[]): Promise<Set<string>> => {
  if (ids.length === 0) return new Set();
  const rows = await primaryColl(model).find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray();
  return new Set(rows.map(r => idKey(r._id)));
};

/** Copies raw legacy docs into primary. `$setOnInsert` means a doc already in primary is never overwritten. */
const copyToPrimary = async (model: Model, docs: Document[]): Promise<void> => {
  if (docs.length === 0) return;
  await primaryColl(model).bulkWrite(
    docs.map(({ _id, ...rest }) => ({
      updateOne: { filter: { _id }, update: { $setOnInsert: rest }, upsert: true },
    })),
    { ordered: false }
  );
};

/**
 * Make sure legacy docs matching `filter` exist in primary (minus tombstoned / already present).
 * Returns the number copied.
 */
const promoteMatching = async (
  model: Model,
  filter: Document,
  opts: { sort?: any; limit?: number; refPaths?: string[] }
): Promise<number> => {
  const legacy = legacyReader(model.collection.collectionName);
  if (!legacy) return 0;

  const limit = Math.min(opts.limit ?? MAX_SCAN, MAX_SCAN);
  const legacyIds = await withTimeout(legacy.ids(filter, opts.sort, limit));
  if (legacyIds.length === 0) return 0;

  const [inPrimary, dead] = await Promise.all([existingInPrimary(model, legacyIds), tombstonedSet(model, legacyIds)]);
  const missing = legacyIds.filter(id => !inPrimary.has(idKey(id)) && !dead.has(idKey(id)));
  if (missing.length === 0) return 0;

  const docs = await withTimeout(legacy.docs({ _id: { $in: missing } }));
  await copyToPrimary(model, docs);
  if (opts.refPaths?.length) await promoteRefs(model, docs, opts.refPaths);
  return docs.length;
};

/** One level of populate targets: copy referenced legacy docs so `populate()` doesn't come back null. */
const promoteRefs = async (model: Model, docs: Document[], paths: string[]): Promise<void> => {
  for (const path of paths) {
    const schemaType: any = model.schema.path(path.split('.')[0]);
    const ref =
      schemaType?.options?.ref ||
      schemaType?.options?.type?.[0]?.ref ||
      schemaType?.caster?.options?.ref;
    if (typeof ref !== 'string' || skipModels.has(ref) || !mongoose.models[ref]) continue;
    const refModel = mongoose.models[ref] as Model;

    const ids = new Set<any>();
    for (const d of docs) {
      const v = d[path.split('.')[0]];
      for (const x of Array.isArray(v) ? v : [v]) if (x && typeof x === 'object' && x._bsontype === 'ObjectId') ids.add(x);
    }
    if (ids.size) await promoteMatching(refModel, { _id: { $in: [...ids] } }, {});
  }
};

// ─── query wrapper ──────────────────────────────────────────────────────────

const populatePaths = (q: AnyQuery): string[] => {
  const p = q._mongooseOptions?.populate;
  return p ? Object.keys(p) : [];
};

const castedFilter = (q: AnyQuery): Document | null => {
  try {
    return q.cast(q.model, { ...q._conditions });
  } catch {
    return null;
  }
};

const appliesTo = (q: AnyQuery): boolean => {
  const model: Model | undefined = q.model;
  if (!model || model.db !== mongoose.connection) return false; // only the primary connection's models
  if (skipModels.has(model.modelName) || model.collection.collectionName === TOMBSTONES) return false;
  return !!getLegacyDb();
};

const prepare = async (q: AnyQuery): Promise<void> => {
  const model: Model = q.model;
  const op: string = q.op;
  const filter = castedFilter(q);
  if (!filter) return;
  const opts = q.getOptions?.() || {};

  switch (op) {
    case 'find': {
      const limit = typeof opts.limit === 'number' && opts.limit > 0 ? (opts.skip || 0) + opts.limit : MAX_SCAN;
      if (COPY_ON_READ) {
        await promoteMatching(model, filter, { sort: opts.sort, limit, refPaths: populatePaths(q) });
      }
      return;
    }
    case 'findOne': {
      // Cheap path first: most reads hit primary
      const hit = await primaryColl(model).findOne(filter, { projection: { _id: 1 } });
      if (hit || !COPY_ON_READ) return;
      await promoteMatching(model, filter, { sort: opts.sort, limit: 1, refPaths: populatePaths(q) });
      return;
    }
    case 'countDocuments':
    case 'estimatedDocumentCount': {
      // Make the primary count complete by promoting what's missing (bounded by MAX_SCAN)
      if (COPY_ON_READ) await promoteMatching(model, op === 'countDocuments' ? filter : {}, {});
      return;
    }
    case 'updateMany':
      await promoteMatching(model, filter, {});
      return;
    case 'deleteMany': {
      const legacy = legacyReader(model.collection.collectionName);
      if (!legacy) return;
      await writeTombstones(model, await withTimeout(legacy.ids(filter, undefined, MAX_SCAN)));
      return;
    }
    default:
      break;
  }

  if (SINGLE_WRITE_OPS.has(op) || SINGLE_DELETE_OPS.has(op)) {
    const hit = await primaryColl(model).findOne(filter, { projection: { _id: 1 } });
    if (hit) {
      if (SINGLE_DELETE_OPS.has(op)) await writeTombstones(model, [hit._id]);
      return;
    }
    const legacy = legacyReader(model.collection.collectionName);
    const found = legacy ? await withTimeout(legacy.one(filter, opts.sort)) : null;
    if (!found) return;
    const dead = await tombstonedSet(model, [found._id]);
    if (dead.has(idKey(found._id))) return;
    await copyToPrimary(model, [found]); // promote, so the write below lands on a real primary doc
    if (SINGLE_DELETE_OPS.has(op)) await writeTombstones(model, [found._id]);
  }
};

const WRAPPED_OPS = new Set([
  'find',
  'findOne',
  'countDocuments',
  'estimatedDocumentCount',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'findOneAndRemove',
]);

let installed = false;

export const installLegacyFallback = (): void => {
  if (installed) return;
  installed = true;

  const originalExec = (mongoose.Query.prototype as any).exec;
  (mongoose.Query.prototype as any).exec = async function (this: AnyQuery, ...args: any[]) {
    if (WRAPPED_OPS.has(this.op) && !this.__legacyChecked && appliesTo(this)) {
      this.__legacyChecked = true; // exec can be invoked twice (e.g. query.then after exec) — only prepare once
      try {
        await prepare(this);
      } catch (err: any) {
        // Legacy trouble must never fail a request that primary can answer on its own
        console.warn(`⚠️ [LegacyFallback] ${this.model?.modelName}.${this.op} skipped legacy: ${err?.message || err}`);
      }
    }
    return originalExec.apply(this, args);
  };

  console.info('✅ [DB] Legacy read-through enabled (copy-on-read: %s)', COPY_ON_READ);
};
