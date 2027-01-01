import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { lockValue, unlockValue, unlockStrict, UNREADABLE, assertDataKeys } from '../utils/encryption';
import { Message } from '../models/messages';
import { Meeting } from '../models/meeting';
import { Notification } from '../models/notification';
import { CalendarEvent } from '../models/calendarEvent';
import { Backup } from '../models/backup';

const id = () => new mongoose.Types.ObjectId();
const K1 = process.env.DATA_KEYS!;
const K2 = `k2:${Buffer.alloc(32, 9).toString('base64')}`;
let mongo: MongoMemoryServer;
/** What someone with a copy of the database sees. */
const stolen = async (collection: string) => JSON.stringify(await mongoose.connection.db!.collection(collection).find().toArray());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('locked'));
}, 120000);
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
beforeEach(async () => { process.env.DATA_KEYS = K1; await mongoose.connection.db!.dropDatabase(); });

describe('the lock', () => {
  it('opens what it locked, and hides it', () => {
    for (const v of ['a', 'héllo 👋', 'enc:v1:not:really:locked', 'enc:v2:k1:s:AAAA', 'x'.repeat(5000), { lat: 1.5, when: new Date(5), who: id() }, 42]) {
      const locked = lockValue(v, 'A.b') as string;
      expect(locked).toMatch(/^enc:v2:k1:/);
      expect(unlockValue(locked, 'A.b')).toEqual(v);
    }
    expect(lockValue('same', 'A.b')).not.toBe(lockValue('same', 'A.b'));
    for (const v of ['', null, undefined]) expect(lockValue(v, 'A.b')).toBe(v);
  });
  it('makes long text smaller', () => {
    expect((lockValue('Ada: hello there. '.repeat(500), 'A.b') as string).length).toBeLessThan(1000);
  });
  it('refuses changed text and text moved to another field', () => {
    const locked = lockValue('secret', 'A.b') as string;
    const cut = locked.lastIndexOf(':') + 1, raw = Buffer.from(locked.slice(cut), 'base64');
    for (let i = 0; i < raw.length; i++) {
      const bad = Buffer.from(raw); bad[i] ^= 1;
      expect(() => unlockStrict(locked.slice(0, cut) + bad.toString('base64'), 'A.b')).toThrow();
    }
    expect(() => unlockStrict(locked, 'A.c')).toThrow();
    expect(unlockValue(locked, 'A.c')).toBe(UNREADABLE);
  });
  it('keeps old text readable after a new key is added, and stops without the key', () => {
    const old = lockValue('before', 'A.b');
    process.env.DATA_KEYS = `${K2},${K1}`;
    expect(lockValue('after', 'A.b')).toMatch(/^enc:v2:k2:/);
    expect(unlockValue(old, 'A.b')).toBe('before');
    process.env.DATA_KEYS = K2;
    expect(() => unlockValue(old, 'A.b')).toThrow(/k1/);
  });
  it('will not run without a proper key', () => {
    for (const bad of ['', 'k1', 'k1:short', `k1:${'A'.repeat(43)}`, `${K1},${K1}`]) {
      process.env.DATA_KEYS = bad;
      expect(() => assertDataKeys()).toThrow();
      expect(() => lockValue('x', 'A.b')).toThrow();
    }
  });
  it('opens text locked the old way, also after JWT_KEY is replaced', () => {
    const key = crypto.createHash('sha256').update('old-login-key').digest(), iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = c.update('old words', 'utf8', 'hex') + c.final('hex');
    const v1 = `enc:v1:${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${body}`;
    delete process.env.ENCRYPTION_KEY;
    process.env.JWT_KEY = 'old-login-key';
    expect(unlockValue(v1, 'A.b')).toBe('old words');
    process.env.JWT_KEY = 'new-login-key';
    expect(unlockValue(v1, 'A.b')).toBe(UNREADABLE);
    process.env.OLD_DATA_SECRETS = 'something,old-login-key';
    expect(unlockValue(v1, 'A.b')).toBe('old words');
    delete process.env.OLD_DATA_SECRETS;
  });
});

