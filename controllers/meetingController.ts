import { Request, Response } from 'express';
import fs from 'fs';
import mongoose from 'mongoose';
import { Meeting, IMeeting } from '../models/meeting';
import { Task } from '../models/task';
import { User } from '../models/users';
import OpenAI from 'openai';
import { createNotification } from './notificationController';
import { logActivity } from './activityLogController';
import { Organization } from '../models/organizations';
import { Conversation } from '../models/conversations';
import { Message } from '../models/messages';
import { encryptText, decryptText, encryptChunks, decryptChunks } from '../utils/encryption';
import { recapPeople, recapRecipients, whoJoined } from '../utils/recapPeople';
import { grantRoomAccess, isValidInvite, mayEnterRoom } from '../utils/roomAccess';

// ─── DeepSeek client (same engine as aidaController) ─────────────────────────
const deepseekClient = new OpenAI({
  baseURL: 'https://api.deepseek.com/v1',
  apiKey: process.env.DEEPSEEK_API_KEY || '',
});

const hasDeepSeekKey = (): boolean => {
  const key = process.env.DEEPSEEK_API_KEY;
  return !!(key && key.trim().length > 10);
};

// ─── Helper: AI-powered transcript processing via DeepSeek ───────────────────
// Exported so the background catch-up processor (scheduler.ts) uses the SAME
// DeepSeek intelligence as the live meeting-end path — one source of truth.
export const extractMeetingIntelligence = async (
  transcript: string,
  attendeeNames: string[]
): Promise<{
  summary: string;
  actionItems: { text: string; assignedToName?: string }[];
  /** True when the AI wrote the summary, not a stand-in. */
  summarised?: boolean;
}> => {
  // The transcript itself is produced independently (live captions / Whisper). Only
  // the AI *summary + action items* depend on Aida (DeepSeek). When that's unavailable
  // we still return a usable record — never leak provider/config wording to end users,
  // which previously made a working transcript look broken ("DeepSeek key not configured").
  // A missing OR trivially short transcript produces NO AI output — sending a
  // few stray words to the LLM made it hallucinate summaries and fake action
  // items (which then became real Tasks) after every tiny/silent call.
  if (!transcript || transcript.trim().length < 40) {
    return {
      summary: 'No transcript was captured for this meeting, so no summary is available.',
      actionItems: [],
    };
  }
  if (!hasDeepSeekKey()) {
    return {
      summary: 'AI summary will appear here once Aida is enabled for this workspace. The full transcript is available below.',
      actionItems: [],
    };
  }

  const attendeeLine =
    attendeeNames.length > 0 ? `Attendees: ${attendeeNames.join(', ')}.` : '';

  // A single extraction call. Long meetings are map-reduced below: each chunk is
  // analyzed with this, then the per-chunk results are merged in one final pass —
  // previously only the FIRST 3000 chars were analyzed, so anything decided later
  // in a long meeting silently vanished from summaries and action items.
  const runExtraction = async (
    text: string,
    mode: 'full' | 'chunk',
    chunkInfo = ''
  ): Promise<{ summary: string; actionItems: { text: string; assignedToName?: string }[] } | null> => {
    const detailInstruction =
      mode === 'full'
        ? 'A highly detailed, premium explanation of the meeting. This explanation should explain everything in key exciting details, highlighting who said what, key decisions, technical context, files shared, and future steps.'
        : 'A thorough summary of THIS PORTION of the meeting: who said what, decisions made, technical context, files shared, next steps.';
    try {
      const response = await deepseekClient.chat.completions.create({
        model: 'deepseek-chat',
        messages: [
          {
            role: 'system',
            content: `You are Aida, an expert meeting intelligence assistant. Analyze transcripts and extract structured data. Always return valid JSON only.`,
          },
          {
            role: 'user',
            content: `Analyze this meeting transcript${chunkInfo} and return a JSON object.
${attendeeLine}

TRANSCRIPT:
${text}

Extract:
1. ${detailInstruction}
2. All action items with who they are assigned to

Return ONLY this JSON (no other text):
{"summary": "...", "actionItems": [{"text": "...", "assignedToName": "...or null"}]}`,
          },
        ],
        max_tokens: 1500,
        temperature: 0.3,
      });
      const raw = response.choices[0].message?.content?.trim() || '';
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        return {
          summary: parsed.summary || '',
          actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems : [],
        };
      }
    } catch (err) {
      console.error('[Meeting AI] DeepSeek transcript extraction error:', err);
    }
    return null;
  };

  const SINGLE_PASS_LIMIT = 12000; // chars — comfortably within DeepSeek's context
  const CHUNK_SIZE = 10000;
  const MAX_CHUNKS = 12;

  try {
    // Short meetings: one pass over the WHOLE transcript.
    if (transcript.length <= SINGLE_PASS_LIMIT) {
      const result = await runExtraction(transcript, 'full');
      if (result && result.summary) return { ...result, summarised: true };
    } else {
      // Long meetings: map (per chunk) → reduce (merge pass).
      const chunks: string[] = [];
      const effectiveSize = Math.max(CHUNK_SIZE, Math.ceil(transcript.length / MAX_CHUNKS));
      for (let i = 0; i < transcript.length; i += effectiveSize) {
        chunks.push(transcript.substring(i, i + effectiveSize + 200)); // 200-char overlap
      }
      const chunkResults = await Promise.all(
        chunks.map((c, i) => runExtraction(c, 'chunk', ` (part ${i + 1} of ${chunks.length})`))
      );
      const valid = chunkResults.filter((r): r is NonNullable<typeof r> => !!r && !!r.summary);
      if (valid.length > 0) {
        const mergedActionItems = valid.flatMap(r => r.actionItems);
        const combinedSummaries = valid.map((r, i) => `Part ${i + 1}: ${r.summary}`).join('\n\n');
        const mergeResult = await runExtraction(
          `The following are sequential summaries of one meeting. Merge them into a single coherent, highly detailed meeting explanation (who said what, key decisions, technical context, future steps) and consolidate the action items, removing duplicates.\n\n${combinedSummaries}\n\nACTION ITEMS SO FAR: ${JSON.stringify(mergedActionItems)}`,
          'full'
        );
        if (mergeResult && mergeResult.summary) {
          // Merge pass may drop items — union with the per-chunk set, dedup by text.
          const seen = new Set(mergeResult.actionItems.map(a => a.text.trim().toLowerCase()));
          for (const item of mergedActionItems) {
            const key = item.text?.trim().toLowerCase();
            if (key && !seen.has(key)) {
              seen.add(key);
              mergeResult.actionItems.push(item);
            }
          }
          return { ...mergeResult, summarised: true };
        }
        // Merge pass failed — still better to return concatenated chunk results
        // than the first 300 chars.
        return { summary: combinedSummaries, actionItems: mergedActionItems, summarised: true };
      }
    }
  } catch (err) {
    console.error('[Meeting AI] extraction pipeline error:', err);
  }

  return {
    summary: transcript.substring(0, 300) + '...',
    actionItems: [],
  };
};

// ─── POST /api/v1/meetings ── Create a meeting record ────────────────────────

// Best-effort: start LiveKit audio egress for a meeting that doesn't have one yet.
// Shared by the fresh-create path and both "joined an existing live meeting" paths —
// a 1:1 caller now creates the Meeting record at DIAL time (passing startEgress:
// false) so a missed/declined call has a record to mark, without paying for a
// recording of a room nobody ever joined. Egress only starts once someone actually
// joins (the callee's create-or-join call, or the caller's post-accept call).
const startEgressIfNeeded = async (meeting: any) => {
  if (meeting.egressId) return;
  try {
    const { startRoomAudioEgress } = await import('../utils/livekitEgress');
    const egress = await startRoomAudioEgress(meeting.roomId);
    if (egress) {
      meeting.recordingKey = egress.recordingKey;
      meeting.egressId = egress.egressId;
      await meeting.save();
    }
  } catch (egressErr) {
    console.error('[Meeting] Failed to start audio egress:', egressErr);
  }
};

