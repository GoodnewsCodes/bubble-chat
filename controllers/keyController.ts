import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Device } from '../models/device';
import { OneTimePreKey } from '../models/preKeyBundle';
import { OneTimeKyberPreKey } from '../models/oneTimeKyberPreKey';
import { SenderKeyDistribution } from '../models/senderKeyDistribution';
import { KeyBackup } from '../models/keyBackup';
import { Conversation } from '../models/conversations';
import { User } from '../models/users';
import { getAidaBotUser } from './aidaController';
import { getIO } from '../utils/socket';
import { AIDA_DEVICE_ID, publishAidaKey } from '../utils/aidaKey';
import { uploadToFilebase, deleteFromFilebase } from '../utils/filebase';
import { signFileUrl } from '../utils/fileLock';
import { allKeyIds, fingerprint } from '../utils/encryption';
import * as fs from 'fs';

export interface AuthRequest extends Request {
  user?: any;
  io?: any;
}

/**
 * Signal-protocol key directory.
 *
 * The server is a blind relay: it stores ONLY public prekey material, opaque
 * sender-key distribution blobs, and opaque encrypted backups. It never sees a
 * private key or any plaintext. Every route here is JWT-authenticated (mounted
 * behind passport in keyRoutes).
 */

const MIN_ONE_TIME_PREKEYS = 10; // tell the client to replenish below this
const MAX_PREKEYS_PER_UPLOAD = 200;
const BACKUP_MAX_ATTEMPTS = 10;
const BACKUP_LOCK_MS = 15 * 60 * 1000;

// ─── Device registration ──────────────────────────────────────────────────────

/** POST /keys/devices — register (or re-register) THIS device's public keys. */
export const registerDevice = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const {
      deviceId, registrationId, identityKey,
      signedPreKey, kyberPreKey, oneTimePreKeys,
      name, platform, protocol,
    } = req.body || {};

    const isWebEcdh = protocol === 'web-ecdh-v1';
    const isMobileNacl = protocol === 'mobile-nacl-v1';
    const knownProtocol = isWebEcdh || isMobileNacl;
    if (!deviceId || typeof registrationId !== 'number' || !identityKey ||
        (!knownProtocol && (!signedPreKey?.keyId || !signedPreKey?.publicKey || !signedPreKey?.signature))) {
      res.status(400).json({ message: 'deviceId, registrationId, identityKey and a signed prekey are required' });
      return;
    }

    if (deviceId === AIDA_DEVICE_ID) { res.status(400).json({ message: 'Invalid deviceId' }); return; }
    const before = await Device.findOne({ userId, deviceId }).select('identityKey revokedAt').lean();
    // An iPhone keeps its device id when the app is deleted and installed again, but not its keys.
    const resetKeys = !!before && before.identityKey !== identityKey;
    const isNew = !before || !!before.revokedAt || resetKeys;

    // Housekeeping: Cap each user at 5 active devices. Browsers come and go (cleared data, a new
    // laptop), and one that can't register can never read a message, so the browser unused for
    // longest makes room. It registers again by itself if it is ever opened.
    const others = await Device.find({
      userId,
      $or: [{ revokedAt: { $exists: false } }, { revokedAt: null }],
      deviceId: { $ne: deviceId },
    }).select('platform').sort({ lastSeenAt: 1 }).lean();
    if (others.length >= 5) {
      const unused = others.find((d) => d.platform === 'web');
      if (!unused) {
        res.status(400).json({ message: 'Maximum 5 active devices per user reached. Please revoke an unused device.' });
        return;
      }
      await Device.updateOne({ _id: unused._id }, { revokedAt: new Date() });
    }

    // Verify prekey signature for Signal protocol
    if (protocol === 'signal' && signedPreKey?.signature) {
      try {
        // The web puts its Ed25519 signing key in front of the signature, because identityKey is
        // the X25519 form of that key. Recipients check that the two match.
        const spkPub = Buffer.from(signedPreKey.publicKey, 'base64');
        const signature = Buffer.from(signedPreKey.signature, 'base64');
        const combined = signature.length === 96;
        const idPub = combined ? signature.subarray(0, 32) : Buffer.from(identityKey, 'base64');
        const spkSig = combined ? signature.subarray(32) : signature;
        if (idPub.length === 32 && spkSig.length === 64) {
          const nacl = await import('tweetnacl');
          const ok = nacl.default.sign.detached.verify(new Uint8Array(spkPub), new Uint8Array(spkSig), new Uint8Array(idPub));
          if (!ok) {
            res.status(400).json({ message: 'Prekey signature invalid' });
            return;
          }
        }
      } catch (err) {
        console.warn('[KeyController] Signature verification error:', err);
      }
    }

    // The web client uses a standards-based ECDH transport envelope; the mobile
    // client uses TweetNaCl X25519. Both only store the public identity key —
    // private keys never leave the device. Signal clients supply a full signed prekey.
    const effectiveSignedPreKey = signedPreKey || {
      keyId: 1,
      publicKey: identityKey,
      signature: isWebEcdh ? 'web-ecdh-v1' : 'mobile-nacl-v1',
    };

    // Messages started with one of the old one-time keys could never be opened.
    if (resetKeys) {
      await Promise.all([OneTimePreKey.deleteMany({ userId, deviceId }), OneTimeKyberPreKey.deleteMany({ userId, deviceId })]);
    }

    const device = await Device.findOneAndUpdate(
      { userId, deviceId },
      {
        $set: {
          userId,
          deviceId,
          registrationId,
          identityKey,
          signedPreKey: {
            keyId: effectiveSignedPreKey.keyId,
            publicKey: effectiveSignedPreKey.publicKey,
            signature: effectiveSignedPreKey.signature,
            createdAt: new Date(),
          },
          ...(kyberPreKey?.keyId && kyberPreKey?.publicKey ? {
            kyberPreKey: {
              keyId: kyberPreKey.keyId,
              publicKey: kyberPreKey.publicKey,
              signature: kyberPreKey.signature,
              createdAt: new Date(),
            },
          } : {}),
          name: name || '',
          platform,
          protocol: isWebEcdh ? 'web-ecdh-v1' : isMobileNacl ? 'mobile-nacl-v1' : 'signal',
          lastSeenAt: new Date(),
        },
        $unset: { revokedAt: 1 },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    // Seed the one-time prekey pool. Re-register replaces the pool for this device.
    if (Array.isArray(oneTimePreKeys) && oneTimePreKeys.length) {
      await OneTimePreKey.deleteMany({ userId, deviceId });
      await insertOneTimePreKeys(userId, deviceId, oneTimePreKeys);
    }

    if (isNew) {
      // Their other devices show it, in case it wasn't them.
      try { (req.io || getIO()).to(String(userId)).emit('devices_changed', { userId: String(userId) }); } catch { /* sockets are on the other server */ }
    }
    res.status(201).json({ message: 'Device registered', deviceId: device.deviceId });
  } catch (error: any) {
    if (error?.code === 11000) { res.status(409).json({ message: 'Device already registered' }); return; }
    res.status(500).json({ message: error.message });
  }
};

