import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import nacl from 'tweetnacl';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MongoMemoryServer } from 'mongodb-memory-server';

vi.mock('../utils/filebase', async original => ({
  ...(await original<any>()),
  uploadToFilebase: async (_s: any, key: string) => ({ url: `https://files.test/${key}` }),
  deleteFromFilebase: async () => undefined,
}));

let mongo: MongoMemoryServer;
let m: any = {};
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const emitted: any[] = [];
const io = { to: () => ({ emit: (name: string, body: any) => emitted.push([name, body]) }), in: () => ({ fetchSockets: async () => [] }) };

const call = async (handler: any, user: any, body: any = {}, extra: any = {}) => {
  const out: any = { status: 200 };
  const res: any = { status: (s: number) => { out.status = s; return res; }, json: (b: any) => { out.body = b; return res; } };
  await handler({ user: { _id: user._id }, body, params: {}, query: {}, io, ...extra }, res);
  return out;
};

const sealFor = (publicKey: string, text: string) => {
  const pair = nacl.box.keyPair();
  const nonce = nacl.randomBytes(24);
  const box = nacl.box(new Uint8Array(Buffer.from(text)), nonce, new Uint8Array(Buffer.from(publicKey, 'base64')), pair.secretKey);
  return Buffer.from(JSON.stringify({ ephemeralPublicKey: b64(pair.publicKey), nonce: b64(nonce), ciphertext: b64(box) })).toString('base64');
};

let admin: any, member: any, stranger: any, aida: any, group: any, dm: any, aidaKey: string;
const forMember = () => ({ recipientUserId: String(member._id), recipientDeviceId: 'phone', type: 'sealed', body: 'x' });
const forAida = (text: string) => ({ recipientUserId: String(aida._id), recipientDeviceId: 'aida', type: 'sealed', body: sealFor(aidaKey, text) });
const locked = (chat: any, envelopes: any[], more: any = {}) => ({ chatId: String(chat._id), is_encrypted: true, crypto_version: 4, senderDeviceId: 'web', envelopes, ...more });
const switchOn = (chat = group, chatId = String(group._id)) =>
  locked(chat, [forMember(), forAida(JSON.stringify({ v: 1, kind: 'aida', on: true, chatId }))], { aidaSwitch: 'on' });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, { JWT_KEY: 'test', AIDA_PRIVATE_KEY: Buffer.alloc(32, 9).toString('base64') });
  await mongoose.connect(mongo.getUri('private'));
  Object.assign(m, await import('../controllers/messageController'), await import('../controllers/chatController'), await import('../controllers/keyController'), await import('../controllers/aidaController'));
  for (const [file, name] of [['users', 'User'], ['conversations', 'Conversation'], ['messages', 'Message'], ['device', 'Device'], ['keyBackup', 'KeyBackup']]) m[name] = (await import(`../models/${file}.ts`))[name];
}, 120000);
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });

beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map(c => c.deleteMany({})));
  delete process.env.REQUIRE_LOCKED_MESSAGES;
  emitted.length = 0;
  const user = (name: string, more: any = {}) => m.User.collection.insertOne({ username: name, full_name: name, email: `${name}@t.test`, uniqueTag: `${name}#1`, ...more })
    .then((r: any) => ({ _id: r.insertedId }));
  [admin, member, stranger, aida] = [await user('admin'), await user('member'), await user('stranger'), await user('aida', { is_bot: true })];
  const device = (u: any, deviceId: string) => m.Device.create({ userId: u._id, deviceId, registrationId: 1, identityKey: 'k', signedPreKey: { keyId: 1, publicKey: 'p', signature: 's' } });
  await device(admin, 'web'); await device(member, 'phone'); await device(stranger, 'web');
  group = await m.Conversation.create({ chatName: 'g', isGroupChat: true, users: [admin._id, member._id], groupAdmin: admin._id });
  dm = await m.Conversation.create({ chatName: 'd', isGroupChat: false, users: [admin._id, member._id] });
  aidaKey = (await call(m.getAidaKey, admin)).body.identityKey;
});

