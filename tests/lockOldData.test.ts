import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A pretend search index with one readable piece, one locked the old way, in two namespaces.
const vectors: Record<string, Record<string, any>> = {};
vi.mock('@pinecone-database/pinecone', () => ({
  Pinecone: class {
    space = '__default__';
    index() { return this; }
    namespace(name: string) { return Object.assign(new (this.constructor as any)(), { space: name }); }
    async describeIndexStats() { return { namespaces: Object.fromEntries(Object.keys(vectors).map(n => [n, {}])) }; }
    async listPaginated({ paginationToken }: any) {
      const ids = Object.keys(vectors[this.space]), at = Number(paginationToken || 0);
      return { vectors: ids.slice(at, at + 1).map(id => ({ id })), pagination: at + 1 < ids.length ? { next: String(at + 1) } : undefined };
    }
    async fetch({ ids }: any) { return { records: Object.fromEntries(ids.map((id: string) => [id, { id, metadata: vectors[this.space][id] }])) }; }
    async update({ id, metadata }: any) { Object.assign(vectors[this.space][id], metadata); }
  },
}));
vi.mock('../utils/redis', () => ({ default: { get: async () => null, incrby: async () => 1 }, getCache: async () => null, setCache: async () => {}, deleteCache: async () => {} }));

const v1 = (text: string, secret: string) => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(secret).digest(), iv);
  const body = c.update(text, 'utf8', 'hex') + c.final('hex');
  return `enc:v1:${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${body}`;
};

const store = new Map<string, Buffer>();
let uploads = 0, failAfter = Infinity;
const s3 = http.createServer((req, res) => {
  const key = decodeURIComponent(new URL(req.url!, 'http://x').pathname.slice(1));
  const body: Buffer[] = [];
  req.on('data', d => body.push(d)).on('end', () => {
    if (req.method === 'PUT') {
      if (++uploads > failAfter) { res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>'); return; }
      let data = Buffer.concat(body);
      if (/aws-chunked|STREAMING/.test(`${req.headers['content-encoding']} ${req.headers['x-amz-content-sha256']}`)) {
        const out: Buffer[] = [];
        for (let at = 0; ;) {
          const end = data.indexOf('\r\n', at), size = parseInt(data.subarray(at, end).toString(), 16);
          if (!size) break;
          out.push(data.subarray(end + 2, end + 2 + size)); at = end + 4 + size;
        }
        data = Buffer.concat(out);
      }
      store.set(key, data); res.writeHead(200, { ETag: '"x"' }).end(); return;
    }
    const file = store.get(key);
    if (!file) { res.writeHead(404).end(req.method === 'HEAD' ? undefined : '<Error><Code>NoSuchKey</Code></Error>'); return; }
    res.writeHead(200, { 'content-length': file.length, 'content-type': 'image/png' }).end(req.method === 'HEAD' ? undefined : file);
  });
});

let mongo: MongoMemoryServer, old: mongoose.mongo.MongoClient, lockOldData: any, filebase: any, models: any;
const lines: string[] = [];
const run = (o: any = {}) => lockOldData({ batch: 2, log: (l: string) => lines.push(l), ...o });
const main = () => mongoose.connection.db!;
const dump = async () => {
  const out: any = {};
  for (const [name, db] of [['main', main()], ['old', old.db('old')]] as any) for (const { name: c } of await db.listCollections().toArray()) out[`${name}.${c}`] = await db.collection(c).find().toArray();
  return JSON.stringify(out);
};
const url = (key: string) => `https://s3.filebase.com/b1/${key}`;
const id = () => new mongoose.Types.ObjectId();
const chunks = Array.from({ length: 5 }, (_, i) => ({ speakerName: 'Ada', text: i === 2 ? v1('giraffe two', 'older-secret') : `giraffe ${i}`, timestamp: new Date(i) }));

beforeAll(async () => {
  await new Promise<void>(done => s3.listen(0, '127.0.0.1', done));
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, {
    JWT_KEY: 'login-secret', OLD_DATA_SECRETS: 'older-secret', DATA_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}`, PINECONE_API_KEY: 'test',
    MONGODB_URI: mongo.getUri('main'), MONGODB_URI_LEGACY: mongo.getUri('old'), LEGACY_DB_NAME: 'old',
    S3_ENDPOINT: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`, FILEBASE_BUCKET: 'b1', FILEBASE_ACCESS_KEY: 'a', FILEBASE_SECRET_KEY: 'b',
  });
  old = await new mongoose.mongo.MongoClient(mongo.getUri()).connect();
  ({ lockOldData } = await import('../scripts/lock-old-data'));
  filebase = await import('../utils/filebase');
  await run({ only: [] });
  models = { Message: mongoose.model('Message'), Meeting: mongoose.model('Meeting'), Story: mongoose.model('Story') };
}, 120000);
afterAll(async () => { await mongoose.disconnect(); await old?.close(); await mongo?.stop(); s3.close(); });

