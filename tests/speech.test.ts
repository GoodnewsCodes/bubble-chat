import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo: MongoMemoryServer, stt: http.Server;
let Meeting: any, User: any, ctl: typeof import('../controllers/meetingController'), enc: typeof import('../utils/encryption'), whisper: typeof import('../utils/whisperService');
let received = '', answer: any, sttStatus = 200;
let ada: any, ben: any, eve: any;

const call = async (handler: any, req: any) => {
  const out: any = { status: 200 };
  const res: any = { status: (s: number) => { out.status = s; return res; }, json: (b: any) => { out.body = b; return res; } };
  await handler(req, res);
  return out;
};
const speak = async (user: any, meeting: any, startedAt: number) => {
  const file = path.join(os.tmpdir(), `speech-${Math.random()}.webm`);
  fs.writeFileSync(file, 'audio');
  const out = await call(ctl.addSpeech, { user, params: { id: String(meeting._id) }, body: { startedAt: String(startedAt), language: 'en' }, file: { path: file } });
  return { ...out, audioKept: fs.existsSync(file) };
};
const newMeeting = (extra = {}) => Meeting.create({ roomId: `r-${Math.random()}`, host: ada._id, attendees: [ben._id], startedAt: new Date(), status: 'live', ...extra });

beforeAll(async () => {
  stt = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (d) => parts.push(d)).on('end', () => { received = Buffer.concat(parts).toString(); res.writeHead(sttStatus, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer)); });
  });
  await new Promise<void>((r) => stt.listen(0, '127.0.0.1', r));
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, { STT_URL: `http://127.0.0.1:${(stt.address() as any).port}`, ENCRYPTION_KEY: 'k', JWT_KEY: 'k', DEEPSEEK_API_KEY: '', LIVEKIT_EGRESS_ENABLED: 'false' });
  await mongoose.connect(mongo.getUri('speech'));
  ({ Meeting } = await import('../models/meeting'));
  ({ User } = await import('../models/users'));
  ctl = await import('../controllers/meetingController');
  enc = await import('../utils/encryption');
  whisper = await import('../utils/whisperService');
  const user = (name: string) => ({ _id: new mongoose.Types.ObjectId(), full_name: name, username: name.split(' ')[0].toLowerCase(), email: `${name.split(' ')[0]}@t.test` });
  [ada, ben, eve] = [user('Ada Founder'), user('Ben Backend'), user('Eve Other')];
  await User.collection.insertMany([ada, ben, eve]);
}, 120000);
beforeEach(() => { sttStatus = 200; answer = { segments: [{ text: ' We ship on Friday.', no_speech_prob: 0.01, avg_logprob: -0.2, compression_ratio: 1.2 }] }; });
afterAll(async () => { stt?.close(); await mongoose.disconnect(); await mongo?.stop(); });

describe('speech from a call', () => {
  it('stores encrypted text under the real speaker, hints names, and deletes the audio', async () => {
    const m = await newMeeting();
    const out = await speak(ben, m, 5000);
    expect(out).toMatchObject({ status: 200, audioKept: false, body: { text: 'We ship on Friday.', speaker: 'Ben Backend' } });
    expect(received).toContain('Ada Founder, Ben Backend');
    const [chunk] = (await Meeting.findById(m._id)).transcriptChunks;
    expect(chunk).toMatchObject({ speaker: 'Ben Backend', speakerId: String(ben._id), timestamp: 5000 });
    const stored: any = await mongoose.connection.db!.collection('meetings').findOne({ _id: m._id });
    expect(enc.isLocked(stored.transcriptChunks[0].text)).toBe(true);
  });

  it('refuses people who are not in the meeting, and still deletes their audio', async () => {
    expect(await speak(eve, await newMeeting(), 0)).toMatchObject({ status: 404, audioKept: false });
  });

  it('drops text Whisper invents for silence and loops', () => {
    expect(whisper.cleanSegments([
      { text: 'Thank you.', no_speech_prob: 0.9, avg_logprob: -1.4 },
      { text: 'Real words.', no_speech_prob: 0.1, avg_logprob: -0.3, compression_ratio: 1.3 },
      { text: 'la la la la la la', no_speech_prob: 0.1, avg_logprob: -0.3, compression_ratio: 5 },
    ])).toBe('Real words.');
    expect(whisper.cleanSegments([{ text: ' Done by Wednesday\n' }, { text: ', and the live' }, { text: ' kit.\n' }])).toBe('Done by Wednesday, and the live kit.');
  });
});

describe('post-call AI queue', () => {
  it('orders speech by when it was said and processes a meeting only once', async () => {
    const m = await newMeeting({ status: 'ended', endedAt: new Date(Date.now() - 60000), aiStatus: 'pending', aiOptions: { userId: String(ada._id), saveToStorage: false, sendEmail: false },
      transcriptChunks: [{ speaker: 'Ben', text: 'Second.', timestamp: 2 }, { speaker: 'Ada', text: 'First.', timestamp: 1 }] });
    const results = await Promise.all([1, 2, 3].map(() => ctl.processMeetingAI(String(m._id))));
    expect(results.filter(Boolean)).toHaveLength(1);
    const saved = await Meeting.findById(m._id);
    expect(saved.transcriptRaw).toBe('Ada: First.\nBen: Second.');
    expect(saved.aiStatus).toBe('done');
    expect(await ctl.processPendingMeetings()).toBe(0);
  });

  it('keeps the save and email choice when the call was already ended by the socket', async () => {
    const m = await newMeeting({ status: 'ended', endedAt: new Date(), aiStatus: 'pending', aiOptions: { userId: String(ada._id), saveToStorage: true, sendEmail: false } });
    await call(ctl.endMeeting, { user: ada, params: { id: String(m._id) }, body: { saveToStorage: false, sendEmail: true } });
    expect((await Meeting.findById(m._id)).aiOptions).toMatchObject({ saveToStorage: false, sendEmail: true });
  });

  it('takes over from a server that died part-way through', async () => {
    const m = await newMeeting({ status: 'ended', endedAt: new Date(Date.now() - 3600000), aiStatus: 'processing', aiClaimedAt: new Date(Date.now() - 1800000) });
    expect(await ctl.processPendingMeetings()).toBe(1);
    expect((await Meeting.findById(m._id)).aiStatus).toBe('done');
  });
});
