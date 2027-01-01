/**
 * Locks everything that was saved before the server lock existed: text in both databases, files,
 * and the text kept in the search index.
 *
 *   npx ts-node scripts/lock-old-data.ts            counts only, changes nothing
 *   npx ts-node scripts/lock-old-data.ts --apply    locks
 *   ... --only=text,files,search                    only some of it
 *
 * Needs DATA_KEYS, and the old ENCRYPTION_KEY / JWT_KEY (or OLD_DATA_SECRETS) to open older locked text.
 *
 * Safe to stop and run again: what is already locked is skipped. Every item is opened and compared
 * with the original before it replaces it, and only replaces it if nobody changed it meanwhile.
 * Original files are NOT deleted. They are listed in the `oldfilecopies` collection of the main
 * database, and stay readable in storage until someone deletes them.
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import mongoose from 'mongoose';
import { connectPrimary, connectLegacy, getLegacyDb, isLegacyEnabled } from '../db/connections';
import { lockedPathsOf, mapLocked } from '../db/lockedFields';
import { assertDataKeys, isLocked, isLockedV1, lockValue, unlockStrict, unlockV1 } from '../utils/encryption';
import { isLockedPath, isStorageUrl } from '../utils/fileLock';

const { EJSON } = mongoose.mongo.BSON;
type Db = mongoose.mongo.Db;
type Count = Record<'locked' | 'alreadyLocked' | 'changedMeanwhile' | 'failed', number>;
type Options = { apply?: boolean; only?: string[]; batch?: number; log?: (line: string) => void };

const COPIES = 'oldfilecopies';
/** Where files are pointed at: [model, field]. */
const FILE_FIELDS: [string, string][] = [
  ['Message', 'mediaUrl'], ['Story', 'mediaUrl'], ['WorkspaceFile', 'fileUrl'], ['WorkspaceFile', 'fileKey'],
  ['Meeting', 'recordingKey'], ['Meeting', 'filesShared.fileUrl'],
];
const newCount = (): Count => ({ locked: 0, alreadyLocked: 0, changedMeanwhile: 0, failed: 0 });
const same = (a: any, b: any) => a === b || EJSON.stringify(a) === EJSON.stringify(b);

/** The value, locked with today's key. Throws unless the result opens to exactly the same value. */
export const relock = (value: any, label: string): any => {
  if (value === null || value === undefined || value === '') return value;
  if (isLocked(value)) { unlockStrict(value, label); return value; }
  const plain = isLockedV1(value) ? unlockV1(value) : value;
  if (plain === null) throw new Error('no key opens this older text (see OLD_DATA_SECRETS)');
  const locked = lockValue(plain, label);
  if (plain !== '' && !same(unlockStrict(locked as string, label), plain)) throw new Error('the locked copy did not open to the same value');
  return locked;
};

/** Every record, in small batches, with only the fields we need. */
async function* records(db: Db, name: string, fields: string[], batch: number) {
  const projection = Object.fromEntries(fields.map(f => [f, 1]));
  const filter = { $or: fields.map(f => ({ [f]: { $exists: true } })) };
  for (let last: any; ;) {
    const docs = await db.collection(name).find(last === undefined ? filter : { $and: [{ _id: { $gt: last } }, filter] }, { projection })
      .sort({ _id: 1 }).limit(batch).toArray();
    yield* docs;
    if (docs.length < batch) return;
    last = docs[docs.length - 1]._id;
  }
}

/** Swap top-level fields, but only if they still hold what we read. */
const swap = async (db: Db, name: string, doc: any, changes: Record<string, any>): Promise<boolean> => {
  const filter: any = { _id: doc._id };
  for (const field of Object.keys(changes)) filter[field] = { $eq: doc[field] };
  return (await db.collection(name).updateOne(filter, { $set: changes })).matchedCount === 1;
};

