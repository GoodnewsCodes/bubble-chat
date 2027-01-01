import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { mongo } from 'mongoose';

const { EJSON } = mongo.BSON;

/**
 * The server lock: AES-256-GCM with keys that live only in the environment, so a copy of the
 * database or the file storage can't be read without them.
 *
 *   DATA_KEYS=k2:<base64 of 32 bytes>,k1:<base64 of 32 bytes>
 *
 * The first key locks new data; the others are kept to read older data. To change keys, put a new
 * one in front. Never remove a key that data was locked with: that data would be lost.
 *
 * Models don't call this directly: ../db/lockedFields locks and unlocks their private fields.
 */

const V1 = 'enc:v1:';
const V2 = 'enc:v2:';
const COMPRESS_OVER = 512;
const MAX_UNPACKED = 128 * 1024 * 1024;

type DataKey = { id: string; key: Buffer };

let parsed: { from: string; keys: DataKey[] } | null = null;

/** Throws when DATA_KEYS is missing or wrong: nothing may be saved unlocked instead. */
const dataKeys = (): DataKey[] => {
  const from = process.env.DATA_KEYS || '';
  if (parsed?.from === from) return parsed.keys;
  const keys = from.split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const [, id, value] = part.match(/^([A-Za-z0-9_-]{1,16}):([A-Za-z0-9+/]{43}=)$/) || [];
    if (!id) throw new Error('DATA_KEYS must look like "k1:<base64 of 32 random bytes>", separated by commas');
    return { id, key: Buffer.from(value, 'base64') };
  });
  if (!keys.length) throw new Error('DATA_KEYS is not set. Make one with: node -e "console.log(\'k1:\'+require(\'crypto\').randomBytes(32).toString(\'base64\'))"');
  if (new Set(keys.map(k => k.id)).size !== keys.length) throw new Error('DATA_KEYS has the same key name twice');
  parsed = { from, keys };
  return keys;
};

/** Called at startup, so a missing key stops the server instead of failing on the first message. */
export const assertDataKeys = (): void => { dataKeys(); };

export const currentKeyId = (): string => dataKeys()[0].id;

/** One purpose, one key: a field key can't open a file, and so on. */
export const deriveKey = (keyId: string, purpose: string, salt = ''): Buffer => {
  const found = dataKeys().find(k => k.id === keyId);
  if (!found) throw new Error(`Data key "${keyId}" is missing from DATA_KEYS`);
  return Buffer.from(crypto.hkdfSync('sha256', found.key, salt, `bubblespace/${purpose}`, 32));
};

const fieldKeys = new Map<string, Buffer>();
const fieldKey = (id: string): Buffer => {
  const cacheKey = `${id}|${process.env.DATA_KEYS}`;
  let key = fieldKeys.get(cacheKey);
  if (!key) fieldKeys.set(cacheKey, (key = deriveKey(id, 'field')));
  return key;
};

/**
 * Lock a value. `label` says where it belongs ("Message.content"), so locked text copied into
 * another field won't open there. Empty values stay as they are, so "is it filled in?" queries work.
 * Format: enc:v2:<key id>:<s|j text or object><z if compressed>:<base64 of iv | tag | ciphertext>
 */
export const lockValue = <T>(value: T, label: string): T | string => {
  if (value === null || value === undefined || (value as any) === '') return value;
  const isText = typeof value === 'string';
  let plain: Buffer = Buffer.from(isText ? value : EJSON.stringify(value), 'utf8');
  let kind = isText ? 's' : 'j';
  if (plain.length > COMPRESS_OVER) {
    const packed = zlib.deflateRawSync(plain);
    if (packed.length < plain.length) { plain = packed; kind += 'z'; }
  }
  const id = currentKeyId();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', fieldKey(id), iv);
  cipher.setAAD(Buffer.from(`${label}|${kind}`));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return `${V2}${id}:${kind}:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
};

export const isLocked = (value: unknown): value is string => typeof value === 'string' && value.startsWith(V2);
export const isLockedV1 = (value: unknown): value is string => typeof value === 'string' && value.startsWith(V1);

/** Open a locked value. Throws if it was changed, moved to another field, or its key is missing. */
export const unlockStrict = (value: string, label: string): any => {
  const [, , id, kind, body] = value.split(':');
  const raw = Buffer.from(body || '', 'base64');
  if (raw.length < 28) throw new Error('Locked value is incomplete');
  const decipher = crypto.createDecipheriv('aes-256-gcm', fieldKey(id), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${label}|${kind}`));
  decipher.setAuthTag(raw.subarray(12, 28));
  let plain: Buffer = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  if (kind.endsWith('z')) plain = zlib.inflateRawSync(plain, { maxOutputLength: MAX_UNPACKED });
  const text = plain.toString('utf8');
  return kind.startsWith('j') ? EJSON.parse(text) : text;
};

export const UNREADABLE = '🔒 This content can’t be opened';

/**
 * Open whatever is stored: locked, locked the old way, or not locked yet. A missing key is a setup
 * mistake and throws. A damaged value becomes a notice, so one bad record can't break a whole list.
 */
export const unlockValue = (value: any, label: string): any => {
  if (isLockedV1(value)) {
    const text = unlockV1(value);
    if (text === null) console.error(`[Encryption] No key opens old text in ${label}; check OLD_DATA_SECRETS`);
    return text ?? UNREADABLE;
  }
  if (!isLocked(value)) return value;
  fieldKey(value.split(':')[2]);
  try {
    return unlockStrict(value, label);
  } catch (err: any) {
    console.error(`[Encryption] Could not open ${label}: ${err?.message}`);
    return UNREADABLE;
  }
};

/**
 * Text locked before DATA_KEYS existed. Its key came from ENCRYPTION_KEY or, without one, JWT_KEY.
 * When JWT_KEY is changed, put the old value in OLD_DATA_SECRETS until all old text is locked again.
 */
export const unlockV1 = (value: string): string | null => {
  const [, , iv, tag, body] = value.split(':');
  const secrets = [process.env.ENCRYPTION_KEY, process.env.JWT_KEY, process.env.JWT_REFRESH_KEY, ...(process.env.OLD_DATA_SECRETS || '').split(',')];
  for (const secret of secrets.map(s => s?.trim()).filter(Boolean)) {
    try {
      const key = crypto.createHash('sha256').update(secret!).digest();
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
      decipher.setAuthTag(Buffer.from(tag, 'hex'));
      return decipher.update(body, 'hex', 'utf8') + decipher.final('utf8');
    } catch { /* not this one */ }
  }
  return null;
};

/** A one-way fingerprint, for things we only ever compare: one-time codes, titles to match. */
export const fingerprint = (value: string, purpose: string, keyId = currentKeyId()): string =>
  crypto.createHmac('sha256', deriveKey(keyId, `fingerprint/${purpose}`)).update(value).digest('hex');

export const allKeyIds = (): string[] => dataKeys().map(k => k.id);
