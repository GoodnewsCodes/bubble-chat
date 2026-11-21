/**
 * Opt-in copy of legacy-cluster collections into the primary cluster (resumable, size-capped).
 *   npx ts-node scripts/backfill-legacy.ts --models=User,Conversation --max-mb=200
 * Legacy is only read. Existing primary docs are never overwritten ($setOnInsert).
 */
import '../utils/envLoader';
import mongoose from 'mongoose';
import { connectDatabases, getLegacyDb } from '../db/connections';

const arg = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1];

(async () => {
  await connectDatabases();
  const legacy = getLegacyDb();
  if (!legacy) throw new Error('Legacy DB not connected (set MONGODB_URI_LEGACY)');

  // Import all models so mongoose.models is populated
  const fs = await import('fs');
  const path = await import('path');
  const dir = path.join(__dirname, '..', 'models');
  for (const f of fs.readdirSync(dir).filter(f => /\.(ts|js)$/.test(f))) await import(path.join(dir, f));

  const wanted = arg('models')?.split(',');
  const maxBytes = parseFloat(arg('max-mb') || '0') * 1024 * 1024;
  const names = wanted || ['User', 'Conversation', 'Meeting', ...Object.keys(mongoose.models)];
  const done = new Set<string>();
  let copiedBytes = 0;

  for (const name of names) {
    if (done.has(name) || !mongoose.models[name]) continue;
    done.add(name);
    const model = mongoose.models[name];
    const src = legacy.collection(model.collection.collectionName);
    const dst = (model.db as any).db.collection(model.collection.collectionName);
    const stateColl = (model.db as any).db.collection('legacy_backfill_state');
    const state = await stateColl.findOne({ _id: name });
    const filter: any = state?.lastId ? { _id: { $gt: state.lastId } } : {};
    const cursor = src.find(filter).sort({ _id: 1 });

    let batch: any[] = [];
    let n = 0;
    const flush = async () => {
      if (!batch.length) return;
      await dst.bulkWrite(
        batch.map(({ _id, ...rest }) => ({ updateOne: { filter: { _id }, update: { $setOnInsert: rest }, upsert: true } })),
        { ordered: false }
      );
      await stateColl.updateOne({ _id: name }, { $set: { lastId: batch[batch.length - 1]._id } }, { upsert: true });
      n += batch.length;
      batch = [];
    };

    let stop = false;
    for await (const doc of cursor) {
      copiedBytes += Buffer.byteLength(JSON.stringify(doc));
      if (maxBytes && copiedBytes > maxBytes) { stop = true; break; }
      batch.push(doc);
      if (batch.length >= 500) await flush();
    }
    await flush();
    console.log(`${name}: copied ${n} docs`);
    if (stop) {
      console.log(`Stopped: --max-mb cap of ${maxBytes / 1048576} MB reached (re-run to resume).`);
      break;
    }
  }
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
