import mongoose from 'mongoose';
import type { mongo } from 'mongoose';
type Document = mongo.BSON.Document;
import { getLegacyConnection } from './connections';

/**
 * Federated reads/writes across the PRIMARY (new) and LEGACY (old) clusters. Nothing is ever copied.
 *
 * Wraps `Query.prototype.exec` and `Aggregate.prototype.exec`, so existing `Model.*` call sites work unchanged.
 *
 *  find                 → run on both, merge (primary wins on duplicate _id), re-sort, then apply skip/limit
 *  findOne              → primary first; legacy if primary has no match (both + compare when a sort is given)
 *  countDocuments / estimatedDocumentCount → sum of both
 *  distinct             → union of both
 *  updateOne / replaceOne / findOneAndUpdate / findOneAndReplace / deleteOne / findOneAndDelete
 *                       → applied in whichever cluster holds the matching doc (primary checked first);
 *                         no match anywhere → primary (so upserts create NEW data in primary)
 *  updateMany / deleteMany → applied in both clusters (upsert only in primary)
 *  aggregate            → run on both; a trailing `$group` is re-combined by _id, otherwise results are concatenated
 *  new docs (create / save of a new doc) → primary only
 *  docs returned from legacy are legacy-model instances, so `doc.save()` / `doc.deleteOne()` write back to legacy
 *
 * Known gaps: `bulkWrite`, `insertMany` (primary only, which is correct for new data), `Query.cursor()`,
 * change streams, and aggregates whose result can't be merged after a trailing `$group` (e.g. `$sort`/`$limit`
 * after the group) — those are concatenated, so a global sort/limit across both clusters is not guaranteed.
 */