export const createMeeting = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { roomId, title, type, attendees, attendeeNames, chatId, agenda, startEgress, joinToken } = req.body;
    const wantsEgress = startEgress !== false;

    // Every participant's client calls this when joining a call (caller AND callee),
    // near-simultaneously. Without atomicity each created their own Meeting for the
    // same roomId (two "Voice Call" rows, doubled minutes messages/dots). Join the
    // existing live record instead — and let the partial-unique index on roomId
    // serialize the create so a race resolves to a single meeting.
    if (roomId) {
      // Joining adds the caller to the attendee list, which gives them the transcript too.
      if (isValidInvite(joinToken, roomId)) {
        await grantRoomAccess(roomId, String(userId));
      } else if (!(await mayEnterRoom(roomId, String(userId), 'createMeeting'))) {
        return res.status(403).json({ message: 'You are not part of this call.' });
      }

      const joinExisting = async () => {
        const existing = await Meeting.findOne({ roomId, status: 'live' });
        if (!existing) return null;
        return Meeting.findByIdAndUpdate(
          existing._id,
          {
            $addToSet: {
              joined: userId,
              ...(String(existing.host) === String(userId) ? {} : { attendees: userId }),
              ...(attendeeNames?.length ? { attendeeNames: { $each: attendeeNames } } : {}),
            },
          },
          { returnDocument: 'after' }
        );
      };
      const joined = await joinExisting();
      if (joined) {
        if (wantsEgress) await startEgressIfNeeded(joined);
        return res.status(200).json({ message: 'Joined existing meeting', meeting: joined });
      }
    }

    let meeting;
    try {
      meeting = await Meeting.create({
        roomId: roomId || `room-${Date.now()}`,
        title: title || 'Untitled Meeting',
        host: userId,
        type: type || 'video',
        agenda: agenda || '',
        attendees: attendees || [],
        joined: [userId],
        attendeeNames: attendeeNames || [],
        chatId: chatId || undefined,
        startedAt: new Date(),
        status: 'live',
      });
    } catch (createErr: any) {
      // Lost the create race (partial-unique index on live roomId): the other
      // participant's client created it first — join theirs instead of erroring.
      if (createErr?.code === 11000 && roomId) {
        const winner = await Meeting.findOneAndUpdate(
          { roomId, status: 'live' },
          { $addToSet: { joined: userId, attendees: userId } },
          { returnDocument: 'after' }
        );
        if (winner) {
          if (wantsEgress) await startEgressIfNeeded(winner);
          return res.status(200).json({ message: 'Joined existing meeting', meeting: winner });
        }
      }
      throw createErr;
    }

    // TEMP diagnostic (remove after verifying active-rooms): confirm a live record is born.
    // console.log(`[CreateMeeting] created roomId=${meeting.roomId} status=${meeting.status} host=${userId}`);

    if (wantsEgress) await startEgressIfNeeded(meeting);

    if (attendees && attendees.length > 0) {
      const hostUser = await User.findById(userId).select('full_name username');
      const hostName =
        hostUser?.full_name || hostUser?.username || 'Someone';

      for (const attendeeId of attendees) {
        await createNotification({
          recipient: attendeeId,
          sender: userId,
          type: 'meeting_started',
          title: `Meeting started: ${meeting.title}`,
          body: `${hostName} has started a meeting. Join now!`,
          entityId: String(meeting._id),
          entityType: 'Meeting',
        });
      }
    }

    await logActivity({
      actor: userId,
      action: 'meeting_started',
      entityId: String(meeting._id),
      entityType: 'Meeting',
      entityLabel: meeting.title,
    });

    // Broadcast to all org members so their "Active Rooms" list refreshes instantly.
    try {
      const hostUser = await User.findById(userId).select('full_name username avatar organization').lean();
      const orgId = (hostUser as any)?.organization;
      const { getIO } = await import('../utils/socket');
      const io = getIO();
      const roomCard = {
        id: String(meeting._id),
        roomId: meeting.roomId,
        title: meeting.title,
        type: meeting.type,
        members: 1,
        host: hostUser,
        attendees: [],
        startedAt: meeting.startedAt,
      };
      if (orgId) {
        const orgMembers = await User.find({ organization: orgId }).select('_id').lean();
        for (const m of orgMembers) {
          io.to(String(m._id)).emit('meeting_room_update', { action: 'started', room: roomCard });
        }
      }
      // Also notify invited attendees regardless of org membership.
      for (const aid of (attendees || [])) {
        io.to(String(aid)).emit('meeting_room_update', { action: 'started', room: roomCard });
      }
      // Real-time Updates signal: refresh attendees' Updates tab (meetings list).
      const updateTargets = new Set<string>([String(userId), ...((attendees || []) as any[]).map(String)]);
      for (const t of updateTargets) io.to(t).emit('updates_changed', { kind: 'meeting', id: String(meeting._id) });
    } catch { /* best-effort socket broadcast */ }

    res.status(201).json({ message: 'Meeting created', meeting });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to create meeting', error: err.message });
  }
};

// ─── GET /api/v1/meetings/active ── Live rooms in the org ────────────────────
// Returns all meetings with status='live' that are in the same org as the
// requesting user. This powers the "Active Rooms" section in CallsView.

export const getActiveMeetings = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    // Find the requesting user's org so we can scope rooms to their workspace.
    const user = await User.findById(userId).select('organization').lean();
    const orgId = (user as any)?.organization;

    let query: any = { status: 'live' };
    if (orgId) {
      // Find all members of this org so we can filter meetings to org-scoped rooms.
      const orgMembers = await User.find({ organization: orgId }).select('_id').lean();
      const memberIds = orgMembers.map((m: any) => m._id);
      query = {
        status: 'live',
        $or: [
          { host: { $in: memberIds } },
          { attendees: { $in: memberIds } },
          // Always include the requester's OWN live meetings regardless of org linkage,
          // so a host/attendee never fails to see a room they're actually in (guards
          // against org-membership mismatches between host and viewer).
          { host: userId },
          { attendees: userId },
        ],
      };
    }

    // TEMP diagnostic (remove after verifying active-rooms): log scope + result count.
    // console.log(`[ActiveMeetings] user=${userId} orgId=${orgId || 'none'}`);

    const meetings = await Meeting.find(query)
      .populate('host', 'full_name username avatar')
      .populate('attendees', 'full_name username avatar')
      .sort({ startedAt: -1 })
      .lean();

    // Real-time truth filter: a room is only genuinely "live" if someone is
    // actually connected to its socket room right now. Calls that ended without a
    // clean end event (app killed, missed call_end) leave the Meeting stuck at
    // status:'live' forever — this is why ended calls kept lingering. We keep a
    // room only if it has ≥1 connected socket OR it just started (grace for a room
    // still spinning up before anyone has joined the socket room).
    const SPINUP_GRACE_MS = 2 * 60 * 1000;
    const now = Date.now();
    let adapterRooms: any = null;
    try { adapterRooms = (await import('../utils/socket')).getIO().sockets.adapter.rooms; } catch { /* socket not ready */ }
    const isRoomActive = (m: any): boolean => {
      const fresh = m.startedAt && (now - new Date(m.startedAt).getTime()) < SPINUP_GRACE_MS;
      if (fresh) return true;
      if (!adapterRooms) return true; // can't verify — don't hide (fail-open)
      return (adapterRooms.get(m.roomId)?.size || 0) > 0;
    };

    // Shape into the "room card" format the frontend expects.
    const rooms = meetings.filter(isRoomActive).map((m: any) => ({
      id: String(m._id),
      roomId: m.roomId,
      title: m.title || 'Untitled Meeting',
      type: m.type || 'video',
      members: (m.attendees?.length || 0) + 1, // +1 for host
      host: m.host,
      attendees: m.attendees || [],
      startedAt: m.startedAt,
    }));

    // console.log(`[ActiveMeetings] ${meetings.length} live in DB → ${rooms.length} actually occupied`);
    res.status(200).json({ rooms });
  } catch (err: any) {
    res.status(500).json({ message: 'Failed to fetch active meetings', error: err.message });
  }
};