describe('Aida in a group', () => {
  it('is refused as a recipient until the admin switches her on', async () => {
    expect((await call(m.sendMessage, admin, locked(group, [forMember()]))).status).toBe(201);
    const refused = await call(m.sendMessage, admin, locked(group, [forMember(), forAida('hi')]));
    expect([refused.status, refused.body.code]).toEqual([403, 'BRAIN_NOT_ALLOWED']);
    expect((await call(m.sendMessage, admin, switchOn())).status).toBe(201);
    expect((await m.Conversation.findById(group._id)).brainOptIn).toBe(true);
    expect(emitted.some(([name, body]) => name === 'aida_switched' && body.on)).toBe(true);
    expect((await call(m.sendMessage, member, locked(group, [{ ...forMember(), recipientUserId: String(admin._id), recipientDeviceId: 'web' }, forAida('hi')], { senderDeviceId: 'phone' }))).status).toBe(201);
  });

  it('cannot be switched on by a member, for another group, without proof, or in a private chat', async () => {
    expect((await call(m.sendMessage, member, switchOn())).status).toBe(403);
    expect((await call(m.sendMessage, admin, switchOn(group, String(dm._id)))).status).toBe(400);
    expect((await call(m.sendMessage, admin, locked(group, [forMember()], { aidaSwitch: 'on' }))).status).toBe(400);
    expect((await call(m.sendMessage, admin, { chatId: String(group._id), content: 'on', aidaSwitch: 'on' }))).toBeTruthy();
    expect((await call(m.sendMessage, admin, switchOn(dm, String(dm._id)))).status).toBe(403);
    expect((await m.Conversation.findById(group._id)).brainOptIn).toBeFalsy();
    expect((await m.Conversation.findById(dm._id)).brainOptIn).toBeFalsy();
  });

  it('stops being a recipient once switched off', async () => {
    await call(m.sendMessage, admin, switchOn());
    expect((await call(m.sendMessage, admin, locked(group, [forMember()], { aidaSwitch: 'off' }))).status).toBe(201);
    expect((await call(m.sendMessage, admin, locked(group, [forMember(), forAida('hi')]))).status).toBe(403);
  });

  it('gains nothing when only the database is changed: the message has no copy for her', async () => {
    const { openForAida } = await import('../utils/aidaKey');
    const sent = await call(m.sendMessage, admin, locked(group, [forMember()]));
    await m.Conversation.updateOne({ _id: group._id }, { brainOptIn: true });
    expect(openForAida(await m.Message.findById(sent.body.data?._id || sent.body.data?.id || (await m.Message.findOne())._id))).toBeNull();
  });

  it('answers only about chats the person is in and she may read', async () => {
    const ask = (user: any, chat: any) => call(m.summarizeConversation, user, {}, { params: { id: String(chat._id), conversationId: String(chat._id), chatId: String(chat._id) } });
    expect((await ask(admin, dm)).status).toBe(403);
    expect((await ask(admin, group)).status).toBe(403);
    await call(m.sendMessage, admin, switchOn());
    expect((await ask(stranger, group)).status).toBe(403);
    expect((await ask(admin, group)).status).not.toBe(403);
  });
});

describe('who gets a copy', () => {
  it('refuses a missing device, an outsider and a repeated one', async () => {
    const send = (envelopes: any[]) => call(m.sendMessage, admin, locked(dm, envelopes));
    expect((await send([{ ...forMember(), recipientDeviceId: 'old' }])).status).toBe(409);
    expect((await send([forMember(), { recipientUserId: String(stranger._id), recipientDeviceId: 'web', type: 'sealed', body: 'x' }])).status).toBe(400);
    expect((await send([forMember(), forMember()])).status).toBe(400);
    expect((await call(m.sendMessage, stranger, locked(dm, [forMember()]))).status).toBe(403);
  });

  it('never stores readable text sent beside an encrypted message, or edited over one', async () => {
    await call(m.sendMessage, admin, locked(dm, [forMember()], { content: 'secret words' }));
    const saved = await m.Message.findOne();
    expect(saved.content).toBe('');
    expect((await call(m.editMessage, admin, { content: 'secret words' }, { params: { messageId: String(saved._id) } })).status).toBe(426);
    expect(JSON.stringify(await m.Message.collection.findOne({}))).not.toContain('secret words');
  });

  it('refuses readable messages when they must be locked, except to Aida', async () => {
    process.env.REQUIRE_LOCKED_MESSAGES = 'true';
    const refused = await call(m.sendMessage, admin, { chatId: String(dm._id), content: 'hello' });
    expect([refused.status, refused.body.code]).toEqual([426, 'UPDATE_REQUIRED']);
    const withAida = await m.Conversation.create({ chatName: 'a', isGroupChat: false, users: [admin._id, aida._id] });
    expect((await call(m.sendMessage, admin, { chatId: String(withAida._id), content: 'hello' })).status).toBe(201);
  });
});

