import mongoose from 'mongoose';
import { lockValue, unlockValue } from '../utils/encryption';

/**
 * Locks chosen fields of a model in the database (see ../utils/encryption for the lock itself).
 *
 *   MessageSchema.plugin(lockFields, { paths: ['content', 'edit_history.content'] });
 *
 * It wraps the model's collection, the last step before MongoDB, so create, save, every kind of
 * update, lean reads, populate and the legacy cluster are all covered and controllers just see
 * normal text. Not unlocked: aggregate() results and queries made straight on the driver.
 *
 * MongoDB can't search locked fields. A filter that tries throws, rather than quietly finding
 * nothing; load the documents and filter them here instead (see ../utils/lockedSearch).
 */

const WRAPPED = Symbol('lockedFields');
const EMPTY_CHECKS = new Set(['$exists', '$type', '$size']);
const isEmpty = (v: any) => v === null || v === undefined || v === '';
const isPlain = (v: any) => !!v && typeof v === 'object' && !v._bsontype && !(v instanceof Date) && !(v instanceof RegExp) && !Buffer.isBuffer(v);
/** 'edit_history.3.content' and 'edit_history.$[].content' are both 'edit_history.content'. */
const normal = (path: string) => path.split('.').filter(p => !/^(\d+|\$(\[.*\])?)$/.test(p)).join('.');
/** Mongoose documents and arrays, as the plain values the driver would store. */
const toStored = (v: any) => (v && typeof v === 'object' && !v._bsontype && typeof v.toBSON === 'function' ? v.toBSON() : v);

/** Copy `input` with every locked field below `path` changed by `fn`. The original is never touched. */
export const mapLocked = (input: any, path: string, paths: string[], modelName: string, fn: (v: any, label: string) => any): any => {
  const node = toStored(input);
  if (Array.isArray(node)) return node.map(item => mapLocked(item, path, paths, modelName, fn));
  if (paths.includes(path)) return fn(node, `${modelName}.${path}`);
  if (!(path === '' || paths.some(p => p.startsWith(`${path}.`))) || !isPlain(node)) return node;
  const copy: any = { ...node };
  for (const key of Object.keys(copy)) copy[key] = mapLocked(copy[key], path ? `${path}.${key}` : key, paths, modelName, fn);
  return copy;
};

/** The locked fields of a model, or none. */
export const lockedPathsOf = (schema: mongoose.Schema): string[] =>
  ((schema as any).plugins as any[]).find(p => p.fn === lockFields)?.opts.paths ?? [];