describe('locked fields', () => {
  const chat = id(), sender = id();

  it('are unreadable in the database and normal everywhere else', async () => {
    const m = await Message.create({ chat, sender, content: 'SECRET one', location: { latitude: 6.5, longitude: 3.3, name: 'SECRET place' } });
    expect(m.content).toBe('SECRET one');
    const raw = await stolen('messages');
    expect(raw).not.toContain('SECRET');
    expect(raw).not.toContain('6.5');
    const found = (await Message.findById(m._id))!;
    expect([found.content, found.location!.name, found.location!.latitude]).toEqual(['SECRET one', 'SECRET place', 6.5]);
    expect((await Message.findOne({ chat }).lean())!.content).toBe('SECRET one');
    expect((await Message.find({ chat }).select('content'))[0].content).toBe('SECRET one');
  });

  it('stay locked through every kind of update', async () => {
    const m = await Message.create({ chat, sender, content: 'SECRET one' });
    m.content = 'SECRET two';
    m.edit_history.push({ content: 'SECRET one', editedAt: new Date() });
    await m.save();
    await Message.updateOne({ _id: m._id }, { $set: { transcript: 'SECRET voice' }, $push: { edit_history: { content: 'SECRET three', editedAt: new Date() } } });
    const after = await Message.findByIdAndUpdate(m._id, { content: 'SECRET four', $push: { edit_history: { $each: [{ content: 'SECRET five', editedAt: new Date() }] } } }, { returnDocument: 'after' });
    expect(after!.content).toBe('SECRET four');
    expect(after!.transcript).toBe('SECRET voice');
    expect(after!.edit_history.map(e => e.content)).toEqual(['SECRET one', 'SECRET three', 'SECRET five']);
    after!.edit_history[1].content = 'SECRET changed';
    await after!.save();
    expect((await Message.findById(m._id))!.edit_history[1].content).toBe('SECRET changed');
    await Message.bulkWrite([{ insertOne: { document: { chat, sender, content: 'SECRET bulk' } as any } }, { updateOne: { filter: { _id: m._id }, update: { $set: { content: 'SECRET six' } } } }]);
    await Message.insertMany([{ chat, sender, content: 'SECRET many' }]);
    expect((await Message.find({ chat }).sort({ createdAt: 1 })).map(x => x.content).sort()).toEqual(['SECRET bulk', 'SECRET many', 'SECRET six']);
    expect(await stolen('messages')).not.toContain('SECRET');
  });

  it('work inside lists of records and lists of text', async () => {
    const meeting = await Meeting.create({ roomId: 'r', host: sender, title: 'SECRET title', transcriptChunks: [{ speaker: 'Ada', text: 'SECRET a' }] });
    await Meeting.updateOne({ _id: meeting._id }, { $push: { transcriptChunks: { speaker: 'Ben', text: 'SECRET b' } }, $set: { actionItems: [{ text: 'SECRET task' }] } });
    const seen = (await Meeting.findById(meeting._id))!;
    expect(seen.transcriptChunks!.map(c => c.text)).toEqual(['SECRET a', 'SECRET b']);
    expect(seen.actionItems[0].text).toBe('SECRET task');
    await CalendarEvent.create({ organizationId: id(), title: 'SECRET', startTime: new Date(), endTime: new Date(), createdBy: sender, decisions: ['SECRET x', 'SECRET y'] });
    expect((await CalendarEvent.findOne())!.decisions).toEqual(['SECRET x', 'SECRET y']);
    const note = await Notification.create({ recipient: sender, type: 'system', title: 'SECRET', body: 'SECRET', data: { text: 'SECRET', chat } });
    expect((await Notification.findById(note._id).lean())!.data!.chat).toEqual(chat);
    await Backup.findOneAndUpdate({ userId: sender }, { backupData: 'SECRET backup', userId: sender }, { upsert: true, returnDocument: 'after' });
    expect((await Backup.findOne({ userId: sender }))!.backupData).toBe('SECRET backup');
    for (const c of ['meetings', 'calendarevents', 'notifications', 'backups']) expect(await stolen(c)).not.toContain('SECRET');
  });

  it('are unlocked when populated', async () => {
    const parent = await Message.create({ chat, sender, content: 'SECRET parent' });
    const reply = await Message.create({ chat, sender, content: 'x', parent_message: parent._id });
    expect(((await Message.findById(reply._id).populate('parent_message'))!.parent_message as any).content).toBe('SECRET parent');
  });

  it('still show data saved before the lock', async () => {
    await mongoose.connection.db!.collection('messages').insertOne({ chat, sender, content: 'plain old', edit_history: [], createdAt: new Date() });
    const m = (await Message.findOne({ chat }))!;
    expect(m.content).toBe('plain old');
    m.is_pinned = true;
    await m.save();
    expect((await Message.findOne({ chat }))!.content).toBe('plain old');
  });

  it('refuse searches the database can’t do, but allow "is it empty?"', async () => {
    await Message.create({ chat, sender, content: 'SECRET' });
    for (const filter of [{ content: 'SECRET' }, { content: /SEC/ }, { $or: [{ content: { $regex: 'S' } }] }, { 'edit_history.content': 'x' }, { edit_history: { $elemMatch: { content: 'x' } } }, { 'location.name': 'x' }] as any[]) {
      await expect(Message.find(filter).exec()).rejects.toThrow(/locked/);
    }
    await expect(Message.distinct('content').exec()).rejects.toThrow(/locked/);
    await expect(Message.updateOne({ chat }, [{ $set: { content: 'x' } }], { updatePipeline: true } as any).exec()).rejects.toThrow(/locked/);
    expect(await Message.countDocuments({ content: { $nin: [null, ''] } })).toBe(1);
    expect(await Message.countDocuments({ content: '' })).toBe(0);
  });

  it('lock once on a second connection that is still opening (the legacy database)', async () => {
    const second = mongoose.createConnection(mongo.getUri('locked'));
    const Legacy = second.model('Message', Message.schema, 'messages');
    const m = await Legacy.create({ chat, sender, content: 'SECRET early' });
    expect((await Legacy.findById(m._id))!.content).toBe('SECRET early');
    expect((await Message.findById(m._id))!.content).toBe('SECRET early');
    expect(await stolen('messages')).not.toContain('SECRET');
    await second.close();
  });
});
