import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let primary: MongoMemoryServer, legacy: MongoMemoryServer;
let legacyConn: mongoose.Connection;
let Msg: mongoose.Model<any>, Person: mongoose.Model<any>;
const oldUserId = new mongoose.Types.ObjectId();

const rawPrimary = (c: string) => (mongoose.connection.db as any).collection(c);
const rawLegacy = (c: string) => (legacyConn.db as any).collection(c);

beforeAll(async () => {
  primary = await MongoMemoryServer.create();
  legacy = await MongoMemoryServer.create();
  process.env.MONGODB_URI = primary.getUri('newdb');
  process.env.MONGODB_URI_LEGACY = legacy.getUri('olddb');

  // seed legacy directly
  legacyConn = await mongoose.createConnection(process.env.MONGODB_URI_LEGACY).asPromise();
  await rawLegacy('people').insertOne({ _id: oldUserId, name: 'Old Ada' });
  await rawLegacy('msgs').insertMany(
    [1, 2, 3].map(n => ({ _id: new mongoose.Types.ObjectId(), chat: 'c1', n, text: `old${n}`, sender: oldUserId }))
  );

  const { connectDatabases } = await import('../db/connections');
  await connectDatabases();
  Person = mongoose.model('Person', new mongoose.Schema({ name: String }), 'people');
  Msg = mongoose.model(
    'Msg',
    new mongoose.Schema({ chat: String, n: Number, text: String, sender: { type: mongoose.Schema.Types.ObjectId, ref: 'Person' } }),
    'msgs'
  );
  await Msg.create({ chat: 'c1', n: 4, text: 'new4', sender: oldUserId });
}, 120000);

afterAll(async () => {
  await legacyConn?.close();
  await mongoose.disconnect();
  await primary?.stop();
  await legacy?.stop();
});

describe('legacy federation (no copying)', () => {
  it('merges history across both clusters, sorted and paginated', async () => {
    const page = await Msg.find({ chat: 'c1' }).sort({ n: 1 }).skip(1).limit(2).lean();
    expect(page.map(d => d.n)).toEqual([2, 3]);
    const all = await Msg.find({ chat: 'c1' }).sort({ n: -1 });
    expect(all.map(d => d.n)).toEqual([4, 3, 2, 1]);
  });

  it('reads legacy docs without copying them into primary', async () => {
    expect((await Msg.findOne({ text: 'old1' }))?.n).toBe(1);
    expect(await Msg.countDocuments({ chat: 'c1' })).toBe(4);
    expect(await rawPrimary('msgs').countDocuments()).toBe(1);
    expect(await rawPrimary('people').countDocuments()).toBe(0);
  });

  it('populates refs that live in the other cluster', async () => {
    const fresh = await Msg.findOne({ n: 4 }).populate('sender');
    expect(fresh?.sender?.name).toBe('Old Ada');
    const old = await Msg.find({ n: 1 }).populate('sender').lean();
    expect((old[0].sender as any).name).toBe('Old Ada');
  });

  it('edits old records in place in legacy, never in primary', async () => {
    await Msg.updateOne({ text: 'old2' }, { $set: { text: 'edited' } });
    expect((await rawLegacy('msgs').findOne({ n: 2 }))?.text).toBe('edited');
    expect(await rawPrimary('msgs').countDocuments({ n: 2 })).toBe(0);

    const person = await Person.findById(oldUserId);
    person!.name = 'Ada Renamed';
    await person!.save();
    expect((await rawLegacy('people').findOne({ _id: oldUserId }))?.name).toBe('Ada Renamed');
    expect(await rawPrimary('people').countDocuments()).toBe(0);
  });

  it('sends new data (create and no-match upserts) to primary only', async () => {
    await Msg.create({ chat: 'c2', n: 10, text: 'brand new' });
    await Msg.updateOne({ n: 11 }, { $set: { chat: 'c2', text: 'upserted' } }, { upsert: true });
    expect(await rawPrimary('msgs').countDocuments({ chat: 'c2' })).toBe(2);
    expect(await rawLegacy('msgs').countDocuments({ chat: 'c2' })).toBe(0);
  });

  it('updateMany / distinct / aggregate span both clusters', async () => {
    const r: any = await Msg.updateMany({ chat: 'c1' }, { $set: { flagged: true } }, { strict: false });
    expect(r.matchedCount).toBe(4);
    expect((await Msg.distinct('chat')).sort()).toEqual(['c1', 'c2']);
    const agg = await Msg.aggregate([{ $match: { chat: 'c1' } }, { $group: { _id: '$chat', count: { $sum: 1 } } }]);
    expect(agg).toEqual([{ _id: 'c1', count: 4 }]);
  });

  it('deletes old records from legacy', async () => {
    await Msg.deleteOne({ n: 3 });
    expect(await rawLegacy('msgs').countDocuments({ n: 3 })).toBe(0);
    expect(await Msg.findOne({ n: 3 })).toBeNull();
    expect((await Msg.find({ chat: 'c1' }).lean()).map(d => d.n).sort()).toEqual([1, 2, 4]);
  });
});