// ─── GET /api/v1/meetings ── List meetings for user ──────────────────────────

export const getMeetings = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const page = parseInt((req.query.page as string) || '1');
    const limit = parseInt((req.query.limit as string) || '20');
    const skip = (page - 1) * limit;

    // Incremental sync: with a `since` cursor, return only meetings touched after
    // it (updatedAt bumps when a meeting starts/ends or its transcript/summary/
    // action-items are written). Lets the mobile Agenda/History fetch deltas.
    const sinceRaw = typeof req.query.since === 'string' ? req.query.since : undefined;
    const sinceDate = sinceRaw ? new Date(sinceRaw) : null;
    const sinceValid = sinceDate && !isNaN(sinceDate.getTime());
    const serverTime = new Date();

    const meetings = await Meeting.find({
      $or: [{ host: userId }, { attendees: userId }],
      ...(sinceValid ? { updatedAt: { $gt: sinceDate } } : {}),
    })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('host', 'full_name username avatar')
      .populate('attendees', 'full_name username avatar')
      .populate('filesShared.uploadedBy', 'full_name username avatar')
      .lean();

    const decryptedMeetings = meetings.map((m: any) => ({
      ...m,
      summary: m.summary ? decryptText(m.summary) : m.summary,
      transcriptRaw: m.transcriptRaw ? decryptText(m.transcriptRaw) : m.transcriptRaw,
    }));

    res.status(200).json({ meetings: decryptedMeetings, page, limit, syncedAt: serverTime.toISOString(), incremental: !!sinceValid });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to fetch meetings', error: err.message });
  }
};

// ─── GET /api/v1/meetings/stats/:withUserId ────────────────────────────────────

export const getMeetingStatsWithUser = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const withUserId = String(req.params.withUserId || '');
    if (!mongoose.Types.ObjectId.isValid(withUserId)) {
      return res.status(400).json({ message: 'Invalid target user ID' });
    }

    const targetUserObjectId = new mongoose.Types.ObjectId(withUserId);
    const currentUserObjectId = new mongoose.Types.ObjectId(userId);

    const meetings = await Meeting.find({
      status: 'ended',
      $or: [
        { host: currentUserObjectId, attendees: targetUserObjectId },
        { host: targetUserObjectId, attendees: currentUserObjectId },
        { attendees: { $all: [currentUserObjectId, targetUserObjectId] } }
      ]
    })
      .sort({ startedAt: -1 })
      .populate('host', 'full_name username avatar')
      .populate('attendees', 'full_name username avatar')
      .lean();

    const count = meetings.length;
    res.status(200).json({ count, meetings });
  } catch (err: any) {
    res.status(500).json({ message: 'Failed to fetch meeting statistics', error: err.message });
  }
};

// ─── GET /api/v1/meetings/:id ─────────────────────────────────────────────────

export const getMeetingById = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const meeting = await Meeting.findOne({
      _id: req.params.id,
      $or: [{ host: userId }, { attendees: userId }],
    })
      .populate('host', 'full_name username avatar')
      .populate('attendees', 'full_name username avatar')
      .populate('actionItems.assignedTo', 'full_name username')
      .populate('filesShared.uploadedBy', 'full_name username avatar')
      .lean();

    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    // Carried-over action items: the still-pending items from the most recent
    // prior meeting of the same chat/group, so recurring meetings open with
    // last time's unfinished business front and center.
    let carriedOverActionItems: any[] = [];
    try {
      if ((meeting as any).chatId) {
        const prev = await Meeting.findOne({
          chatId: (meeting as any).chatId,
          status: 'ended',
          _id: { $ne: meeting._id },
          createdAt: { $lt: (meeting as any).createdAt },
        })
          .sort({ createdAt: -1 })
          .select('title endedAt actionItems')
          .populate('actionItems.assignedTo', 'full_name username')
          .lean();
        if (prev?.actionItems?.length) {
          carriedOverActionItems = prev.actionItems
            .filter((ai: any) => ai.status === 'pending')
            .map((ai: any) => ({ ...ai, fromMeeting: { id: prev._id, title: prev.title, endedAt: prev.endedAt } }));
        }
      }
    } catch (carryErr) {
      console.error('[Meeting] carried-over action items lookup failed:', carryErr);
    }

    const decryptedMeeting = {
      ...meeting,
      summary: (meeting as any).summary ? decryptText((meeting as any).summary) : (meeting as any).summary,
      transcriptRaw: (meeting as any).transcriptRaw ? decryptText((meeting as any).transcriptRaw) : (meeting as any).transcriptRaw,
      transcriptChunks: (meeting as any).transcriptChunks ? decryptChunks((meeting as any).transcriptChunks) : (meeting as any).transcriptChunks,
    };

    res.status(200).json({ meeting: decryptedMeeting, carriedOverActionItems });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to fetch meeting', error: err.message });
  }
};

// ─── POST /api/v1/meetings/:id/transcript ── Submit transcript chunks ─────────
// This is called in real-time from the client's SpeechRecognition events.
// It accumulates chunks in the DB as a background task throughout the call.

export const addTranscriptChunk = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    const rawChunks: Array<{ speaker?: string; speakerId?: string; text?: string; timestamp?: number }> =
      Array.isArray(req.body?.chunks) ? req.body.chunks : [req.body || {}];

    const normalizedChunks = rawChunks
      .filter((c) => typeof c?.text === 'string' && c.text.trim().length > 0)
      .map((c) => ({
        speaker: c.speaker || 'Unknown',
        // Attribute each chunk to the speaking user. Fall back to the authenticated
        // caller's id since Web Speech only captures the local user's own mic.
        speakerId: c.speakerId || String(userId || ''),
        text: encryptText(c.text!.trim()),
        timestamp: c.timestamp || Date.now(),
      }));

    if (normalizedChunks.length === 0) {
      return res.status(400).json({ message: 'text is required' });
    }

    // A speech-recognition chunk can land just after the client flips the meeting
    // to 'ended' during teardown (e.g. trailing words before the mic stops). Accept
    // it for a short grace window after endedAt instead of dropping it with a 404.
    const TRANSCRIPT_GRACE_MS = 15_000;
    const graceWindowStart = new Date(Date.now() - TRANSCRIPT_GRACE_MS);

    const meeting = await Meeting.findOneAndUpdate(
      {
        _id: req.params.id,
        $and: [
          { $or: [{ host: userId }, { attendees: userId }] },
          { $or: [{ status: 'live' }, { status: 'ended', endedAt: { $gte: graceWindowStart } }] },
        ],
      },
      {
        $push: {
          transcriptChunks: { $each: normalizedChunks },
        },
      },
      { returnDocument: 'after', select: '_id' }
    );

    if (!meeting) {
      return res
        .status(404)
        .json({ message: 'Live meeting not found or access denied' });
    }

    // 204 is preferred for fire-and-forget chunk saves (no body needed)
    res.status(204).end();
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to add transcript chunk', error: err.message });
  }
};