const ids = { plain: id(), v1: id(), photo: id(), again: id(), lost: id(), broken: id(), meeting: id(), doc: id(), oldMsg: id() };
beforeEach(async () => {
  for (const db of [main(), old.db('old')]) await (db as any).dropDatabase();
  store.clear(); uploads = 0; failAfter = Infinity; lines.length = 0;
  store.set('b1/messages/c/photo.png', Buffer.from('zebra photo'));
  store.set('b1/meetings/call.ogg', crypto.randomBytes(200_000));
  store.set('b1/workspace/u/plan.pdf', Buffer.from('zebra plan'));
  store.set('b1/avatars/u/me.png', Buffer.from('face'));
  for (const k of Object.keys(vectors)) delete vectors[k];
  vectors['org-1'] = { a: { title: 'zebra', chunk: 'giraffe', organizationId: '1' }, b: { title: v1('zebra', 'login-secret'), chunk: 'giraffe', organizationId: '1' } };
  vectors.__default__ = { c: { title: 'zebra', chunk: 'giraffe', organizationId: '1' } };
  await main().collection('messages').insertMany([
    { _id: ids.plain, content: 'zebra hello', edit_history: [{ content: 'zebra before', editedAt: new Date(1) }], location: { latitude: 1.5, name: 'zebra park' } },
    { _id: ids.v1, content: v1('zebra old lock', 'login-secret'), transcript: '' },
    { _id: ids.photo, content: '', mediaUrl: url('messages/c/photo.png') },
    { _id: ids.again, content: 'zebra forward', mediaUrl: url('messages/c/photo.png') },
    { _id: ids.lost, content: 'zebra', mediaUrl: url('messages/c/gone.png') },
    { _id: ids.broken, content: v1('zebra', 'forgotten'), transcript: 'giraffe note' },
  ]);
  await main().collection('meetings').insertOne({ _id: ids.meeting, title: 'zebra call', transcriptRaw: 'giraffe '.repeat(200), transcriptChunks: chunks, recordingKey: 'b1/meetings/call.ogg', filesShared: [{ name: 'zebra.pdf', fileUrl: url('workspace/u/plan.pdf') }, { name: 'link', linkUrl: 'https://example.com' }] });
  await main().collection('orgdocuments').insertOne({ _id: ids.doc, title: 'zebra', content: 'giraffe', tags: [] });
  await main().collection('orgdocuments').createIndex({ title: 'text', content: 'text' });
  await old.db('old').collection('messages').insertOne({ _id: ids.oldMsg, content: 'zebra from the old database', mediaUrl: url('messages/c/photo.png') });
  await old.db('old').collection('workspacefiles').insertOne({ name: 'zebra plan', fileUrl: url('workspace/u/plan.pdf'), fileKey: 'workspace/u/plan.pdf' });
});

