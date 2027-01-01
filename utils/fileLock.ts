import * as crypto from 'crypto';
import { Readable, Transform, TransformCallback } from 'stream';
import { allKeyIds, currentKeyId, deriveKey } from './encryption';

/**
 * The server lock for stored files. Each file gets its own key, made from DATA_KEYS and the random
 * part of its storage path, and is locked in 64 KB pieces so a video can still be played from the
 * middle. The path says the file is locked and which key it needs:
 *
 *   locked/<key id>/<32 random hex characters>/<original path>
 *
 * Stored size = original size + 16 bytes per piece.
 */

export const PIECE = 64 * 1024;
const TAG = 16;
const LOCKED_PATH = /^locked\/([A-Za-z0-9_-]{1,16})\/([0-9a-f]{32})\//;

export const isLockedPath = (key: string): boolean => LOCKED_PATH.test(key);

/** A new storage path for a file that is about to be locked. Always use a fresh one per upload. */
export const lockedPath = (path: string): string => `locked/${currentKeyId()}/${crypto.randomBytes(16).toString('hex')}/${path}`;

const fileKey = (path: string): Buffer => {
  const [, keyId, salt] = path.match(LOCKED_PATH) || [];
  if (!keyId) throw new Error('Not a locked file path');
  return deriveKey(keyId, 'file', salt);
};

/** Position and "last piece" are part of each nonce, so pieces can't be reordered or cut off the end. */
const nonce = (index: number, last: boolean): Buffer => {
  const n = Buffer.alloc(12);
  n.writeUInt32BE(index, 0);
  n[11] = last ? 1 : 0;
  return n;
};

/** Cuts a stream into pieces of exactly `size` and hands each on, knowing which is the last. */
abstract class Pieces extends Transform {
  private waiting: Buffer[] = [];
  private length = 0;
  constructor(private readonly size: number, protected index = 0) { super(); }
  protected abstract piece(data: Buffer, last: boolean): Buffer;

  _transform(chunk: Buffer, _enc: string, done: TransformCallback): void {
    try {
      this.waiting.push(chunk);
      this.length += chunk.length;
      if (this.length > this.size) {
        let all = Buffer.concat(this.waiting);
        // Always keep something back: only _flush knows that a piece is the last one.
        while (all.length > this.size) {
          this.push(this.piece(all.subarray(0, this.size), false));
          this.index++;
          all = all.subarray(this.size);
        }
        this.waiting = [all];
        this.length = all.length;
      }
      done();
    } catch (err: any) { done(err); }
  }
  _flush(done: TransformCallback): void {
    try { this.push(this.piece(Buffer.concat(this.waiting), true)); done(); } catch (err: any) { done(err); }
  }
}

export class LockStream extends Pieces {
  private key: Buffer;
  constructor(path: string) { super(PIECE); this.key = fileKey(path); }
  protected piece(data: Buffer, last: boolean): Buffer {
    const c = crypto.createCipheriv('aes-256-gcm', this.key, nonce(this.index, last));
    return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
  }
}

export class UnlockStream extends Pieces {
  private key: Buffer;
  private skip: number;
  private left: number;
  /** `reachesEnd` is false when only pieces from the middle of the file are being read. */
  constructor(path: string, range?: PieceRange) {
    super(PIECE + TAG, range?.firstPiece ?? 0);
    this.key = fileKey(path);
    this.skip = range?.skip ?? 0;
    this.left = range ? range.end - range.start + 1 : Infinity;
    this.reachesEnd = range?.reachesEnd ?? true;
  }
  private reachesEnd: boolean;
  protected piece(data: Buffer, last: boolean): Buffer {
    if (data.length < TAG) throw new Error('Stored file is incomplete');
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, nonce(this.index, last && this.reachesEnd));
    d.setAuthTag(data.subarray(data.length - TAG));
    let plain = Buffer.concat([d.update(data.subarray(0, data.length - TAG)), d.final()]);
    plain = plain.subarray(this.skip, Math.min(plain.length, this.skip + this.left));
    this.skip = 0;
    this.left -= plain.length;
    return plain;
  }
}

export const lockBuffer = async (path: string, data: Buffer): Promise<Buffer> => {
  const stream = new LockStream(path);
  stream.end(data);
  const out: Buffer[] = [];
  for await (const part of stream) out.push(part as Buffer);
  return Buffer.concat(out);
};

export const originalSize = (storedSize: number): number => storedSize - Math.max(1, Math.ceil(storedSize / (PIECE + TAG))) * TAG;

export type PieceRange = { start: number; end: number; firstPiece: number; skip: number; reachesEnd: boolean; storedRange: string };

/** Turn a browser's "bytes=100-200" into the stored pieces that hold it. Null when it makes no sense. */
export const pieceRange = (header: string, size: number): PieceRange | null => {
  const [, from, to] = header.match(/^bytes=(\d*)-(\d*)$/) || [];
  if (from === undefined || (!from && !to) || size <= 0) return null;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (start > end) return null;
  const firstPiece = Math.floor(start / PIECE), lastPiece = Math.floor(end / PIECE);
  const step = PIECE + TAG;
  const reachesEnd = lastPiece === Math.floor((size - 1) / PIECE);
  return {
    start, end, firstPiece, reachesEnd, skip: start - firstPiece * PIECE,
    storedRange: `bytes=${firstPiece * step}-${reachesEnd ? '' : (lastPiece + 1) * step - 1}`,
  };
};

// ─── File links ──────────────────────────────────────────────────────────────
//
// A file can only be opened through a link this server signed. Links are handed out with the
// message or document they belong to, so only people who can see that can open the file.
// They change once a day (so browsers can still keep a copy) and work for 1 to 2 days.

const DAY = 24 * 60 * 60;

const signature = (address: string, expires: number, keyId: string): string =>
  crypto.createHmac('sha256', deriveKey(keyId, 'file-link')).update(`${address}|${expires}`).digest('hex').slice(0, 40);

export const isStorageUrl = (url: unknown): url is string => {
  try { return typeof url === 'string' && /(^|\.)filebase\.com$/.test(new URL(url).hostname); } catch { return false; }
};
/** The address without its signature. */
const bare = (url: string) => { const { origin, pathname } = new URL(url); return origin + pathname; };

/** Add a fresh signature to one of our storage addresses. Anything else is returned as it is. */
export const signFileUrl = <T>(url: T): T | string => {
  if (!isStorageUrl(url)) return url;
  const expires = (Math.floor(Date.now() / 1000 / DAY) + 2) * DAY;
  return `${bare(url)}?e=${expires}&s=${signature(bare(url), expires, currentKeyId())}`;
};

export const hasValidSignature = (url: string): boolean => {
  if (!isStorageUrl(url)) return false;
  const { searchParams } = new URL(url);
  const expires = Number(searchParams.get('e')), given = Buffer.from(searchParams.get('s') || '');
  if (!expires || expires < Date.now() / 1000) return false;
  return allKeyIds().some(keyId => {
    const right = Buffer.from(signature(bare(url), expires, keyId));
    return right.length === given.length && crypto.timingSafeEqual(right, given);
  });
};

/**
 * The address to store when an app sends one back to us (forwarding a photo, for example). Our own
 * files are only accepted with a valid link; otherwise anyone who guessed an address could have it
 * signed for them. Returns null for a link that isn't valid.
 */
export const acceptFileUrl = (url: string): string | null => {
  if (!isStorageUrl(url)) return url;
  return hasValidSignature(url) ? bare(url) : null;
};