describe('group members', () => {
  it('only lets members add, and the admin remove', async () => {
    const add = (by: any) => call(m.addToGroup, by, { chatId: String(group._id), userId: String(stranger._id) });
    const remove = (by: any, who: any) => call(m.removeFromGroup, by, { chatId: String(group._id), userId: String(who._id) });
    expect((await add(stranger)).status).toBe(404);
    expect((await remove(stranger, member)).status).toBe(404);
    expect((await remove(member, admin)).status).toBe(403);
    await m.Conversation.updateOne({ _id: group._id }, { allowMembersToShareInvite: false });
    expect((await add(member)).status).toBe(403);
    expect((await add(admin)).status).toBe(200);
    expect((await remove(stranger, stranger)).status).toBe(200);
  });
});

describe('recovery backup', () => {
  const code = 'v'.repeat(43), other = 'w'.repeat(43);
  const put = (verifier: string, version: number, replace = false) => {
    const file = path.join(os.tmpdir(), `backup-${Math.random()}`);
    fs.writeFileSync(file, 'locked');
    return call(m.putBackup, admin, { verifier, version: String(version), replace: String(replace) }, { file: { path: file, size: 6 } });
  };
  const restore = (verifier: any) => call(m.restoreBackup, admin, { verifier });

  it('opens with the right code, and not with a wrong one', async () => {
    expect((await put(code, 1)).status).toBe(201);
    expect((await restore(other)).status).toBe(401);
    const got = await restore(code);
    expect([got.status, got.body.version]).toEqual([200, 1]);
    expect(JSON.stringify(await m.KeyBackup.collection.findOne({}))).not.toContain(code);
  });

  it('locks after ten wrong tries, even for the right code', async () => {
    await put(code, 1);
    for (let i = 0; i < 10; i++) expect((await restore(other)).status).toBe(401);
    expect((await restore(code)).status).toBe(429);
  });

  it('never overwrites newer history or another code, unless a new code was made', async () => {
    await put(code, 1);
    expect((await put(code, 1)).body.code).toBe('STALE_BACKUP');
    expect((await put(other, 2)).body.code).toBe('CODE_CHANGED');
    expect((await put(code, 2)).status).toBe(201);
    expect((await put(other, 3, true)).status).toBe(201);
    expect((await restore(code)).status).toBe(401);
    expect((await restore(other)).status).toBe(200);
  });
  it('a verifier that is not text is refused', async () => {
    await put(code, 1);
    expect((await restore({ $ne: null })).status).toBe(401);
  });
});

it('stops handing out one-time keys a device no longer has', async () => {
  const keys = (identityKey: string) => ({ deviceId: 'phone', registrationId: 1, identityKey, protocol: 'signal', platform: 'ios', signedPreKey: { keyId: 1, publicKey: 'p', signature: 's' } });
  const nextKey = async () => (await call(m.getPreKeyBundle, admin, {}, { params: { userId: String(member._id) } })).body.bundles[0].oneTimePreKey;
  await call(m.registerDevice, member, { ...keys('first'), oneTimePreKeys: [{ keyId: 1001, publicKey: 'a' }, { keyId: 1002, publicKey: 'b' }, { keyId: 1003, publicKey: 'c' }] });
  await call(m.registerDevice, member, keys('first')); // the usual check-in keeps them
  expect((await nextKey()).keyId).toBe(1001);
  emitted.length = 0;
  await call(m.registerDevice, member, keys('second')); // the app was deleted and installed again
  expect(await nextKey()).toBeFalsy();
  expect(emitted.map(e => e[0])).toContain('devices_changed'); // and their other devices are told
});