// ─── POST /api/v1/meetings/:id/speech ── A few seconds of the caller speaking ──
// Each participant uploads their own microphone, so the speaker is always known. The
// audio is transcribed within this request and deleted; only the text is kept.
export const addSpeech = async (req: Request, res: Response): Promise<any> => {
  const file = req.file;
  try {
    const user = (req as any).user;
    if (!file) return res.status(400).json({ message: 'audio is required' });
    const { isSttConfigured, transcribeSpeech } = await import('../utils/whisperService');
    if (!isSttConfigured()) return res.status(503).json({ message: 'Transcription is not set up on this server' });

    const mine = {
      _id: req.params.id,
      $and: [
        { $or: [{ host: user._id }, { attendees: user._id }] },
        { $or: [{ status: 'live' }, { status: 'ended', endedAt: { $gte: new Date(Date.now() - 60_000) } }] },
      ],
    };
    const meeting = await Meeting.findOne(mine).select('host attendees transcriptChunks').lean();
    if (!meeting) return res.status(404).json({ message: 'Live meeting not found or access denied' });

    const people = await User.find({ _id: { $in: [meeting.host, ...(meeting.attendees || [])] } }).select('full_name username').lean();
    const mySpeech = (meeting.transcriptChunks || []).filter((c) => c.speakerId === String(user._id));
    const language = /^[a-z]{2}$/.test(String(req.body.language || '')) ? String(req.body.language) : undefined;

    const text = await transcribeSpeech(file.path, {
      language,
      names: ['BubbleSpace', ...people.map((p: any) => p.full_name || p.username).filter(Boolean)],
      previousText: mySpeech.length ? decryptText(mySpeech[mySpeech.length - 1].text) : '',
    });
    const speaker = user.full_name || user.username || 'Participant';
    const timestamp = Number(req.body.startedAt) || Date.now();
    if (text) {
      await Meeting.updateOne(mine, {
        $push: { transcriptChunks: { speaker, speakerId: String(user._id), text: encryptText(text), timestamp } },
      });
    }
    res.status(200).json({ text, speaker, timestamp });
  } catch (err: any) {
    console.error('[Speech] Transcription failed:', err?.message || err);
    // Pass "slow down" through so the client waits and retries.
    res.status(err?.status === 429 ? 429 : 502).json({ message: 'Could not transcribe this audio' });
  } finally {
    if (file?.path) await fs.promises.unlink(file.path).catch(() => {});
  }
};

// ─── POST /api/v1/meetings/:id/files ── Log a file shared in the meeting ──────
// Called after a workspace file is uploaded so we record it against the meeting.

export const logSharedFile = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { fileId, name, fileType, fileSize, fileUrl, linkUrl, source } =
      req.body;

    if (!name) {
      return res.status(400).json({ message: 'name is required' });
    }

    const user = await User.findById(userId).select('full_name username');
    const uploadedByName = user?.full_name || user?.username || 'Unknown';

    const meeting = await Meeting.findOneAndUpdate(
      {
        _id: req.params.id,
        $or: [{ host: userId }, { attendees: userId }],
      },
      {
        $push: {
          filesShared: {
            fileId,
            name,
            fileType: fileType || 'file',
            fileSize,
            fileUrl,
            linkUrl,
            uploadedBy: userId,
            uploadedByName,
            sharedAt: new Date(),
            source: source || 'file_upload',
          },
        },
      },
      { returnDocument: 'after', select: 'filesShared' }
    );

    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found' });
    }

    const added = meeting.filesShared[meeting.filesShared.length - 1];
    res.status(201).json({ message: 'File logged to meeting', file: added });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to log shared file', error: err.message });
  }
};

// ─── GET /api/v1/meetings/:id/files ── List files shared in a meeting ─────────

export const getMeetingFiles = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;

    const meeting = await Meeting.findOne({
      _id: req.params.id,
      $or: [{ host: userId }, { attendees: userId }],
    })
      .select('title filesShared')
      .populate('filesShared.uploadedBy', 'full_name username avatar');

    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    res
      .status(200)
      .json({ title: meeting.title, files: meeting.filesShared });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to fetch meeting files', error: err.message });
  }
};

// ─── POST /api/v1/meetings/:id/screen-share/start ── Record start ─────────────

export const startScreenShare = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { shareType, label } = req.body; // shareType: 'screen' | 'window' | 'tab'

    const user = await User.findById(userId).select('full_name username');
    const sharedByName = user?.full_name || user?.username || 'Unknown';

    const meeting = await Meeting.findOneAndUpdate(
      {
        _id: req.params.id,
        $or: [{ host: userId }, { attendees: userId }],
        status: 'live',
      },
      {
        $push: {
          screenShares: {
            sharedBy: userId,
            sharedByName,
            shareType: shareType || 'screen',
            label: label || null,
            startedAt: new Date(),
          },
        },
      },
      { returnDocument: 'after' }
    );

    if (!meeting) {
      return res.status(404).json({ message: 'Live meeting not found' });
    }

    const session =
      meeting.screenShares[meeting.screenShares.length - 1];

    res
      .status(201)
      .json({ message: 'Screen share started', session });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to start screen share', error: err.message });
  }
};

// ─── PATCH /api/v1/meetings/:id/screen-share/:sessionId/end ── Record end ─────

export const endScreenShare = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    const { sessionId } = req.params;

    const meeting = await Meeting.findOne({
      _id: req.params.id,
      $or: [{ host: userId }, { attendees: userId }],
    });

    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const session = (meeting.screenShares as any).id(sessionId);
    if (!session) {
      return res
        .status(404)
        .json({ message: 'Screen share session not found' });
    }

    const endedAt = new Date();
    session.endedAt = endedAt;
    session.duration = Math.round(
      (endedAt.getTime() - new Date(session.startedAt).getTime()) / 1000
    );

    await meeting.save();

    res.status(200).json({ message: 'Screen share ended', session });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to end screen share', error: err.message });
  }
};

// ─── POST /api/v1/meetings/:id/email-transcript ── On-demand transcript email ──
export const emailTranscriptOnDemand = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user?._id;
    const meeting = await Meeting.findOne({ _id: req.params.id, $or: [{ host: userId }, { attendees: userId }] });
    if (!meeting) {
      res.status(404).json({ success: false, message: 'Meeting not found' });
      return;
    }

    const user = await User.findById(userId).select('email full_name username');
    if (!user?.email) {
      res.status(400).json({ success: false, message: 'Your account has no email address' });
      return;
    }

    const decryptedSummary = (meeting as any).summary ? decryptText((meeting as any).summary) : '';
    const rawTranscript = ((meeting as any).transcriptRaw ? decryptText((meeting as any).transcriptRaw) : '') ||
      ((meeting as any).transcriptChunks || [])
        .map((c: any) => `${c.speaker ? c.speaker + ': ' : ''}${decryptText(c.text)}`)
        .join('\n');

    if (!rawTranscript && !decryptedSummary) {
      res.status(400).json({ success: false, message: 'No transcript or summary available for this meeting' });
      return;
    }

    const { sendMeetingTranscriptEmail } = await import('../utils/mailer');
    await sendMeetingTranscriptEmail(
      user.email,
      user.full_name || user.username || 'Attendee',
      (meeting as any).title || 'Meeting',
      rawTranscript || '',
      decryptedSummary || '',
      ((meeting as any).actionItems || []).map((ai: any) => ({
        text: ai.text || String(ai),
        assignedToName: ai.assignedToName || undefined,
      }))
    );

    res.json({ success: true, message: 'Transcript emailed to ' + user.email });
  } catch (err: any) {
    console.error('[Meeting] email-transcript on-demand error:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to send email' });
  }
};

// ─── POST /api/v1/meetings/:id/end ── End meeting + AI background extraction ──

