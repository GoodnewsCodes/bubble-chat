import fs from 'fs';
import nacl from 'tweetnacl';
import * as crypto from 'crypto';
import { Device } from '../models/device';

/**
 * Aida's own lock. In a group where an admin switched her on, every phone and browser adds her as
 * one more recipient, sealed to this key. Without that envelope the server can't read a message, so
 * changing a setting in the database never gives her access.
 *
 * AIDA_PRIVATE_KEY is 32 random bytes in base64. Without it she can't be switched on in groups.
 */

export const AIDA_DEVICE_ID = 'aida';

const privateKey = (): Uint8Array | null => {
  const value = (process.env.AIDA_PRIVATE_KEY || '').trim();
  if (!value) return null;
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error('AIDA_PRIVATE_KEY must be 32 random bytes in base64');
  return new Uint8Array(key);
};

export const aidaPublicKey = (): string | null => {
  const key = privateKey();
  return key && Buffer.from(nacl.box.keyPair.fromSecretKey(key).publicKey).toString('base64');
};

/** Lists Aida in the device directory, so messages can be addressed to her. */
export const publishAidaKey = async (aidaUserId: any): Promise<string | null> => {
  const identityKey = aidaPublicKey();
  if (!identityKey) return null;
  await Device.findOneAndUpdate(
    { userId: aidaUserId, deviceId: AIDA_DEVICE_ID },
    {
      $set: {
        registrationId: 1, identityKey, isBrain: true, platform: 'brain', protocol: 'mobile-nacl-v1', name: 'Aida', lastSeenAt: new Date(),
        signedPreKey: { keyId: 1, publicKey: identityKey, signature: 'mobile-nacl-v1', createdAt: new Date() },
      },
      $unset: { revokedAt: 1 },
    },
    { upsert: true }
  );
  return identityKey;
};

export type AidaPointer = { key: string; digest: string; chunkSize: number; mime?: string; fileName?: string };
export type OpenedMessage = { text: string; kind?: string; on?: boolean; chatId?: string; attachments: AidaPointer[] };

/** What a message says, or null when it wasn't addressed to Aida. */
export const openForAida = (message: { envelopes?: any[] } | null | undefined): OpenedMessage | null => {
  const envelope = message?.envelopes?.find((e: any) => e?.recipientDeviceId === AIDA_DEVICE_ID);
  const key = envelope && privateKey();
  if (!key) return null;
  try {
    const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'base64'));
    const box = JSON.parse(Buffer.from(envelope.body, 'base64').toString('utf8'));
    const opened = nacl.box.open(bytes(box.ciphertext), bytes(box.nonce), bytes(box.ephemeralPublicKey), key);
    if (!opened) return null;
    const text = Buffer.from(opened).toString('utf8');
    if (text.startsWith('{')) {
      try {
        const body = JSON.parse(text);
        if (body?.v === 1) return { text: body.text || '', kind: body.kind, on: body.on, chatId: body.chatId, attachments: body.attachments || [] };
      } catch { /* a message that happens to start with a bracket */ }
    }
    return { text, attachments: [] };
  } catch {
    return null;
  }
};

/** Opens a downloaded chat attachment in place. Same format as lib/signal/attachments in the apps. */
export const openAttachmentFile = async (path: string, pointer: AidaPointer): Promise<void> => {
  const data = await fs.promises.readFile(path);
  if (crypto.createHash('sha256').update(data).digest('base64') !== pointer.digest) throw new Error('Attachment was changed');
  const key = Buffer.from(pointer.key, 'base64');
  const step = pointer.chunkSize + 16;
  const total = Math.ceil((data.length - 8) / step);
  const out: Buffer[] = [];
  for (let i = 0; i < total; i++) {
    const iv = Buffer.alloc(12);
    data.copy(iv, 0, 0, 8);
    iv.writeUInt32BE(i, 8);
    const aad = Buffer.alloc(5);
    aad.writeUInt32BE(i, 0);
    aad[4] = i === total - 1 ? 1 : 0;
    const piece = data.subarray(8 + i * step, 8 + (i + 1) * step);
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAAD(aad);
    d.setAuthTag(piece.subarray(piece.length - 16));
    out.push(d.update(piece.subarray(0, piece.length - 16)), d.final());
  }
  await fs.promises.writeFile(path, Buffer.concat(out));
};