const lockText = async (db: Db, model: mongoose.Model<any>, o: Required<Options>): Promise<Count> => {
  const paths = lockedPathsOf(model.schema), count = newCount(), name = model.collection.collectionName;
  const fields = [...new Set(paths.map(p => p.split('.')[0]))];
  for await (const doc of records(db, name, fields, o.batch)) {
    const changes: Record<string, any> = {};
    let broken = false;
    for (const field of fields) {
      if (doc[field] === undefined) continue;
      try {
        // A broken value keeps only its own field from being locked, not the rest of the record.
        const locked = mapLocked(doc[field], field, paths, model.modelName, relock);
        if (!same(locked, doc[field])) changes[field] = locked;
      } catch (err: any) {
        broken = true;
        o.log(`  ! ${name} ${doc._id} ${field}: ${err?.message}`);
      }
    }
    if (broken) count.failed++;
    if (!Object.keys(changes).length) { if (!broken) count.alreadyLocked++; continue; }
    if (!o.apply || await swap(db, name, doc, changes)) count.locked++;
    else count.changedMeanwhile++;
  }
  return count;
};

/** Text indexes keep readable words of locked fields, and can't find anything in them any more. */
const dropTextIndexes = async (db: Db, model: mongoose.Model<any>, o: Required<Options>) => {
  const name = model.collection.collectionName;
  const indexes = await db.collection(name).indexes().catch((err: any) => { if (err?.codeName === 'NamespaceNotFound') return []; throw err; });
  for (const index of indexes.filter((i: any) => i.key?._fts)) {
    o.log(`  ${name}: text index "${index.name}" holds readable words${o.apply ? ', removed' : ''}`);
    if (o.apply) await db.collection(name).dropIndex(index.name!);
  }
};