export const endMeeting = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const saveToStorage = req.body.saveToStorage !== false;
    const sendEmail = req.body.sendEmail !== false;

    const searchId = String(req.params.id);
    const isObjectId = mongoose.Types.ObjectId.isValid(searchId);

    const meeting = await Meeting.findOne({
      $or: [
        ...(isObjectId ? [{ _id: searchId }] : []),
        { roomId: searchId },
      ],
      $and: [{ $or: [{ host: userId }, { attendees: userId }] }],
    });

    if (!meeting)
      return res.status(404).json({ message: 'Meeting not found' });

    // Idempotent end: a call ends via several paths that can all fire near-together
    // (socket call_end → autoEnd, this HTTP /end, an empty-room check). Only the
    // FIRST transition from 'live' → 'ended' should broadcast, post the minutes
    // system message, and run the AI. A second call on an already-ended meeting
    // returns success without re-emitting — this is what stopped the "View
    // transcript" alert and the "minutes ready" chat message from stacking up, and
    // the "failed to end meeting" error from a double-end.
    if (meeting.status !== 'live') {
      // The socket usually ends the meeting a moment before this request arrives. The
      // person's own save/email choice still counts if the AI hasn't started.
      await Meeting.updateOne(
        { _id: meeting._id, aiStatus: 'pending' },
        { $set: { aiOptions: await applyTranscriptPolicy(meeting.chatId, { userId: String(userId), saveToStorage, sendEmail }) } }
      );
      return res.status(200).json({ message: 'Meeting already ended', meeting, alreadyEnded: true });
    }

    // A multi-party meeting only terminates for everyone when the host ends it.
    // A non-host calling /end is just leaving — keep the meeting 'live' for the
    // rest of the group instead of tearing it down under them. 1:1 calls (at most
    // one other attendee) keep the old phone-call semantics: either side ends it.
    const isHost = String(meeting.host) === String(userId);
    const isGroupMeeting = (meeting.attendees?.length || 0) >= 2;
    if (isGroupMeeting && !isHost) {
      return res.status(200).json({ message: 'Left meeting', meeting, left: true });
    }

    const endedAt = new Date();
    const duration = Math.round(
      (endedAt.getTime() - meeting.startedAt.getTime()) / 1000
    );

    // Compile raw transcript from accumulated real-time chunks (decrypting chunk texts)
    const rawTranscript =
      meeting.transcriptChunks
        ?.map(
          (c) => `${c.speaker ? c.speaker + ': ' : ''}${decryptText(c.text)}`
        )
        .join('\n') ||
      decryptText(req.body.transcriptRaw) ||
      '';

    // Mark as ended immediately — AI runs in background. Store transcriptRaw encrypted at rest.
    meeting.endedAt = endedAt;
    meeting.duration = duration;
    meeting.status = 'ended';
    meeting.transcriptRaw = encryptText(rawTranscript);
    meeting.aiStatus = 'pending';
    meeting.aiOptions = await applyTranscriptPolicy(meeting.chatId, { userId: String(userId), saveToStorage, sendEmail });
    await meeting.save();

    // Broadcast meeting_ended via socket immediately to terminate the view for all participants
    try {
      const { getIO, clearActiveCallsForRoom } = await import('../utils/socket');
      const io = getIO();
      // Free every participant's busy-call slot so they can ring/be rung again.
      clearActiveCallsForRoom(meeting.roomId);
      // Emit to both the roomId and each participant's personal room for cross-device delivery
      const endPayload = {
        roomId: meeting.roomId,
        meetingId: String(meeting._id),
        title: meeting.title,
        // summary/actionItems will be populated by background AI and re-emitted after
      };
      io.to(meeting.roomId).emit('meeting_ended', endPayload);
      // Also emit to each participant's personal user room so all their devices get it
      const allParticipantIds = [String(meeting.host), ...meeting.attendees.map((a: any) => String(a))];
      for (const pid of allParticipantIds) {
        io.to(pid).emit('meeting_ended', endPayload);
      }
      // Live Rooms list delta: tell org members + attendees to DROP this room
      // immediately so ended calls don't linger until the next 30s poll.
      const endedPayload = { action: 'ended', roomId: meeting.roomId };
      const hostUser = await User.findById(meeting.host).select('organization').lean();
      const orgId = (hostUser as any)?.organization;
      if (orgId) {
        const orgMembers = await User.find({ organization: orgId }).select('_id').lean();
        for (const m of orgMembers) io.to(String(m._id)).emit('meeting_room_update', endedPayload);
      }
      for (const pid of allParticipantIds) io.to(pid).emit('meeting_room_update', endedPayload);
      // console.log(`[Meeting] Broadcasted meeting_ended for room ${meeting.roomId} to ${allParticipantIds.length} participants`);
    } catch (socketErr) {
      console.error('[Meeting] Socket emit meeting_ended failed:', socketErr);
    }

    // Respond to client immediately so UI isn't blocked
    res.status(200).json({
      message: 'Meeting ended. AI analysis is running in the background.',
      meeting,
    });

    scheduleMeetingAI(String(meeting._id));
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to end meeting', error: err.message });
  }
};

// ─── Server safeguard: auto-end a meeting whose LiveKit room has emptied ──────
// Called from socket.ts after a grace period once the last socket leaves a
// meeting room (host disconnected without clicking End, or a network drop left
// nobody behind). Mirrors endMeeting's termination + background-AI path but
// has no req/res — it's invoked off the socket lifecycle, not an HTTP call.
export const autoEndMeetingByRoomId = async (roomId: string): Promise<void> => {
  try {
    const meeting = await Meeting.findOne({ roomId, status: 'live' });
    if (!meeting) return;

    const endedAt = new Date();
    const duration = Math.round(
      (endedAt.getTime() - meeting.startedAt.getTime()) / 1000
    );
    const rawTranscript =
      meeting.transcriptChunks
        ?.map((c) => `${c.speaker ? c.speaker + ': ' : ''}${decryptText(c.text)}`)
        .join('\n') || '';

    meeting.endedAt = endedAt;
    meeting.duration = duration;
    meeting.status = 'ended';
    meeting.transcriptRaw = encryptText(rawTranscript);
    meeting.aiStatus = 'pending';
    // No explicit user chose save/email preferences here — default to saving the
    // transcript to storage (so the history isn't silently lost) without emailing
    // anyone, since an unattended auto-end is not the same as a deliberate end.
    meeting.aiOptions = { userId: String(meeting.host), saveToStorage: true, sendEmail: false };
    await meeting.save();

    try {
      const { getIO, clearActiveCallsForRoom } = await import('../utils/socket');
      const io = getIO();
      clearActiveCallsForRoom(meeting.roomId);
      const endPayload = {
        roomId: meeting.roomId,
        meetingId: String(meeting._id),
        title: meeting.title,
      };
      io.to(meeting.roomId).emit('meeting_ended', endPayload);
      // Drop the room from everyone's "LIVE" list in real time.
      io.emit('meeting_room_update', { action: 'ended', roomId: meeting.roomId });
      const allParticipantIds = [String(meeting.host), ...meeting.attendees.map((a: any) => String(a))];
      for (const pid of allParticipantIds) {
        io.to(pid).emit('meeting_ended', endPayload);
      }
    } catch (socketErr) {
      console.error('[Meeting] autoEndMeetingByRoomId socket emit failed:', socketErr);
    }

    // console.log(`[Meeting] Auto-ended empty-room meeting ${meeting._id} (room ${roomId})`);

    scheduleMeetingAI(String(meeting._id));
  } catch (err) {
    console.error('[Meeting] autoEndMeetingByRoomId failed:', err);
  }
};

/** A group's admin-set transcript policy overrides the caller's own save/email choice. */
const applyTranscriptPolicy = async (
  chatId: any,
  options: { userId: string; saveToStorage: boolean; sendEmail: boolean }
) => {
  if (!chatId) return options;
  try {
    const convo = await Conversation.findById(chatId).select('isGroupChat transcriptPolicy').lean();
    const policy = (convo as any)?.isGroupChat ? (convo as any).transcriptPolicy : null;
    if (policy === 'off') return { ...options, saveToStorage: false, sendEmail: false };
    if (policy === 'save') return { ...options, saveToStorage: true, sendEmail: false };
    if (policy === 'email') return { ...options, saveToStorage: true, sendEmail: true };
  } catch (err) {
    console.error('[endMeeting] Failed to apply group transcript policy:', err);
  }
  return options;
};

// ─── Post-call AI queue ───────────────────────────────────────────────────────
// Everyone's last few seconds of speech are still uploading when a call ends.
const LAST_WORDS_MS = 15_000;
// A claim older than this belongs to a server that died part-way through.
const STALE_CLAIM_MS = 10 * 60_000;

/** Run the AI shortly after a call ends. On Vercel, the always-on backend's scheduler does it. */
const scheduleMeetingAI = (meetingId: string) => {
  if (process.env.VERCEL) return;
  setTimeout(() => { processMeetingAI(meetingId).catch(err => console.error('[Meeting AI] failed:', err)); }, LAST_WORDS_MS);
};

/** Speech in the order it was said, or the caption text sent by older clients. */
const compileTranscript = (meeting: any): string => {
  const spoken = [...(meeting.transcriptChunks || [])]
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .map((c) => `${c.speaker ? c.speaker + ': ' : ''}${decryptText(c.text)}`)
    .join('\n');
  return spoken || decryptText(meeting.transcriptRaw) || '';
};

