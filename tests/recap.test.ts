import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const sent = vi.hoisted(() => [] as any[]);
const brain = vi.hoisted(() => [] as any[]);
let aiWorks = true;
vi.mock('resend', () => ({ Resend: class { emails = { send: async (mail: any) => { sent.push(mail); return { data: { id: '1' }, error: null }; } }; } }));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: async () => {
      if (!aiWorks) throw new Error('down');
      return { choices: [{ message: { content: '{"summary":"We ship <b>Friday</b>.","actionItems":[{"text":"Write notes","assignedToName":"Ben"}]}' } }] };
    } } };
  },
}));
vi.mock('../utils/brainEventListener', () => ({ brainEventBus: { emit: (name: string, data: any) => brain.push([name, data]) } }));

let mongo: MongoMemoryServer, m: any, ctl: typeof import('../controllers/meetingController');
let ada: any, ben: any, cy: any, dee: any, org: any, aida: any;
const said = 'Ada: we will ship the release on Friday afternoon, once the notes are done.';

const call = async (handler: any, req: any) => {
  const out: any = { status: 200 };
  const res: any = { status: (s: number) => { out.status = s; return res; }, json: (b: any) => { out.body = b; return res; } };
  await handler(req, res);
  return out;
};
const endCall = async (extra: any) => {
  const { encryptText } = await import('../utils/encryption');
  const meeting = await m.Meeting.create({
    roomId: `r-${Math.random()}`, title: 'Launch', host: ada._id, type: 'video', startedAt: new Date(), endedAt: new Date(), answeredAt: new Date(),
    status: 'ended', aiStatus: 'pending', aiOptions: { userId: String(ada._id), saveToStorage: true, sendEmail: true }, transcriptRaw: encryptText(said), ...extra,
  });
  await ctl.processMeetingAI(String(meeting._id));
  return meeting;
};
/** Who was emailed, and the names of the files each of them got. */
const mail = () => Object.fromEntries(sent.map(s => [s.to, s.attachments.map((a: any) => a.filename)]));
const both = ['transcript.md', 'summary.md'];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, { ENCRYPTION_KEY: 'k', JWT_KEY: 'k', DEEPSEEK_API_KEY: 'sk-test-not-real', RESEND_API_KEY: 'test', LIVEKIT_EGRESS_ENABLED: 'false', STT_URL: '' });
  await mongoose.connect(mongo.getUri('recap'));
  const [meeting, users, chats, tasks, docs, orgs] = await Promise.all([
    import('../models/meeting'), import('../models/users'), import('../models/conversations'), import('../models/task'), import('../models/orgDocument'), import('../models/organizations')]);
  m = { ...meeting, ...users, ...chats, ...tasks, ...docs, ...orgs };
  ctl = await import('../controllers/meetingController');
  org = { _id: new mongoose.Types.ObjectId(), name: 'Acme' };
  await m.Organization.collection.insertOne(org);
  const user = (l: string, extra = {}) => ({ _id: new mongoose.Types.ObjectId(), full_name: l, username: l, email: l, organizationId: org._id, ...extra });
  [ada, ben, cy, dee, aida] = [user('a'), user('b'), user('c'), user('d'), user('z', { is_bot: true })];
  await m.User.collection.insertMany([ada, ben, cy, dee, aida]);
}, 120000);
beforeEach(async () => { sent.length = 0; brain.length = 0; aiWorks = true; await m.OrgDocument.deleteMany({}); });
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });

const chat = async (users: any[], isGroupChat: boolean) => {
  const doc = { _id: new mongoose.Types.ObjectId(), users: users.map(u => u._id), isGroupChat, chatName: 'x' };
  await m.Conversation.collection.insertOne(doc);
  return doc._id;
};

describe('call recaps', () => {
  it('group call: people who joined get both files, people who missed it get the summary, others get nothing', async () => {
    await endCall({ chatId: await chat([ada, ben, cy, aida], true), attendees: [ben._id, cy._id], joined: [ada._id, ben._id] });
    expect(mail()).toEqual({ a: both, b: both, c: ['summary.md'] });
    const recap = sent.find(s => s.to === 'c');
    expect(recap.html).toContain('&lt;b&gt;Friday');
    expect(recap.html + Buffer.from(recap.attachments[0].content, 'base64')).not.toContain('release on Friday afternoon');
    const files = Object.fromEntries(sent.find(s => s.to === 'b').attachments.map((a: any) => [a.filename, Buffer.from(a.content, 'base64').toString()]));
    expect(files['transcript.md']).toContain(said);
    expect(files['summary.md']).toContain('Write notes (Ben)');
    expect(await m.OrgDocument.countDocuments()).toBe(1);
    expect(brain).toHaveLength(1);
  });

  it('private call: only the two people, and nothing is shared with the organisation', async () => {
    await endCall({ chatId: await chat([ada, ben], false), attendees: [ben._id], joined: [ada._id, ben._id] });
    expect(mail()).toEqual({ a: both, b: both });
    expect(await m.OrgDocument.countDocuments()).toBe(0);
    expect(brain).toHaveLength(0);
  });

  it('scheduled meeting: invited people who never came get the summary', async () => {
    const task = await m.Task.create({ user_id: ada._id, type: 'meeting', title: 'Plan', start_time: new Date(), end_time: new Date(), recipients: [ben._id, dee._id] });
    await endCall({ roomId: `meet-${task._id}`, attendees: [ben._id], joined: [ada._id, ben._id] });
    expect(mail()).toEqual({ a: both, b: both, d: ['summary.md'] });
  });

  it('sends no emails when the host chose not to, or when nothing was said', async () => {
    const group = { chatId: await chat([ada, ben, cy], true), joined: [ada._id, ben._id] };
    await endCall({ ...group, aiOptions: { userId: String(ada._id), saveToStorage: false, sendEmail: false } });
    await endCall({ ...group, transcriptRaw: '' });
    expect(sent).toHaveLength(0);
    expect(brain).toHaveLength(0);
  });

  it('never sends raw words to people who missed it when the AI is down', async () => {
    aiWorks = false;
    await endCall({ chatId: await chat([ada, ben, cy], true), joined: [ada._id, ben._id] });
    expect(mail()).toEqual({ a: both, b: both });
  });

  it('counts only people who came in as joined', async () => {
    const roomId = 'ring', group = String(await chat([ada, ben, cy], true));
    await call(ctl.createMeeting, { user: ada, body: { roomId, type: 'video', chatId: group, attendees: [String(ben._id), String(cy._id)], startEgress: false } });
    await call(ctl.createMeeting, { user: ben, body: { roomId, type: 'video', startEgress: false } });
    const meeting = await m.Meeting.findOne({ roomId });
    expect(meeting.joined.map(String).sort()).toEqual([ada, ben].map(u => String(u._id)).sort());
    expect(meeting.attendees).toHaveLength(2);
  });

  it('emails a transcript on request only to someone from the meeting', async () => {
    const meeting = await endCall({ attendees: [ben._id], joined: [ada._id, ben._id] });
    sent.length = 0;
    expect((await call(ctl.emailTranscriptOnDemand, { user: dee, params: { id: String(meeting._id) } })).status).toBe(404);
    expect(sent).toHaveLength(0);
    expect((await call(ctl.emailTranscriptOnDemand, { user: ben, params: { id: String(meeting._id) } })).status).toBe(200);
  });
});
