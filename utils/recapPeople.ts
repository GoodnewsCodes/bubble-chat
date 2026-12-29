import { CalendarEvent } from '../models/calendarEvent';
import { Conversation } from '../models/conversations';
import { RoomGrant } from '../models/roomGrant';
import { Task } from '../models/task';
import { User } from '../models/users';

type RecapPeople = {
  /** A call between two people. Nothing from it is shared with the organisation. */
  isPrivate: boolean;
  /** They were in the call: transcript and summary. */
  present: string[];
  /** Invited but never joined: summary only. Always empty for private calls. */
  missed: string[];
};

/** `attendees` holds everyone who was rung. `joined` holds those who came in; older meetings don't have it. */
export const whoJoined = (meeting: any): string[] => {
  const joined = (meeting.joined || []).map(String);
  return [...new Set<string>(joined.length ? joined : [meeting.host, ...(meeting.attendees || [])].map(String))];
};

/** People invited to a scheduled meeting, whose room is named after it. Null when the call wasn't scheduled. */
const scheduledInvitees = async (roomId: string): Promise<string[] | null> => {
  const taskId = /^(?:meet|bubble-evt)-([0-9a-f]{24})$/.exec(roomId)?.[1];
  if (taskId) {
    const task = await Task.findById(taskId).select('user_id assignedTo recipients').lean();
    if (task) return [task.user_id, (task as any).assignedTo, ...((task as any).recipients || [])].filter(Boolean).map(String);
  }
  if (roomId.startsWith('evt-')) {
    const event = await CalendarEvent.findOne({ liveKitRoomId: roomId }).select('createdBy attendees').lean();
    if (event) return [(event as any).createdBy, ...((event as any).attendees || [])].filter(Boolean).map(String);
  }
  return null;
};

export const recapPeople = async (meeting: any): Promise<RecapPeople> => {
  const present = whoJoined(meeting);
  const [chat, scheduled, rung] = await Promise.all([
    meeting.chatId ? Conversation.findById(meeting.chatId).select('isGroupChat users').lean() : null,
    scheduledInvitees(String(meeting.roomId || '')),
    RoomGrant.find({ roomId: meeting.roomId }).select('user').lean(),
  ]);
  const invited = new Set<string>([
    ...present,
    ...(meeting.attendees || []).map(String),
    ...(scheduled || []),
    ...rung.map(grant => String(grant.user)),
    ...((chat as any)?.isGroupChat ? ((chat as any).users || []).map(String) : []),
  ]);
  const isPrivate = chat ? !(chat as any).isGroupChat : !scheduled && invited.size <= 2;
  return { isPrivate, present, missed: isPrivate ? [] : [...invited].filter(id => !present.includes(id)) };
};

/** The ones who can be emailed and haven't turned emails off. */
export const recapRecipients = (ids: string[]) =>
  User.find({
    _id: { $in: ids },
    is_bot: { $ne: true },
    email: { $exists: true, $ne: '' },
    'privacy_settings.email_notifications': { $ne: false },
  }).select('email full_name username').lean();