/** Claim one ended meeting and process it. Safe to call from several servers at once. */
export const processMeetingAI = async (meetingId: string): Promise<boolean> => {
  const now = new Date();
  const meeting = await Meeting.findOneAndUpdate(
    {
      _id: meetingId,
      $or: [
        { aiStatus: 'pending' },
        { aiStatus: 'processing', aiClaimedAt: { $lt: new Date(now.getTime() - STALE_CLAIM_MS) } },
      ],
    },
    { $set: { aiStatus: 'processing', aiClaimedAt: now } },
    { returnDocument: 'after' }
  );
  if (!meeting) return false;

  const transcript = compileTranscript(meeting);
  await Meeting.updateOne({ _id: meeting._id }, { $set: { transcriptRaw: encryptText(transcript) } });
  const { userId, saveToStorage = true, sendEmail = false } = meeting.aiOptions || {};
  await runBackgroundMeetingAI(meeting, transcript, userId || String(meeting.host), saveToStorage, sendEmail);
  await Meeting.updateOne({ _id: meeting._id }, { $set: { aiStatus: 'done' } });
  return true;
};

/** Pick up calls that ended on Vercel, or while this server was asleep. */
export const processPendingMeetings = async (): Promise<number> => {
  const now = Date.now();
  const waiting = await Meeting.find({
    $or: [
      { aiStatus: 'pending', endedAt: { $lt: new Date(now - LAST_WORDS_MS) } },
      { aiStatus: 'processing', aiClaimedAt: { $lt: new Date(now - STALE_CLAIM_MS) } },
    ],
  }).select('_id').sort({ endedAt: 1 }).limit(5).lean();
  let done = 0;
  for (const m of waiting) if (await processMeetingAI(String(m._id))) done++;
  return done;
};

