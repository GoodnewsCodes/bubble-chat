import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const extract = vi.fn(async (_text: string, _names: string[]) => ({ summary: 'We agreed to ship on Friday.', actionItems: [] }));
vi.mock('../controllers/meetingController', () => ({ extractMeetingIntelligence: extract }));

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.ENCRYPTION_KEY = 'test-key';
  await mongoose.connect(mongo.getUri('transcripts'));
}, 120000);
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });

describe('transcript catch-up job', () => {
  it('sends readable text to the AI, stores the summary encrypted, and skips what it cannot decrypt', async () => {
    const { Meeting } = await import('../models/meeting');
    const { encryptText, decryptText, isEncrypted } = await import('../utils/encryption');
    const { processTranscriptQueue } = await import('../utils/scheduler');
    const base = { host: new mongoose.Types.ObjectId(), status: 'ended', startedAt: new Date() };
    const said = 'Ada: we will ship the release on Friday afternoon.';
    const raw = await Meeting.create({ ...base, roomId: 'a', transcriptRaw: encryptText(said) });
    await Meeting.create({ ...base, roomId: 'b', transcriptChunks: [{ speaker: 'Ben', text: encryptText('I will write the release notes today.') }] });
    const broken = await Meeting.create({ ...base, roomId: 'c', transcriptRaw: `enc:v1:${'00'.repeat(12)}:${'00'.repeat(16)}:abcdef` });

    await processTranscriptQueue();

    const sent = extract.mock.calls.map(c => c[0]);
    expect(sent).toContain(said);
    expect(sent).toContain('[Ben]: I will write the release notes today.');
    expect(sent.some(t => t.includes('enc:v1:'))).toBe(false);
    const saved = (await Meeting.findById(raw._id))!.summary;
    expect(isEncrypted(saved)).toBe(true);
    expect(decryptText(saved)).toBe('We agreed to ship on Friday.');
    expect((await Meeting.findById(broken._id))!.summary).toBeFalsy();
  }, 30000);
});
