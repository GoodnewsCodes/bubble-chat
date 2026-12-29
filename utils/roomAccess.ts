import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { Meeting } from '../models/meeting';
import { RoomGrant } from '../models/roomGrant';
import { Task } from '../models/task';
import { CalendarEvent } from '../models/calendarEvent';

const GRANT_MS = 24 * 60 * 60 * 1000;

/**
 * Off by default: a refusal is only logged. The API and the socket server deploy
 * separately, and grants are written by the socket server, so enforcing before both
 * run this code would refuse people who were genuinely rung.
 */
const enforcing = () => process.env.ENFORCE_ROOM_ACCESS === 'true';

/** Let a user into a room. Call when they are rung, admitted, or present a valid link. */
export const grantRoomAccess = async (roomId: string, userId: string): Promise<void> => {
  if (!roomId || !mongoose.isValidObjectId(userId)) return;
  await RoomGrant.updateOne(
    { roomId: String(roomId), user: userId },
    { $set: { expiresAt: new Date(Date.now() + GRANT_MS) } },
    { upsert: true }
  );
};

/** True when the signed invite token is valid and was issued for this room. */
export const isValidInvite = (joinToken: string | undefined, roomId: string): boolean => {
  if (!joinToken || !process.env.JWT_KEY) return false;
  try {
    const payload = jwt.verify(joinToken, process.env.JWT_KEY) as any;
    return payload?.scope === 'room-join' && payload?.roomId === roomId;
  } catch {
    return false;
  }
};

const isScheduledFor = async (roomId: string, userId: string): Promise<boolean> => {
  const taskId = /^(?:meet|bubble-evt)-([0-9a-f]{24})$/.exec(roomId)?.[1];
  if (taskId) {
    return !!(await Task.exists({ _id: taskId, $or: [{ user_id: userId }, { assignedTo: userId }, { recipients: userId }] }));
  }
  if (roomId.startsWith('evt-')) {
    return !!(await CalendarEvent.exists({ liveKitRoomId: roomId, $or: [{ createdBy: userId }, { attendees: userId }] }));
  }
  return false;
};

/** The actual rule, regardless of whether it is being enforced. */
export const hasRoomAccess = async (roomId: string, userId: string): Promise<boolean> => {
  const id = String(roomId);
  const meeting = await Meeting.findOne({ roomId: id, status: 'live' }).select('host attendees').lean();
  // Nobody is in there yet, so this person is opening a new room.
  if (!meeting) return true;
  if ([meeting.host, ...(meeting.attendees || [])].some(m => String(m) === String(userId))) return true;
  if (!mongoose.isValidObjectId(userId)) return false;
  if (await RoomGrant.exists({ roomId: id, user: userId, expiresAt: { $gt: new Date() } })) return true;
  return isScheduledFor(id, userId);
};

/** Whether to let this request through. Logs refusals; blocks them only when enforcing. */
export const mayEnterRoom = async (roomId: string, userId: string, via: string): Promise<boolean> => {
  if (await hasRoomAccess(roomId, userId)) return true;
  console.warn(`[RoomAccess] ${enforcing() ? 'Refused' : 'Would refuse'} user ${userId} for room ${roomId} (${via})`);
  return !enforcing();
};