// Helper to execute all post-meeting background AI extraction tasks (summaries, actions, docs, notifications)
export const runBackgroundMeetingAI = async (
  meeting: any,
  rawTranscript: string,
  userId: string,
  saveToStorage: boolean,
  sendEmail: boolean
) => {
  try {
    const allParticipants = [meeting.host, ...meeting.attendees];

    // Stop the audio recording now that the meeting ended (unconditional — halts
    // egress and its cost even when live captions were sufficient).
    if (meeting.egressId) {
      try {
        const { stopRoomAudioEgress } = await import('../utils/livekitEgress');
        await stopRoomAudioEgress(meeting.egressId);
      } catch (stopErr) {
        console.error('[Meeting AI] Failed to stop egress:', stopErr);
      }
    }

    // ── Non-successful 1:1 call short-circuit ───────────────────────────────────
    // A declined or never-answered voice/video call has nothing to transcribe or
    // summarize. Post a clean "Declined"/"Missed" call-log entry into the chat and
    // skip the entire AI pipeline (Whisper, intelligence, tasks, brain ingestion,
    // "action items extracted" notifications) — that pipeline is what used to leave
    // the "📝 Meeting minutes ready … 0 action items" clutter on empty calls.
    const wasAnswered = !!meeting.answeredAt;
    const wasDeclined = !!meeting.declinedAt;
    const isOneToOneCall = meeting.type === 'voice' || meeting.type === 'video';
    const nobodyElseJoined = whoJoined(meeting).every(id => id === String(meeting.host));
    const noTranscript = (rawTranscript || '').trim().length < 40;
    const unansweredCall = isOneToOneCall && !wasAnswered && nobodyElseJoined && noTranscript;

    if (meeting.chatId && (wasDeclined || unansweredCall)) {
      try {
        const already = await Message.findOne({
          chat: meeting.chatId,
          message_type: 'call',
          'call_metadata.meetingId': String(meeting._id),
        }).select('_id').lean();

        if (!already) {
          const callType = meeting.type === 'video' ? 'video' : 'voice';
          const status = wasDeclined ? 'declined' : 'missed';
          const callMessage = await Message.create({
            chat: meeting.chatId,
            sender: meeting.host,
            content: callType === 'video' ? 'Video call' : 'Voice call',
            message_type: 'call',
            call_metadata: {
              callType,
              duration: 0,
              status,
              hasMinutes: false,
              meetingId: String(meeting._id),
            },
            is_announcement: true,
          });

          await Conversation.findByIdAndUpdate(meeting.chatId, {
            latestMessage: callMessage._id,
          });

          try {
            const { getIO } = await import('../utils/socket');
            getIO().to(String(meeting.chatId)).emit('new_message', callMessage);
          } catch (_) { /* silent */ }
        }
      } catch (chatErr) {
        console.error('[Call Log] Failed to post missed/declined call entry:', chatErr);
      }
      return;
    }

    // BACKSTOP: if live speech-recognition produced little/no transcript (e.g. the
    // call was on Safari/Firefox/mobile), transcribe the LiveKit Egress recording
    // via Whisper so every meeting still yields a transcript. No-ops until Egress
    // is enabled and meeting.recordingKey is set.
    if ((!rawTranscript || rawTranscript.trim().length < 20) && meeting.recordingKey) {
      try {
        // Give LiveKit a moment to finalize + upload the recording to S3.
        await new Promise((r) => setTimeout(r, 6000));
        const { transcribeMeetingRecording } = await import('../utils/livekitEgress');
        const fromAudio = await transcribeMeetingRecording(meeting.recordingKey);
        if (fromAudio && fromAudio.trim()) {
          rawTranscript = fromAudio;
          await Meeting.findByIdAndUpdate(meeting._id, { $set: { transcriptRaw: encryptText(fromAudio) } });
          // console.log(`[Meeting AI] Transcribed Egress recording for meeting ${meeting._id} (${fromAudio.length} chars).`);
        }
      } catch (whisperErr) {
        console.error('[Meeting AI] Egress transcription failed:', whisperErr);
      }
    }

    const intelligence = await extractMeetingIntelligence(
      rawTranscript,
      meeting.attendeeNames || []
    );

    const hasTranscript = (rawTranscript || '').trim().length >= 40;
    const { isPrivate, present, missed } = await recapPeople(meeting);

    // Resolve action items → map names to user IDs
    const resolvedActionItems = await Promise.all(
      intelligence.actionItems.map(async (ai) => {
        let assignedTo: any = undefined;
        if (ai.assignedToName) {
          const found = await User.findOne({
            $or: [
              {
                full_name: {
                  $regex: ai.assignedToName,
                  $options: 'i',
                },
              },
              {
                username: {
                  $regex: ai.assignedToName,
                  $options: 'i',
                },
              },
            ],
            _id: { $in: [...meeting.attendees, meeting.host] },
          }).select('_id');
          if (found) assignedTo = found._id;
        }
        return {
          text: ai.text,
          assignedToName: ai.assignedToName,
          assignedTo,
          status: 'pending',
        };
      })
    );

    // Persist AI results (summary encrypted at rest)
    await Meeting.findByIdAndUpdate(meeting._id, {
      $set: {
        summary: encryptText(intelligence.summary),
        actionItems: resolvedActionItems,
      },
    });

    // Auto-create synced Calendar tasks. Re-processing (scheduler catch-up or a
    // manual regenerate) must not duplicate: remove this meeting's previously
    // auto-created tasks that are still open — completed ones are kept as history.
    await Task.deleteMany({
      meetingRef: meeting._id,
      source: 'meeting',
      status: { $nin: ['done', 'cancelled'] },
    }).catch((err: any) => console.error('[Meeting AI] stale task cleanup failed:', err));

    const createdTasks = [];
    for (const ai of resolvedActionItems) {
      if (ai.text) {
        const task = await Task.create({
          user_id: ai.assignedTo || meeting.host,
          assignedTo: ai.assignedTo,
          assignedToName: ai.assignedToName,
          type: 'synced',
          source: 'meeting',
          meetingRef: meeting._id,
          title: ai.text,
          description: `From meeting: ${meeting.title}`,
          start_time: new Date(),
          end_time: new Date(Date.now() + 24 * 60 * 60 * 1000),
          priority: 'medium',
          status: 'todo',
        });
        createdTasks.push(task);
        // Link the meeting's action item back to its Task so status changes can be
        // mirrored both ways (see updateTask's meeting sync).
        (ai as any).taskRef = task._id;

        if (ai.assignedTo) {
          await createNotification({
            recipient: ai.assignedTo,
            sender: meeting.host,
            type: 'meeting_action_item',
            title: 'New action item assigned',
            body: `From meeting "${meeting.title}": ${ai.text}`,
            entityId: String(task._id),
            entityType: 'Task',
          });
        }
      }
    }

    // Persist the taskRef linkage onto Meeting.actionItems (they were saved above
    // before the Tasks existed).
    if (createdTasks.length > 0) {
      await Meeting.findByIdAndUpdate(meeting._id, {
        $set: { actionItems: resolvedActionItems },
      });
    }

    // Find organization for meeting host and save Minutes as a .md document to storage center
    const hostUser = await User.findById(meeting.host);
    let org = null;
    if (hostUser) {
      const { resolveUserOrg } = await import('../utils/orgResolver');
      org = await resolveUserOrg(hostUser);
    }

    // Everyone in the organisation can open this document, so private calls never get one.
    // Their transcript and summary stay with the call, where only its people can open them.
    if (org && saveToStorage && !isPrivate && hasTranscript) {
      try {
        const { OrgDocument } = await import('../models/orgDocument');
        const minutesTitle = `Meeting Minutes: ${meeting.title}`;
        const formattedActionItems = resolvedActionItems
          .map((ai) => `- ${ai.text} (Assigned to: ${ai.assignedToName || 'Unassigned'})`)
          .join('\n');
        const minutesContent = `# Meeting Minutes: ${meeting.title}\n\n**Date:** ${new Date().toLocaleDateString()}\n**Duration:** ${meeting.duration ? Math.floor(meeting.duration / 60) + ' minutes' : 'unknown'}\n\n## Summary\n${intelligence.summary}\n\n## Action Items\n${formattedActionItems || 'None'}`;

        await OrgDocument.create({
          title: minutesTitle,
          content: encryptText(minutesContent),
          department: 'general',
          accessLevel: 'public',
          createdBy: meeting.host,
          organizationId: org._id,
          tags: ['minutes', 'meeting', meeting.title.toLowerCase()],
        });
        // console.log(`[Meeting AI] Saved meeting minutes as OrgDocument for org: ${org.name}`);
      } catch (docErr) {
        console.error('[Meeting AI] Failed to save minutes document:', docErr);
      }
    }

    // People who were in the call get the transcript and the summary. People who were
    // invited but didn't make it get the summary only. Nobody else is emailed.
    if (sendEmail && hasTranscript) {
      const { sendMeetingTranscriptEmail, sendMeetingRecapEmail } = await import('../utils/mailer');
      const items = resolvedActionItems.map(ai => ({ text: ai.text, assignedToName: ai.assignedToName }));
      for (const person of await recapRecipients(present)) {
        try {
          await sendMeetingTranscriptEmail(person.email!, person.full_name || person.username || 'there', meeting.title, rawTranscript, intelligence.summary, items);
        } catch (emailErr) {
          console.error('[Meeting Email] Failed sending transcript email:', emailErr);
        }
      }
      // Without an AI summary the fallback text is a piece of the transcript, which isn't theirs to see.
      if (intelligence.summarised) {
        for (const person of await recapRecipients(missed)) {
          try {
            await sendMeetingRecapEmail(person.email!, person.full_name || person.username || 'there', meeting.title, intelligence.summary, items);
          } catch (recapErr) {
            console.error('[Meeting Email] Failed sending recap to someone who missed the meeting:', recapErr);
          }
        }
      }
    }

    // Push transcript + summary through the unified brain event bus.
    // The listener handles chunking, embedding, Pinecone upsert, OrgDocument save,
    // and expertise-radar updates — keeping a single ingestion code path.
    // Private calls are left out, as are transcripts the host chose not to keep.
    if (org && hasTranscript && saveToStorage && !isPrivate) {
      try {
        const { brainEventBus } = await import('../utils/brainEventListener');
        brainEventBus.emit('meeting_ended', {
          meetingId: String(meeting._id),
          organizationId: String(org._id),
          hostId: String(meeting.host),
          title: meeting.title,
          transcript: rawTranscript,
          summary: intelligence.summary || '',
          tags: ['transcript', 'meeting', meeting.title.toLowerCase()],
        });
      } catch (busErr) {
        console.error('[Meeting Brain] Failed to emit meeting_ended:', busErr);
      }
    }

    // Drop a WhatsApp/Signal-style CALL LOG entry into the originating chat — a
    // call icon + type + duration + time, tappable to view the transcript when one
    // was captured. This replaces the old "📝 Meeting minutes ready … 0 action
    // items" clutter; an empty call still logs a clean entry (like WhatsApp) but
    // carries no minutes link. Idempotent: at most one call entry per meeting even
    // if the end flow races across end-paths.
    const hasContent = hasTranscript || resolvedActionItems.length > 0;
    if (meeting.chatId) {
      try {
        const already = await Message.findOne({
          chat: meeting.chatId,
          message_type: 'call',
          'call_metadata.meetingId': String(meeting._id),
        }).select('_id').lean();

        if (!already) {
          const baseUrl = process.env.API_PUBLIC_URL || process.env.BASE_URL || '';
          const transcriptUrl = `${baseUrl}/api/v1/meetings/${meeting._id}/transcript.md`;
          const callType = meeting.type === 'video' ? 'video' : 'voice';
          const label = callType === 'video' ? 'Video call' : 'Voice call';

          // Talk time counts from pickup (answeredAt) to end, not from the ring —
          // falls back to the full meeting duration for group/scheduled meetings
          // that have no explicit answer event.
          const talkDuration = meeting.answeredAt && meeting.endedAt
            ? Math.max(0, Math.round((new Date(meeting.endedAt).getTime() - new Date(meeting.answeredAt).getTime()) / 1000))
            : (meeting.duration || 0);

          const callMessage = await Message.create({
            chat: meeting.chatId,
            sender: meeting.host,
            content: label,
            message_type: 'call',
            ...(hasContent ? { mediaUrl: transcriptUrl, mediaType: 'file' } : {}),
            call_metadata: {
              callType,
              duration: talkDuration,
              status: 'completed',
              hasMinutes: hasContent,
              meetingId: String(meeting._id),
            },
            is_announcement: true,
          });

          await Conversation.findByIdAndUpdate(meeting.chatId, {
            latestMessage: callMessage._id,
          });

          try {
            const { getIO } = await import('../utils/socket');
            const io = getIO();
            io.to(String(meeting.chatId)).emit('new_message', callMessage);
          } catch (_) { /* silent */ }
        }
      } catch (chatErr) {
        console.error('[Call Log] Failed to post call entry:', chatErr);
      }
    }

    // Re-broadcast meeting_ended with AI intelligence for live UI updates
    try {
      const { getIO } = await import('../utils/socket');
      const io = getIO();
      const enrichedPayload = {
        roomId: meeting.roomId,
        meetingId: String(meeting._id),
        title: meeting.title,
        summary: intelligence.summary,
        actionItems: resolvedActionItems.map(ai => ({ text: ai.text, assignedToName: ai.assignedToName })),
        rawTranscript,
      };
      io.to(meeting.roomId).emit('meeting_ended', enrichedPayload);
      const allParticipantIds2 = [String(meeting.host), ...meeting.attendees.map((a: any) => String(a))];
      for (const pid of allParticipantIds2) {
        io.to(pid).emit('meeting_ended', enrichedPayload);
        // Action-item Tasks were just created in the background — nudge the
        // Updates/Action Items tab to refetch so they appear without a reload.
        io.to(pid).emit('updates_changed', { kind: 'task', id: String(meeting._id) });
      }
    } catch (_) { /* silent */ }

    // Notify all participants that minutes are ready
    for (const participantId of allParticipants) {
      if (String(participantId) !== String(userId)) {
        await createNotification({
          recipient: participantId,
          sender: userId,
          type: 'meeting_ended',
          title: `Meeting ended: ${meeting.title}`,
          body: `${resolvedActionItems.length} action items were extracted. Check your Calendar.`,
          entityId: String(meeting._id),
          entityType: 'Meeting',
        });
      }
    }

    await logActivity({
      actor: userId,
      action: 'meeting_ended',
      entityId: String(meeting._id),
      entityType: 'Meeting',
      entityLabel: meeting.title,
      metadata: {
        duration: meeting.duration || 0,
        actionItemCount: resolvedActionItems.length,
        tasksCreated: createdTasks.length,
      },
    });
  } catch (bgErr) {
    console.error('[Meeting AI] Background extraction failed:', bgErr);
  }
};