export const lockFields = (schema: mongoose.Schema, { paths }: { paths: string[] }): void => {
  const locked = new Set(paths);
  const above = (path: string) => path === '' || paths.some(p => p.startsWith(`${path}.`));
  const inside = (path: string) => paths.some(p => path.startsWith(`${p}.`));

  schema.on('init', (model: mongoose.Model<any>) => wrapCollection(model));

  const wrapCollection = (model: mongoose.Model<any>) => {
    const collection: any = model.collection;
    if (!collection || collection[WRAPPED]) return;
    collection[WRAPPED] = true;
    const fail = (what: string): never => {
      throw new Error(`${model.modelName}: ${what}. The field is locked in the database.`);
    };

    const walk = (input: any, path: string, fn: (v: any, label: string) => any) => mapLocked(input, path, paths, model.modelName, fn);
    const lock = (doc: any) => walk(doc, '', lockValue);
    const unlock = (doc: any) => (doc ? walk(doc, '', unlockValue) : doc);

    const lockUpdate = (input: any): any => {
      const update = toStored(input);
      if (Array.isArray(update)) {
        if (paths.some(p => JSON.stringify(update).includes(`"${p.split('.')[0]}"`))) fail('pipeline updates are not supported');
        return update;
      }
      const out: any = {};
      for (const [op, changes] of Object.entries<any>(update || {})) {
        if (!op.startsWith('$')) { out[op] = walk(changes, normal(op), lockValue); continue; }
        out[op] = {};
        for (const [rawPath, value] of Object.entries<any>(toStored(changes) || {})) {
          const path = normal(rawPath);
          const touches = locked.has(path) || (path !== '' && above(path));
          if (inside(path)) fail(`can't change part of "${path}"`);
          if (!touches || op === '$unset') out[op][rawPath] = value;
          else if (op === '$set' || op === '$setOnInsert') out[op][rawPath] = walk(value, path, lockValue);
          else if (op === '$push' && value && typeof value === 'object' && '$each' in value) {
            out[op][rawPath] = { ...value, $each: walk(value.$each, path, lockValue) };
          } else if (op === '$push') out[op][rawPath] = walk(value, path, lockValue);
          else if (op === '$pull' && !locked.has(path)) { checkFilter(value, path); out[op][rawPath] = value; }
          else fail(`${op} can't be used on "${path}"`);
        }
      }
      return out;
    };

    const checkFilter = (filter: any, prefix = ''): void => {
      if (!isPlain(filter)) return;
      for (const [key, value] of Object.entries<any>(filter)) {
        if (key === '$text') fail("can't use $text");
        if (key.startsWith('$')) { (Array.isArray(value) ? value : [value]).forEach(v => checkFilter(v, prefix)); continue; }
        const path = normal(prefix ? `${prefix}.${key}` : key);
        if (inside(path)) fail(`can't search "${path}"`);
        if (!locked.has(path)) { if (isPlain(value)) checkFilter(value, path); continue; }
        const onlyChecksEmpty = isEmpty(value) || (isPlain(value) && Object.entries<any>(value).every(([op, v]) =>
          EMPTY_CHECKS.has(op) || (['$eq', '$ne'].includes(op) && isEmpty(v)) || (['$in', '$nin'].includes(op) && v.every(isEmpty))));
        if (!onlyChecksEmpty) fail(`can't search "${path}"`);
      }
    };

    const wrap = (name: string, before: (args: any[]) => any[], after: (result: any) => any = r => r) => {
      const original = collection[name];
      collection[name] = function (this: any, ...args: any[]) {
        // Not connected yet: Mongoose waits, then calls this same method again with these arguments.
        if (this._shouldBufferCommands() && this.buffer) return original.apply(this, args);
        const result = original.apply(this, before(args));
        return typeof result?.then === 'function' ? result.then(after) : after(result);
      };
    };
    const filterOnly = (args: any[]) => { checkFilter(args[0]); return args; };
    const filterAndUpdate = ([filter, update, ...rest]: any[]) => { checkFilter(filter); return [filter, lockUpdate(update), ...rest]; };
    const filterAndDoc = ([filter, doc, ...rest]: any[]) => { checkFilter(filter); return [filter, lock(doc), ...rest]; };
    const unlockResult = (r: any) => (r && 'value' in r && 'lastErrorObject' in r ? { ...r, value: unlock(r.value) } : unlock(r));

    wrap('insertOne', ([doc, ...rest]) => [lock(doc), ...rest]);
    wrap('insertMany', ([docs, ...rest]) => [docs.map(lock), ...rest]);
    wrap('updateOne', filterAndUpdate);
    wrap('updateMany', filterAndUpdate);
    wrap('replaceOne', filterAndDoc);
    wrap('findOneAndUpdate', filterAndUpdate, unlockResult);
    wrap('findOneAndReplace', filterAndDoc, unlockResult);
    wrap('findOneAndDelete', filterOnly, unlockResult);
    wrap('findOne', filterOnly, unlock);
    wrap('find', filterOnly, cursor => cursor.map(unlock));
    for (const name of ['countDocuments', 'deleteOne', 'deleteMany']) wrap(name, filterOnly);
    wrap('distinct', ([key, filter, ...rest]) => {
      if (locked.has(normal(key)) || inside(key)) fail(`can't list "${key}"`);
      checkFilter(filter);
      return [key, filter, ...rest];
    });
    wrap('bulkWrite', ([ops, ...rest]) => [ops.map((op: any) => {
      const [[kind, spec]] = Object.entries<any>(op);
      if (spec.filter) checkFilter(spec.filter);
      return { [kind]: {
        ...spec,
        ...(spec.document && { document: lock(spec.document) }),
        ...(spec.replacement && { replacement: lock(spec.replacement) }),
        ...(spec.update && { update: lockUpdate(spec.update) }),
      } };
    }), ...rest]);
  };
};
