import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let primary: MongoMemoryServer, legacy: MongoMemoryServer;
let Msg: mongoose.Model<any>;

beforeAll(async () => {
  primary = await MongoMemoryServer.create();
  legacy = await MongoMemoryServer.create();
  process.env.MONGODB_URI = primary.getUri('newdb');
  process.env.MONGODB_URI_LEGACY = legacy.getUri('olddb');

  // seed legacy directly
  const seed = await mongoose.createConnection(process.env.MONGODB_URI_LEGACY).asPromise();
  await seed.collection('msgs').insertMany(
    [1, 2, 3].map(n => ({ _id: new mongoose.Types.ObjectId(), chat: 'c1', n, text: `old${n}` }))
  );
  await seed.close();

  const { connectDatabases } = await import('../db/connections');
  await connectDatabases();
  Msg = mongoose.model('Msg', new mongoose.Schema({ chat: String, n: Number, text: String }), 'msgs');
  await Msg.create({ chat: 'c1', n: 4, text: 'new4' });
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await primary?.stop();
  await legacy?.stop();
});

describe('legacy read-through', () => {
  it('merges history across both clusters, sorted and paginated', async () => {
    const page = await Msg.find({ chat: 'c1' }).sort({ n: 1 }).skip(1).limit(2).lean();
    expect(page.map(d => d.n)).toEqual([2, 3]);
    const all = await Msg.find({ chat: 'c1' }).sort({ n: 1 }).lean();
    expect(all.map(d => d.n)).toEqual([1, 2, 3, 4]);
  });

  it('findOne copies a legacy doc into primary', async () => {
    const doc = await Msg.findOne({ text: 'old1' });
    expect(doc?.n).toBe(1);
    const inPrimary = await (mongoose.connection.db as any).collection('msgs').countDocuments({ text: 'old1' });
    expect(inPrimary).toBe(1);
  });

  it('updates promote then write to primary only; legacy is untouched', async () => {
    await Msg.updateOne({ text: 'old2' }, { $set: { text: 'edited' } });
    expect((await Msg.findOne({ n: 2 }))?.text).toBe('edited');
    const legacyConn = await mongoose.createConnection(process.env.MONGODB_URI_LEGACY!).asPromise();
    expect((await legacyConn.collection('msgs').findOne({ n: 2 }))?.text).toBe('old2');
    await legacyConn.close();
  });

  it('deleted legacy docs do not resurrect', async () => {
    await Msg.deleteOne({ n: 3 });
    expect(await Msg.findOne({ n: 3 })).toBeNull();
    expect((await Msg.find({ chat: 'c1' }).lean()).map(d => d.n).sort()).toEqual([1, 2, 4]);
  });
});