/** GET /keys/devices/:userId — list a user's active devices (public identity only). */
export const listDevices = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = String(req.params.userId);
    if (!mongoose.Types.ObjectId.isValid(userId)) { res.status(400).json({ message: 'Invalid userId' }); return; }
    const devices = await Device.find({
      userId,
      $or: [{ revokedAt: { $exists: false } }, { revokedAt: null }],
    })
      .select('deviceId registrationId identityKey platform protocol name isBrain lastSeenAt createdAt')
      .lean();
    res.status(200).json({ devices });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/** DELETE /keys/devices/:deviceId — revoke one of the CALLER's own devices. */
export const revokeDevice = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const { deviceId } = req.params;
    const device = await Device.findOneAndUpdate(
      { userId, deviceId },
      { revokedAt: new Date() },
      { returnDocument: 'after' }
    );
    if (!device) { res.status(404).json({ message: 'Device not found' }); return; }
    await OneTimePreKey.deleteMany({ userId, deviceId });
    await OneTimeKyberPreKey.deleteMany({ userId, deviceId });

    // Emit devices_changed event to peers who share a chat with this user
    try {
      const convos = await Conversation.find({ users: userId }).select('users').lean();
      const peerIds = [...new Set(convos.flatMap(c => (c.users || []).map((u: any) => String(u))))];
      const io = req.io || getIO();
      for (const peerId of peerIds) {
        io.to(peerId).emit('devices_changed', { userId: String(userId), revokedDeviceId: deviceId });
      }
    } catch {}

    res.status(200).json({ message: 'Device revoked' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/** GET /keys/aida — where to address messages in groups that switched Aida on. */
export const getAidaKey = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const bot = await getAidaBotUser();
    const identityKey = await publishAidaKey(bot._id);
    if (!identityKey) {
      res.status(503).json({ code: 'AIDA_UNCONFIGURED', message: 'Aida can’t be switched on in groups on this server yet.' });
      return;
    }
    res.status(200).json({ userId: String(bot._id), deviceId: AIDA_DEVICE_ID, identityKey });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ─── Prekey bundles ───────────────────────────────────────────────────────────

/**
 * GET /keys/:userId/bundle[?deviceId=] — fetch prekey bundle(s) to start a
 * session. Consumes ONE one-time prekey per returned device (deleted so no two
 * sessions reuse it). Omitting deviceId returns a bundle for EVERY device of the
 * user (multi-device fan-out). Bundles are public — any authenticated user may
 * fetch another user's bundle to message them (incl. unknown/unsaved contacts).
 */
export const getPreKeyBundle = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = String(req.params.userId);
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    if (!mongoose.Types.ObjectId.isValid(userId)) { res.status(400).json({ message: 'Invalid userId' }); return; }

    const query: any = {
      userId,
      $or: [{ revokedAt: { $exists: false } }, { revokedAt: null }],
    };
    if (deviceId) query.deviceId = deviceId;
    const devices = await Device.find(query).lean();
    if (!devices.length) { res.status(404).json({ message: 'No devices for user' }); return; }

    const bundles = [];
    for (const d of devices) {
      // Atomically pop the oldest one-time prekey; fall back to signed-only.
      const otp = await OneTimePreKey.findOneAndDelete(
        { userId, deviceId: d.deviceId },
        { sort: { createdAt: 1 } }
      ).lean();
      const kyberOtp = await OneTimeKyberPreKey.findOneAndDelete(
        { userId, deviceId: d.deviceId },
        { sort: { createdAt: 1 } }
      ).lean();
      bundles.push({
        deviceId: d.deviceId,
        registrationId: d.registrationId,
        identityKey: d.identityKey,
        signedPreKey: d.signedPreKey,
        kyberPreKey: d.kyberPreKey || null,
        oneTimePreKey: otp ? { keyId: otp.keyId, publicKey: otp.publicKey } : null,
        oneTimeKyberPreKey: kyberOtp ? { keyId: kyberOtp.keyId, publicKey: kyberOtp.publicKey } : null,
      });
    }

    res.status(200).json({ bundles });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/** PUT /keys/signed-prekey — rotate the CALLER device's signed (and Kyber) prekey. */
export const rotateSignedPreKey = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const { deviceId, signedPreKey, kyberPreKey } = req.body || {};
    if (!deviceId || !signedPreKey?.keyId || !signedPreKey?.publicKey || !signedPreKey?.signature) {
      res.status(400).json({ message: 'deviceId and a signed prekey are required' });
      return;
    }
    const update: any = {
      signedPreKey: { keyId: signedPreKey.keyId, publicKey: signedPreKey.publicKey, signature: signedPreKey.signature, createdAt: new Date() },
    };
    if (kyberPreKey?.keyId && kyberPreKey?.publicKey) {
      update.kyberPreKey = { keyId: kyberPreKey.keyId, publicKey: kyberPreKey.publicKey, signature: kyberPreKey.signature, createdAt: new Date() };
    }
    const device = await Device.findOneAndUpdate({ userId, deviceId }, update, { returnDocument: 'after' });
    if (!device) { res.status(404).json({ message: 'Device not found' }); return; }
    res.status(200).json({ message: 'Signed prekey rotated' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/** POST /keys/one-time — replenish the CALLER device's one-time prekey pool. */
export const addOneTimePreKeys = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const { deviceId, oneTimePreKeys } = req.body || {};
    if (!deviceId || !Array.isArray(oneTimePreKeys) || oneTimePreKeys.length === 0) {
      res.status(400).json({ message: 'deviceId and non-empty oneTimePreKeys[] are required' });
      return;
    }
    if (oneTimePreKeys.length > MAX_PREKEYS_PER_UPLOAD) {
      res.status(400).json({ message: `At most ${MAX_PREKEYS_PER_UPLOAD} prekeys per upload` });
      return;
    }
    const inserted = await insertOneTimePreKeys(userId, deviceId, oneTimePreKeys);
    res.status(201).json({ message: 'Prekeys stored', inserted });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/** GET /keys/one-time/count?deviceId= — remaining pool size (client tops up when low). */
export const getPreKeyCount = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    if (!deviceId) { res.status(400).json({ message: 'deviceId is required' }); return; }
    const count = await OneTimePreKey.countDocuments({ userId, deviceId });
    res.status(200).json({ count, low: count < MIN_ONE_TIME_PREKEYS });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ─── Group sender keys ─────────────────────────────────────────────────────────

/**
 * POST /keys/sender-keys — publish sender-key distribution blobs to recipient
 * devices for a group. Each blob is opaque (pairwise-encrypted); the server just
 * routes it. Idempotent per (conversation, epoch, senderDevice, recipientDevice).
 */
export const postSenderKeys = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const { conversationId, epoch, senderDeviceId, distributions } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(String(conversationId)) || !Number.isInteger(epoch) ||
        !senderDeviceId || !Array.isArray(distributions) || distributions.length === 0) {
      res.status(400).json({ message: 'conversationId, integer epoch, senderDeviceId and distributions[] are required' });
      return;
    }
    if (distributions.length > 2000) { res.status(400).json({ message: 'Too many distributions' }); return; }

    const ops = distributions.map((d: any) => ({
      updateOne: {
        filter: {
          conversationId, epoch, senderDeviceId,
          recipientDeviceId: d.recipientDeviceId,
        },
        update: {
          $set: {
            conversationId, epoch,
            senderUserId: userId, senderDeviceId,
            recipientUserId: d.recipientUserId,
            recipientDeviceId: d.recipientDeviceId,
            ciphertext: d.ciphertext,
          },
        },
        upsert: true,
      },
    }));
    await SenderKeyDistribution.bulkWrite(ops as any[], { ordered: false });
    res.status(201).json({ message: 'Sender keys distributed', count: ops.length });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * GET /keys/sender-keys?deviceId= — pull (and consume) sender-key distributions
 * addressed to the CALLER's device. Once fetched, the client stores the sender
 * key locally, so we delete the delivered rows (consume-on-read).
 */
export const getSenderKeys = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    if (!deviceId) { res.status(400).json({ message: 'deviceId is required' }); return; }

    const rows = await SenderKeyDistribution.find({ recipientUserId: userId, recipientDeviceId: deviceId })
      .sort({ createdAt: 1 })
      .lean();
    if (rows.length) {
      await SenderKeyDistribution.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
    }
    res.status(200).json({
      distributions: rows.map((r) => ({
        conversationId: String(r.conversationId),
        epoch: r.epoch,
        senderUserId: String(r.senderUserId),
        senderDeviceId: r.senderDeviceId,
        ciphertext: r.ciphertext,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ─── Encrypted message history, opened with a recovery code ───────────────────
//
// The code is made and kept by the person and never sent here. Their device derives two unrelated
// values from it: the key that locks the backup, which stays on the device, and a verifier, which
// only proves they have the code. We store a fingerprint of the verifier.

const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
const verifierFingerprint = (userId: unknown, verifier: unknown) => fingerprint(`${userId}:${verifier}`, 'recovery-verifier');

/** POST /keys/backup — multipart: file, verifier, version, replace. */
export const putBackup = async (req: AuthRequest, res: Response): Promise<void> => {
  const file = req.file;
  try {
    const userId = req.user._id;
    const { verifier } = req.body || {};
    const version = Number(req.body?.version);
    const replace = req.body?.replace === 'true'; // a new code was made: the old backup goes
    if (!file || typeof verifier !== 'string' || verifier.length < 32 || !Number.isInteger(version) || version < 1) {
      res.status(400).json({ message: 'file, verifier and version are required' });
      return;
    }
    if (file.size > MAX_BACKUP_BYTES) {
      res.status(413).json({ message: 'This backup is too large.' });
      return;
    }
    const old = await KeyBackup.findOne({ userId }).lean();
    if (old && !replace && !verifierMatches(old.svrVerifier, userId, verifier)) {
      res.status(409).json({ code: 'CODE_CHANGED', message: 'Your recovery code was changed on another device.' });
      return;
    }
    // Two devices share one backup. Whoever is behind merges the newer one first.
    const next = (old?.version || 0) + 1;
    if (version !== next) {
      res.status(409).json({ code: 'STALE_BACKUP', version: old?.version || 0 });
      return;
    }
    const stored = await uploadToFilebase(fs.createReadStream(file.path), `backups/${userId}/${Date.now()}`, 'application/octet-stream');
    const values = { blobUrl: stored.url, version, sizeBytes: file.size, svrVerifier: verifierFingerprint(userId, verifier), attemptCount: 0 };
    let saved;
    try {
      saved = old
        ? await KeyBackup.findOneAndUpdate({ userId, version: old.version }, { $set: values, $unset: { lockedUntil: 1, blob: 1 } })
        : await KeyBackup.create({ userId, ...values });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
    }
    if (!saved) {
      await deleteFromFilebase(stored.url).catch(() => undefined);
      res.status(409).json({ code: 'STALE_BACKUP', version: next });
      return;
    }
    if (old?.blobUrl) await deleteFromFilebase(old.blobUrl).catch(err => console.error('[Backup] Old copy not removed:', err?.message));
    res.status(201).json({ version });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  } finally {
    if (file?.path) await fs.promises.unlink(file.path).catch(() => undefined);
  }
};

/** GET /keys/backup — whether there is one, and how new. */
export const getBackupMeta = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const backup = await KeyBackup.findOne({ userId: req.user._id }).lean();
    if (!backup) { res.status(200).json({ exists: false, version: 0 }); return; }
    res.status(200).json({
      exists: true,
      version: backup.version,
      sizeBytes: backup.sizeBytes,
      updatedAt: backup.updatedAt,
      locked: !!(backup.lockedUntil && backup.lockedUntil > new Date()),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/** POST /keys/backup/restore — hands the locked backup to someone who has the code. */
export const restoreBackup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user._id;
    const { verifier } = req.body || {};
    if (!verifier) { res.status(400).json({ message: 'verifier is required' }); return; }

    // Count the try first, in one step, so many tries at once can't slip past the limit.
    const now = new Date();
    const backup = await KeyBackup.findOneAndUpdate(
      { userId, $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: null }, { lockedUntil: { $lte: now } }] },
      { $inc: { attemptCount: 1 }, $unset: { lockedUntil: 1 } },
      { returnDocument: 'after' }
    );
    if (!backup) {
      const exists = await KeyBackup.exists({ userId });
      res.status(exists ? 429 : 404).json({ message: exists ? 'Too many tries. Wait 15 minutes and try again.' : 'There is no backup for this account.' });
      return;
    }
    if (!verifierMatches(backup.svrVerifier, userId, verifier)) {
      if (backup.attemptCount >= BACKUP_MAX_ATTEMPTS) {
        await KeyBackup.updateOne({ userId }, { $set: { lockedUntil: new Date(Date.now() + BACKUP_LOCK_MS), attemptCount: 0 } });
      }
      res.status(401).json({ message: 'That recovery code is not right.' });
      return;
    }
    await KeyBackup.updateOne({ userId }, { $set: { attemptCount: 0 } });
    res.status(200).json({ version: backup.version, blobUrl: signFileUrl(backup.blobUrl) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/** DELETE /keys/backup — the person no longer wants one. */
export const deleteBackup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const backup = await KeyBackup.findOneAndDelete({ userId: req.user._id });
    if (backup?.blobUrl) await deleteFromFilebase(backup.blobUrl);
    res.status(200).json({ message: 'Backup deleted' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ─── helpers ───────────────────────────────────────────────────────────────────

async function insertOneTimePreKeys(
  userId: any,
  deviceId: string,
  prekeys: { keyId: number; publicKey: string }[]
): Promise<number> {
  const docs = prekeys
    .filter((p) => Number.isInteger(p?.keyId) && typeof p?.publicKey === 'string')
    .map((p) => ({ userId, deviceId, keyId: p.keyId, publicKey: p.publicKey }));
  if (!docs.length) return 0;
  try {
    // ordered:false so a duplicate keyId doesn't abort the rest.
    const r = await OneTimePreKey.insertMany(docs, { ordered: false });
    return r.length;
  } catch (err: any) {
    // Partial success on duplicate-key errors is fine — count what went in.
    return err?.result?.nInserted ?? err?.insertedDocs?.length ?? 0;
  }
}

/** Also accepts keys that were current when the backup was made. */
const verifierMatches = (stored: string, userId: unknown, verifier: unknown): boolean =>
  allKeyIds().some(id => timingSafeEqualStr(fingerprint(`${userId}:${verifier}`, 'recovery-verifier', id), stored));

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