const everythingLocked = async () => {
  const left = (await dump()).replaceAll(/"_id":"b1\/[^"]*"/g, '');
  expect(left).not.toMatch(/zebra|giraffe/);
  expect(left.match(/enc:v1:/g)).toHaveLength(1); // the one whose key is gone
  expect(JSON.stringify(vectors)).not.toMatch(/zebra|giraffe|enc:v1/);
  expect((await main().collection('orgdocuments').indexes()).some((i: any) => i.key._fts)).toBe(false);
  const message = await models.Message.findById(ids.plain).lean();
  expect(message).toMatchObject({ content: 'zebra hello', location: { latitude: 1.5, name: 'zebra park' } });
  expect(message.edit_history[0].content).toBe('zebra before');
  expect((await models.Message.findById(ids.v1).lean()).content).toBe('zebra old lock');
  expect((await models.Message.findById(ids.broken).lean()).transcript).toBe('giraffe note');
  const meeting = await models.Meeting.findById(ids.meeting).lean();
  expect(meeting.transcriptRaw).toBe('giraffe '.repeat(200));
  expect(meeting.transcriptChunks.map((c: any) => c.text)).toEqual(['giraffe 0', 'giraffe 1', 'giraffe two', 'giraffe 3', 'giraffe 4']);
  // Pointers moved, and what they point at opens to the original
  const open = async (at: string) => { const fs = await import('fs'); const p = await filebase.downloadS3ObjectToTempFile(at); const b = fs.readFileSync(p); fs.unlinkSync(p); return b; };
  const photo = (await main().collection('messages').findOne({ _id: ids.photo }))!.mediaUrl;
  expect(photo).toMatch(/b1\/locked\/k1\//);
  expect((await open(photo)).toString()).toBe('zebra photo');
  expect((await main().collection('messages').findOne({ _id: ids.again }))!.mediaUrl).toBe(photo);
  expect((await old.db('old').collection('messages').findOne({ _id: ids.oldMsg }))!.mediaUrl).toBe(photo);
  expect(meeting.recordingKey).toMatch(/^b1\/locked\/k1\//);
  expect((await open(meeting.recordingKey)).equals(store.get('b1/meetings/call.ogg')!)).toBe(true);
  expect(meeting.filesShared[0].fileUrl).toMatch(/locked\/k1\//);
  const file = (await old.db('old').collection('workspacefiles').findOne({}))!;
  expect(file.fileUrl.endsWith(file.fileKey)).toBe(true);
  expect([...store.keys()].filter(k => k.includes('/locked/'))).toHaveLength(3); // one copy per file, never two
  for (const original of ['messages/c/photo.png', 'meetings/call.ogg', 'workspace/u/plan.pdf', 'avatars/u/me.png']) expect(store.has(`b1/${original}`)).toBe(true);
};

describe('locking old data', () => {
  it('only counts unless told otherwise', async () => {
    const before = await dump(), files = [...store.keys()], index = JSON.stringify(vectors);
    const totals = await run();
    expect(await dump()).toBe(before);
    expect([...store.keys()]).toEqual(files);
    expect(JSON.stringify(vectors)).toBe(index);
    expect((await main().collection('orgdocuments').indexes()).some((i: any) => i.key._fts)).toBe(true);
    expect(totals['main messages']).toMatchObject({ locked: 5, failed: 1 });
    expect(totals['main files'].locked + totals['old files'].locked).toBe(4); // photo, call, plan, and the missing one
    expect(totals['search index'].locked).toBe(3);
  });

  it('locks all of it, leaves what it cannot open alone, and finds nothing to do the second time', async () => {
    const totals = await run({ apply: true });
    expect(totals['main messages']).toMatchObject({ locked: 5, failed: 1 });
    expect(totals['main files'].failed).toBe(1);
    await everythingLocked();
    const before = await dump(), count = uploads;
    const second = await run({ apply: true });
    expect(Object.values(second).every((c: any) => c.locked === 0 && c.changedMeanwhile === 0)).toBe(true);
    expect(await dump()).toBe(before);
    expect(uploads).toBe(count);
  });

  it('can be stopped halfway and finished later', async () => {
    let seen = 0;
    const real = mongoose.mongo.Collection.prototype.updateOne;
    const spy = vi.spyOn(mongoose.mongo.Collection.prototype, 'updateOne').mockImplementation(function (this: any, ...args: any[]) {
      if (++seen > 4) throw new Error('power cut');
      return (real as any).apply(this, args);
    } as any);
    await expect(run({ apply: true })).rejects.toThrow('power cut');
    spy.mockRestore();
    expect(await dump()).toMatch(/zebra/);
    failAfter = 1; // storage fails after the first file
    expect((await run({ apply: true }))['main files'].failed).toBeGreaterThan(1);
    failAfter = Infinity;
    await run({ apply: true });
    await everythingLocked();
  });

  it('never overwrites a message that was edited while it ran', async () => {
    const real = mongoose.mongo.Collection.prototype.updateOne;
    let once = true;
    const spy = vi.spyOn(mongoose.mongo.Collection.prototype, 'updateOne').mockImplementation(async function (this: any, filter: any, ...rest: any[]) {
      if (once && String(filter._id) === String(ids.plain)) { once = false; await (real as any).call(this, { _id: ids.plain }, { $set: { content: 'newer text' } }); }
      return (real as any).call(this, filter, ...rest);
    } as any);
    expect((await run({ apply: true, only: ['text'] }))['main messages'].changedMeanwhile).toBe(1);
    spy.mockRestore();
    await run({ apply: true, only: ['text'] });
    expect((await models.Message.findById(ids.plain).lean()).content).toBe('newer text');
  });
});