const lockFiles = async (main: Db, db: Db, models: Map<string, mongoose.Model<any>>, o: Required<Options>, counted: Set<string>): Promise<Count> => {
  const { makeLockedCopy, resolveBucketForKey, isPublicPicture } = await import('../utils/filebase');
  const count = newCount();

  /** What should be stored instead of this pointer, or null to leave it alone. */
  const lockedPointer = async (pointer: string): Promise<string | null> => {
    if (/^https?:/.test(pointer) ? !isStorageUrl(pointer) : /^\/?uploads\//.test(pointer)) return null;
    const { bucket, key } = await resolveBucketForKey(pointer);
    if (!key || isPublicPicture(key)) return null;
    if (isLockedPath(key)) { count.alreadyLocked++; return null; }
    const id = `${bucket}/${key}`;
    if (!o.apply) { if (!counted.has(id)) { counted.add(id); count.locked++; } return null; }
    let copy: any = await main.collection(COPIES).findOne({ _id: id as any });
    if (!copy) {
      const made = await makeLockedCopy(pointer);
      copy = { _id: id, ...made, lockedAt: new Date() };
      await main.collection(COPIES).insertOne(copy);
      count.locked++;
    }
    // Keep the style of the old pointer: full address, "bucket/path", or just the path.
    if (/^https?:/.test(pointer)) return copy.url;
    return pointer.startsWith(`${bucket}/`) ? `${copy.bucket}/${copy.key}` : copy.key;
  };

  for (const [modelName, field] of FILE_FIELDS) {
    const name = models.get(modelName)!.collection.collectionName, [top, inner] = field.split('.');
    for await (const doc of records(db, name, [top], o.batch)) {
      try {
        let next = doc[top];
        if (inner) {
          if (!Array.isArray(next)) continue;
          next = await Promise.all(next.map(async (item: any) => {
            const to = typeof item?.[inner] === 'string' && item[inner] ? await lockedPointer(item[inner]) : null;
            return to ? { ...item, [inner]: to } : item;
          }));
        } else next = (typeof next === 'string' && next && await lockedPointer(next)) || next;
        if (o.apply && !same(next, doc[top]) && !await swap(db, name, doc, { [top]: next })) count.changedMeanwhile++;
      } catch (err: any) {
        count.failed++;
        o.log(`  ! ${name} ${doc._id} ${field}: ${err?.name === 'NotFound' ? 'the file is not in storage any more' : err?.message}`);
      }
    }
  }
  return count;
};

const lockSearchIndex = async (o: Required<Options>): Promise<Count | null> => {
  const { getIndex, hasPinecone, TEXT_FIELDS } = await import('../utils/pinecone');
  if (!hasPinecone()) return null;
  const count = newCount();
  const { namespaces = {} } = await getIndex()!.describeIndexStats();
  for (const namespace of Object.keys(namespaces)) {
    // The default namespace is reported as "" or "__default__"
    const index = getIndex(namespace === '__default__' ? undefined : namespace || undefined)!;
    let paginationToken: string | undefined;
    do {
      const page = await index.listPaginated({ limit: Math.min(o.batch, 100), paginationToken });
      const ids = (page.vectors || []).map(v => v.id!).filter(Boolean);
      const found = ids.length ? (await index.fetch({ ids })).records : {};
      for (const [id, record] of Object.entries(found)) {
        try {
          const before: any = record.metadata || {}, changes: any = {};
          for (const f of TEXT_FIELDS) if (before[f]) { const to = relock(before[f], `Vector.${f}`); if (to !== before[f]) changes[f] = to; }
          if (!Object.keys(changes).length) { count.alreadyLocked++; continue; }
          if (o.apply) await index.update({ id, metadata: changes });
          count.locked++;
        } catch (err: any) { count.failed++; o.log(`  ! search index ${id}: ${err?.message}`); }
      }
      paginationToken = page.pagination?.next;
    } while (paginationToken);
  }
  return count;
};

const loadModels = async (): Promise<Map<string, mongoose.Model<any>>> => {
  // Importing a model must not create collections or indexes: a count-only run changes nothing.
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  const dir = path.join(__dirname, '../models');
  for (const file of fs.readdirSync(dir)) if (/\.(ts|js)$/.test(file) && !file.endsWith('.d.ts')) await import(path.join(dir, file));
  return new Map(mongoose.modelNames().map(name => [name, mongoose.model(name)]));
};

export const lockOldData = async (options: Options = {}): Promise<Record<string, Count>> => {
  const o: Required<Options> = { apply: false, only: ['text', 'files', 'search'], batch: 100, log: console.log, ...options };
  assertDataKeys();
  const models = await loadModels();
  await connectPrimary();
  await connectLegacy();
  const main = mongoose.connection.db as unknown as Db, legacy = getLegacyDb();
  if (isLegacyEnabled() && !legacy) throw new Error('The old database is set up but could not be reached. Nothing was changed.');
  const databases: [string, Db][] = [['main', main], ...(legacy ? [['old', legacy] as [string, Db]] : [])];
  const totals: Record<string, Count> = {};
  const report = (what: string, c: Count) => {
    totals[what] = c;
    if (Object.values(c).some(Boolean)) {
      o.log(`${what}: ${c.locked} ${o.apply ? 'locked' : 'to lock'}, ${c.alreadyLocked} already locked, ${c.changedMeanwhile} changed meanwhile, ${c.failed} failed`);
    }
  };
  const counted = new Set<string>();
  for (const [label, db] of databases) {
    o.log(`\n${label} database "${db.databaseName}"${o.apply ? '' : ' (counting only, nothing is changed)'}`);
    if (o.only.includes('text')) {
      for (const model of models.values()) {
        if (!lockedPathsOf(model.schema).length) continue;
        report(`${label} ${model.collection.collectionName}`, await lockText(db, model, o));
        await dropTextIndexes(db, model, o);
      }
    }
    if (o.only.includes('files')) report(`${label} files`, await lockFiles(main, db, models, o, counted));
  }
  if (o.only.includes('search')) {
    const count = await lockSearchIndex(o);
    if (count) report('search index', count);
  }
  return totals;
};

if (require.main === module) {
  const unknown = process.argv.slice(2).filter(a => a !== '--apply' && !/^--only=(text|files|search)(,(text|files|search))*$/.test(a));
  if (unknown.length) { console.error(`Unknown option: ${unknown.join(' ')}`); process.exit(1); }
  const only = process.argv.find(a => a.startsWith('--only='))?.slice(7).split(',');
  lockOldData({ apply: process.argv.includes('--apply'), ...(only && { only }) })
    .then(totals => {
      const left = Object.values(totals).reduce((n, c) => n + c.failed + c.changedMeanwhile, 0);
      console.log(left ? `\n${left} item(s) still need attention. Run it again; the ones marked ! need a closer look.` : '\nDone.');
      process.exit(left ? 2 : 0);
    })
    .catch(err => { console.error(`\nStopped: ${err?.message}`); process.exit(1); });
}