const READ_TIMEOUT_MS = parseInt(process.env.LEGACY_READ_TIMEOUT_MS || '3000', 10);
const skipModels = new Set(
  (process.env.LEGACY_SKIP_MODELS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);

type AnyQuery = any;
type Model = mongoose.Model<any>;

const SINGLE_WRITE_OPS = new Set([
  'updateOne',
  'replaceOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'deleteOne',
  'findOneAndDelete',
  'findOneAndRemove',
]);
const WRAPPED_OPS = new Set([
  'find',
  'findOne',
  'countDocuments',
  'estimatedDocumentCount',
  'distinct',
  'updateMany',
  'deleteMany',
  ...SINGLE_WRITE_OPS,
]);

// ─── helpers ────────────────────────────────────────────────────────────────

const withTimeout = (p: Promise<any>): Promise<any> =>
  Promise.race([
    p,
    new Promise<any>((_, reject) => setTimeout(() => reject(new Error('legacy read timeout')), READ_TIMEOUT_MS)),
  ]);

/** Same model (same schema, hooks, collection name) bound to the legacy connection. */
const legacyModelFor = (model: Model): Model | null => {
  const conn = getLegacyConnection();
  if (!conn) return null;
  return (conn.models[model.modelName] as Model) || conn.model(model.modelName, model.schema, model.collection.collectionName);
};

const isPrimaryModel = (model: Model | undefined): model is Model =>
  !!model && model.db === mongoose.connection && !skipModels.has(model.modelName);

/** Clone of `q` pointed at another model's collection. Never carries a session (it belongs to the primary client). */
const retarget = (q: AnyQuery, target: Model, opts: { stripPopulate?: boolean } = {}): AnyQuery => {
  const c = q.clone();
  c.model = target;
  c.schema = target.schema;
  c.mongooseCollection = target.collection;
  c.collection(target.collection);
  c._mongooseOptions = { ...q._mongooseOptions };
  if (opts.stripPopulate) delete c._mongooseOptions.populate;
  delete c.options.session;
  c.__legacyChecked = true;
  return c;
};

const castedFilter = (q: AnyQuery): Document | null => {
  try {
    return q.cast(q.model, { ...q._conditions });
  } catch {
    return null;
  }
};

const rawHas = async (model: Model, filter: Document): Promise<boolean> =>
  !!(await (model.collection as any).findOne(filter, { projection: { _id: 1 } }));

const idKey = (v: any): string => (v && typeof v === 'object' && typeof v.toHexString === 'function' ? v.toHexString() : JSON.stringify(v));

const getPath = (doc: any, path: string): any => {
  if (doc && typeof doc.get === 'function' && doc.$__) return doc.get(path);
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
};

const cmp = (a: any, b: any): number => {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() - new Date(b).getTime();
  if (typeof a?.toHexString === 'function') a = a.toHexString();
  if (typeof b?.toHexString === 'function') b = b.toHexString();
  return a < b ? -1 : a > b ? 1 : 0;
};

const sorter = (sort: any) => {
  const keys = sort && typeof sort === 'object' ? Object.entries(sort).filter(([, d]) => typeof d === 'number') : [];
  if (!keys.length) return null;
  return (x: any, y: any) => {
    for (const [path, dir] of keys) {
      const r = cmp(getPath(x, path), getPath(y, path));
      if (r !== 0) return r * (dir as number);
    }
    return 0;
  };
};

/** Run populate (as declared on the original query) over docs that came back from legacy. */
const populateLegacy = async (q: AnyQuery, docs: any[]): Promise<void> => {
  const pop = q._mongooseOptions?.populate;
  if (!pop || !docs.length) return;
  const lean = !!q._mongooseOptions?.lean;
  const opts = Object.values(pop).map((p: any) => ({ ...p, ...(lean ? { options: { ...(p.options || {}), lean: true } } : {}) }));
  // Primary model: ref lookups go through the wrapped find, so refs resolve from either cluster
  await (q.model as Model).populate(docs, opts as any);
};

// ─── per-op handlers ────────────────────────────────────────────────────────

const runFind = async (q: AnyQuery, lm: Model, originalExec: Function) => {
  const skip = q.options.skip || 0;
  const limit = q.options.limit;
  const window = typeof limit === 'number' && limit > 0 ? skip + limit : undefined;

  const pq = q.clone();
  pq.__legacyChecked = true;
  pq.skip(0);
  if (window) pq.limit(window);

  const lq = retarget(q, lm, { stripPopulate: true });
  lq.skip(0);
  if (window) lq.limit(window);

  const [primaryDocs, legacyDocs] = await Promise.all([
    originalExec.call(pq),
    withTimeout(lq.exec()).catch((err: any) => {
      console.warn(`⚠️ [Legacy] ${q.model.modelName}.find served from primary only: ${err?.message || err}`);
      return [];
    }),
  ]);
  if (!legacyDocs.length) return skip ? primaryDocs.slice(skip) : primaryDocs;

  const seen = new Set(primaryDocs.map((d: any) => idKey(d._id)));
  const extra = legacyDocs.filter((d: any) => !seen.has(idKey(d._id)));
  await populateLegacy(q, extra);

  const merged = [...extra, ...primaryDocs];
  const by = sorter(q.options.sort);
  if (by) merged.sort(by);
  return merged.slice(skip, window);
};

const runFindOne = async (q: AnyQuery, lm: Model, originalExec: Function) => {
  const sorted = !!sorter(q.options.sort);
  const pq = q.clone();
  pq.__legacyChecked = true;
  const primaryDoc = await originalExec.call(pq);
  if (primaryDoc && !sorted) return primaryDoc;

  const legacyDoc = await withTimeout(retarget(q, lm, { stripPopulate: true }).exec()).catch((err: any) => {
    console.warn(`⚠️ [Legacy] ${q.model.modelName}.findOne served from primary only: ${err?.message || err}`);
    return null;
  });
  if (!legacyDoc) return primaryDoc;
  if (primaryDoc && sorter(q.options.sort)!(primaryDoc, legacyDoc) <= 0) return primaryDoc;
  await populateLegacy(q, [legacyDoc]);
  return legacyDoc;
};

const runCount = async (q: AnyQuery, lm: Model, originalExec: Function) => {
  const [p, l] = await Promise.all([
    originalExec.call(q),
    withTimeout(retarget(q, lm).exec()).catch(() => 0),
  ]);
  return (p || 0) + (l || 0);
};

const runDistinct = async (q: AnyQuery, lm: Model, originalExec: Function) => {
  const [p, l] = await Promise.all([
    originalExec.call(q),
    withTimeout(retarget(q, lm).exec()).catch(() => []),
  ]);
  const out = new Map<string, any>();
  for (const v of [...(p || []), ...(l || [])]) if (!out.has(idKey(v))) out.set(idKey(v), v);
  return [...out.values()];
};

const runSingleWrite = async (q: AnyQuery, lm: Model, originalExec: Function) => {
  const filter = castedFilter(q);
  if (filter && !(await rawHas(q.model, filter)) && (await rawHas(lm, filter))) {
    return retarget(q, lm).exec(); // old record → edit it where it lives
  }
  return originalExec.call(q); // primary record, or new data (upsert)
};

const runMany = async (q: AnyQuery, lm: Model, originalExec: Function) => {
  const lq = retarget(q, lm);
  lq.setOptions({ upsert: false });
  const l: any = await lq.exec();
  if (q.op === 'updateMany' && l?.matchedCount > 0) q.setOptions({ upsert: false }); // matched in legacy, don't duplicate
  const p: any = await originalExec.call(q);
  if (q.op === 'deleteMany') return { ...p, deletedCount: (p?.deletedCount || 0) + (l?.deletedCount || 0) };
  return {
    ...p,
    matchedCount: (p?.matchedCount || 0) + (l?.matchedCount || 0),
    modifiedCount: (p?.modifiedCount || 0) + (l?.modifiedCount || 0),
  };
};

// ─── aggregate ──────────────────────────────────────────────────────────────

const MERGEABLE_ACC = new Set(['$sum', '$min', '$max', '$push', '$addToSet', '$first', '$last']);

const mergeGrouped = (rows: any[], group: Record<string, any>): any[] | null => {
  const accs: Record<string, string> = {};
  for (const [field, spec] of Object.entries(group)) {
    if (field === '_id') continue;
    const op = spec && typeof spec === 'object' ? Object.keys(spec)[0] : '';
    if (!MERGEABLE_ACC.has(op)) return null;
    accs[field] = op;
  }
  const out = new Map<string, any>();
  for (const row of rows) {
    const k = idKey(row._id);
    const cur = out.get(k);
    if (!cur) {
      out.set(k, { ...row });
      continue;
    }
    for (const [f, op] of Object.entries(accs)) {
      const a = cur[f];
      const b = row[f];
      if (op === '$sum') cur[f] = (a || 0) + (b || 0);
      else if (op === '$min') cur[f] = cmp(a, b) <= 0 ? a : b;
      else if (op === '$max') cur[f] = cmp(a, b) >= 0 ? a : b;
      else if (op === '$push') cur[f] = [...(a || []), ...(b || [])];
      else if (op === '$addToSet') {
        const s = new Map([...(a || []), ...(b || [])].map((v: any) => [idKey(v), v]));
        cur[f] = [...s.values()];
      }
      // $first/$last: keep whichever we saw first (primary order is not meaningful across clusters)
    }
  }
  return [...out.values()];
};

const installAggregate = () => {
  const proto = (mongoose as any).Aggregate.prototype;
  const originalExec = proto.exec;
  proto.exec = async function (this: any, ...args: any[]) {
    const model: Model | undefined = this._model;
    const pipeline: any[] = this.pipeline();
    const writes = pipeline.some(s => s.$out || s.$merge);
    const lm = !this.__legacyChecked && !writes && isPrimaryModel(model) ? legacyModelFor(model) : null;
    if (!lm || !model) return originalExec.apply(this, args);

    const legacyAgg: any = lm.aggregate(pipeline);
    const { session, ...options } = this.options || {};
    legacyAgg.options = { ...options };
    legacyAgg.__legacyChecked = true;

    const [p, l] = await Promise.all([
      originalExec.apply(this, args),
      withTimeout(legacyAgg.exec()).catch((err: any) => {
        console.warn(`⚠️ [Legacy] ${model.modelName}.aggregate served from primary only: ${err?.message || err}`);
        return [];
      }),
    ]);
    if (!l.length) return p;
    const last = pipeline[pipeline.length - 1];
    return (last?.$group && mergeGrouped([...p, ...l], last.$group)) || [...p, ...l];
  };
};

// ─── install ────────────────────────────────────────────────────────────────

let installed = false;

export const installLegacyFallback = (): void => {
  if (installed) return;
  installed = true;

  const handlers: Record<string, Function> = {
    find: runFind,
    findOne: runFindOne,
    countDocuments: runCount,
    estimatedDocumentCount: runCount,
    distinct: runDistinct,
    updateMany: runMany,
    deleteMany: runMany,
  };
  for (const op of SINGLE_WRITE_OPS) handlers[op] = runSingleWrite;

  const originalExec = (mongoose.Query.prototype as any).exec;
  (mongoose.Query.prototype as any).exec = async function (this: AnyQuery, ...args: any[]) {
    if (this.__legacyChecked || !WRAPPED_OPS.has(this.op) || !isPrimaryModel(this.model)) {
      return originalExec.apply(this, args);
    }
    this.__legacyChecked = true; // exec can be invoked twice (e.g. query.then after exec)
    const lm = legacyModelFor(this.model);
    if (!lm) return originalExec.apply(this, args); // legacy disabled or down → primary only
    return handlers[this.op](this, lm, originalExec);
  };

  installAggregate();
  console.info('✅ [DB] Legacy federation enabled (reads merge both clusters; nothing is copied)');
};