// ─── POST /api/v1/meetings/:id/transcribe-upload ── Transcribe uploaded recording ──
export const transcribeUpload = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    if (!req.file) {
      return res.status(400).json({ message: 'No audio file uploaded' });
    }
    const searchId = String(req.params.id);
    const isObjectId = mongoose.Types.ObjectId.isValid(searchId);

    let meeting = await Meeting.findOne({
      $or: [
        ...(isObjectId ? [{ _id: searchId }] : []),
        { roomId: searchId },
      ],
    });

    // If meeting is not found, check if this is a scheduled meeting task
    if (!meeting && isObjectId) {
      const task = await Task.findOne({
        _id: searchId,
        $or: [{ user_id: userId }, { assignedTo: userId }],
      });
      if (task && task.type === 'meeting') {
        meeting = await Meeting.create({
          roomId: String(task._id),
          title: task.title,
          host: task.user_id,
          type: task.meetingType || 'video',
          attendees: task.recipients || [],
          attendeeNames: [],
          startedAt: task.start_time || new Date(),
          status: 'ended',
        });
        task.meetingRef = meeting._id;
        await task.save();
      }
    }

    if (!meeting) {
      return res.status(404).json({ message: 'Meeting or Meeting-Task not found' });
    }

    // Parse speakerNames
    let speakerNames: string[] = [];
    try {
      if (req.body.speakerNames) {
        if (typeof req.body.speakerNames === 'string') {
          try {
            speakerNames = JSON.parse(req.body.speakerNames);
          } catch (_) {
            speakerNames = req.body.speakerNames.split(',').map((s: string) => s.trim());
          }
        } else if (Array.isArray(req.body.speakerNames)) {
          speakerNames = req.body.speakerNames;
        }
      }
    } catch (err) {
      console.warn('[transcribeUpload] Failed to parse speakerNames:', err);
    }

    // Resolve speakerNames if empty
    if (speakerNames.length === 0) {
      const hostUser = await User.findById(meeting.host).select('full_name username');
      const attendeeUsers = await User.find({ _id: { $in: meeting.attendees } }).select('full_name username');
      speakerNames = [
        hostUser ? (hostUser.full_name || hostUser.username || 'Host') : 'Host',
        ...attendeeUsers.map(u => u.full_name || u.username || 'Attendee')
      ];
    }

    // Call whisperService to transcribe. It attributes a speaker only when the
    // recording has a single known participant; a mixed/composite recording stays
    // unattributed rather than guessed.
    const { transcribeWithTimestamps } = await import('../utils/whisperService');
    const chunks = await transcribeWithTimestamps(req.file.path, speakerNames);

    // Keep the truthful speaker (may be undefined for mixed audio) — do NOT rotate
    // names per chunk, which fabricated confidently-wrong attribution.
    const annotatedChunks = chunks.map((chunk) => ({
      speaker: chunk.speaker,
      text: chunk.text,
      timestamp: chunk.timestamp || Date.now(),
    }));

    const rawTranscript = annotatedChunks
      .map(c => `${c.speaker ? c.speaker + ': ' : ''}${c.text}`)
      .join('\n');

    // Overwrite meeting transcript fields
    meeting.transcriptChunks = encryptChunks(annotatedChunks);
    meeting.transcriptRaw = encryptText(rawTranscript);
    meeting.status = 'ended';
    meeting.endedAt = new Date();
    if (!meeting.duration && chunks.length > 0) {
      const maxTime = Math.max(...chunks.map(c => c.timestamp || 0));
      meeting.duration = maxTime > 0 ? maxTime : undefined;
    }
    await meeting.save();

    // Trigger the background AI intelligence
    setImmediate(async () => {
      await runBackgroundMeetingAI(meeting, rawTranscript, String(userId), true, true);
    });

    res.status(200).json({
      message: 'Audio transcribed and saved successfully. AI processing in progress.',
      transcriptRaw: rawTranscript,
      transcriptChunks: annotatedChunks,
    });
  } catch (err: any) {
    console.error('[transcribeUpload] Error:', err);
    res.status(500).json({ message: 'Failed to transcribe uploaded recording', error: err.message });
  }
};

// ─── GET /api/v1/meetings/:id/action-items ────────────────────────────────────

export const getMeetingActionItems = async (
  req: Request,
  res: Response
): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    const meeting = await Meeting.findOne({
      _id: req.params.id,
      $or: [{ host: userId }, { attendees: userId }],
    })
      .select('title actionItems summary')
      .populate('actionItems.assignedTo', 'full_name username avatar');

    if (!meeting)
      return res.status(404).json({ message: 'Meeting not found' });

    res.status(200).json({
      title: meeting.title,
      summary: decryptText(meeting.summary),
      actionItems: meeting.actionItems,
    });
  } catch (err: any) {
    res
      .status(500)
      .json({ message: 'Failed to fetch action items', error: err.message });
  }
};

// ─── GET /api/v1/meetings/:id/transcript.md ──────────────────────────────────
// Returns the meeting transcript as a markdown document. Only the host and
// attendees may download.
export const downloadTranscriptMarkdown = async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = (req as any).user?._id;
    const meeting = await Meeting.findOne({
      _id: req.params.id,
      $or: [{ host: userId }, { attendees: userId }],
    })
      .populate('host', 'full_name username')
      .populate('attendees', 'full_name username');

    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const hostName = (meeting.host as any)?.full_name || (meeting.host as any)?.username || 'Host';
    const attendeeLines = ((meeting.attendees as any[]) || [])
      .map((a) => `- ${a.full_name || a.username || 'Attendee'}`)
      .join('\n');

    const chunks = meeting.transcriptChunks || [];
    const fmtTimestamp = (ts?: number) => {
      if (!ts) return '';
      const seconds = Math.floor(ts / 1000);
      const m = Math.floor(seconds / 60);
      const s = seconds % 60;
      return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}]`;
    };

    const transcriptBody = chunks.length > 0
      ? chunks
        .map((c) => `${fmtTimestamp(c.timestamp)} **${c.speaker || 'Speaker'}**: ${decryptText(c.text)}`)
        .join('\n\n')
      : (meeting.transcriptRaw ? decryptText(meeting.transcriptRaw) : '_No transcript captured._');

    const decisions = ''; // future: surface meeting.summary structured decisions
    const actionItems = (meeting.actionItems || [])
      .map((a) => `- ${a.text}${a.assignedToName ? ` — _${a.assignedToName}_` : ''}`)
      .join('\n');

    const md = [
      `# ${meeting.title}`,
      ``,
      `**Host:** ${hostName}  `,
      `**Date:** ${meeting.startedAt.toISOString().slice(0, 10)}  `,
      meeting.endedAt ? `**Ended:** ${meeting.endedAt.toISOString()}  ` : '',
      ``,
      `## Attendees`,
      attendeeLines || '_No attendees recorded._',
      ``,
      `## Summary`,
      (meeting.summary ? decryptText(meeting.summary) : '_Summary not yet generated._'),
      ``,
      decisions ? `## Decisions\n${decisions}\n` : '',
      `## Action Items`,
      actionItems || '_None._',
      ``,
      `## Transcript`,
      transcriptBody,
      ``,
    ]
      .filter((l) => l !== undefined)
      .join('\n');

    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${meeting.title.replace(/[^a-z0-9-_ ]/gi, '_')}.md"`
    );
    return res.status(200).send(md);
  } catch (err: any) {
    return res.status(500).json({ message: 'Failed to render transcript', error: err.message });
  }
};