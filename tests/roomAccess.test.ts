import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo: MongoMemoryServer;
let access: typeof import('../utils/roomAccess');
let Meeting: any, Task: any, getLiveKitToken: any, createMeeting: any;
const id = () => new mongoose.Types.ObjectId();
const host = id(), member = id(), stranger = id();

/** Call an Express handler and return what it answered. */
const call = async (handler: any, req: any) => {
  const out: any = { status: 200 };
  const res: any = { status: (s: number) => { out.status = s; return res; }, json: (b: any) => { out.body = b; return res; } };
  await handler(req, res);
  return out;
};
const token = (user: any, roomId: string, joinToken?: string) => call(getLiveKitToken, { user: { _id: user }, query: { roomId, joinToken } });
const live = (roomId: string, attendees: any[] = []) => Meeting.create({ roomId, host, attendees, startedAt: new Date(), status: 'live' });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, { JWT_KEY: 'test-secret', LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'x'.repeat(32), LIVEKIT_URL: 'ws://localhost:7880', LIVEKIT_EGRESS_ENABLED: 'false', ENFORCE_ROOM_ACCESS: 'true' });
  await mongoose.connect(mongo.getUri('rooms'));
  access = await import('../utils/roomAccess');
  ({ Meeting } = await import('../models/meeting'));
  ({ Task } = await import('../models/task'));
  ({ getLiveKitToken } = await import('../controllers/meetController'));
  ({ createMeeting } = await import('../controllers/meetingController'));
}, 120000);
afterEach(() => { process.env.ENFORCE_ROOM_ACCESS = 'true'; });
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });

describe('who may enter a call room', () => {
  it('lets the host, attendees and the person opening a new room in', async () => {
    await live('r1', [member]);
    expect((await token(host, 'r1')).body.token).toBeTruthy();
    expect((await token(member, 'r1')).body.token).toBeTruthy();
    expect((await token(stranger, 'brand-new-room')).status).toBe(200);
  });

  it('refuses a stranger, who cannot add themselves through createMeeting either', async () => {
    await live('r2');
    expect((await token(stranger, 'r2')).status).toBe(403);
    expect((await call(createMeeting, { user: { _id: stranger }, body: { roomId: 'r2' } })).status).toBe(403);
    expect((await Meeting.findOne({ roomId: 'r2' })).attendees).toHaveLength(0);
    expect((await token(stranger, 'r2')).status).toBe(403);
  });

  it('lets someone in after they are rung, even with an empty attendee list (mobile calls)', async () => {
    await live('r3');
    await access.grantRoomAccess('r3', String(member));
    expect((await token(member, 'r3')).status).toBe(200);
    expect((await call(createMeeting, { user: { _id: member }, body: { roomId: 'r3', startEgress: false } })).status).toBe(200);
  });

  it('accepts an invite link only for its own room', async () => {
    await live('r4'); await live('r5');
    const link = jwt.sign({ roomId: 'r4', scope: 'room-join' }, 'test-secret');
    expect((await token(stranger, 'r5', link)).status).toBe(403);
    expect((await token(stranger, 'r4', link)).status).toBe(200);
  });

  it('lets people invited to a scheduled meeting in', async () => {
    const t = await Task.create({ user_id: host, recipients: [member], type: 'meeting', title: 'Standup', start_time: new Date(), end_time: new Date() });
    for (const room of [`meet-${t._id}`, `bubble-evt-${t._id}`]) {
      await live(room);
      expect((await token(member, room)).status).toBe(200);
      expect((await token(stranger, room)).status).toBe(403);
    }
  });

  it('only logs until enforcement is switched on', async () => {
    await live('r6');
    delete process.env.ENFORCE_ROOM_ACCESS;
    expect((await token(stranger, 'r6')).status).toBe(200);
  });
});
