import { describe, it, expect, vi, afterEach } from 'vitest';
import * as crypto from 'crypto';
import { Readable } from 'stream';
import { PIECE, lockedPath, lockBuffer, UnlockStream, originalSize, pieceRange, signFileUrl, hasValidSignature, acceptFileUrl } from '../utils/fileLock';
import { canOpenFile } from '../utils/filebase';

const read = async (s: Readable) => { const out: Buffer[] = []; for await (const c of s) out.push(c as Buffer); return Buffer.concat(out); };
/** Odd-sized chunks, the way a network delivers them. */
const drip = (data: Buffer) => Readable.from((function* () { for (let i = 0; i < data.length; i += 7001) yield data.subarray(i, i + 7001); })());
const open = (path: string, stored: Buffer) => read(drip(stored).pipe(new UnlockStream(path)));
const failing = (path: string, stored: Buffer) => new Promise(resolve => drip(stored).pipe(new UnlockStream(path)).on('error', () => resolve('refused')).on('end', () => resolve('opened')).resume());
const sizes = [0, 1, 100, PIECE - 1, PIECE, PIECE + 1, PIECE * 2, PIECE * 3 + 77];

describe('locked files', () => {
  it('open to exactly the original, at every awkward size', async () => {
    for (const size of sizes) {
      const data = crypto.randomBytes(size), path = lockedPath('messages/a.bin');
      const stored = await lockBuffer(path, data);
      expect(originalSize(stored.length)).toBe(size);
      expect((await open(path, stored)).equals(data)).toBe(true);
    }
  });
  it('hide the content, with a different key per file', async () => {
    const data = Buffer.from('SECRET '.repeat(50)), [p1, p2] = [lockedPath('x'), lockedPath('x')];
    const [a, b] = [await lockBuffer(p1, data), await lockBuffer(p2, data)];
    expect(a.includes('SECRET')).toBe(false);
    expect(a.equals(b)).toBe(false);
    expect(await failing(p2, a)).toBe('refused');
  });
  it('refuse a changed, cut, extended or reordered file', async () => {
    const path = lockedPath('x'), stored = await lockBuffer(path, crypto.randomBytes(PIECE * 2 + 50)), step = PIECE + 16;
    const flipped = Buffer.from(stored); flipped[step + 5] ^= 1;
    const swapped = Buffer.concat([stored.subarray(step, 2 * step), stored.subarray(0, step), stored.subarray(2 * step)]);
    for (const bad of [flipped, swapped, stored.subarray(0, 2 * step), stored.subarray(0, stored.length - 1), Buffer.concat([stored, Buffer.alloc(20)])]) {
      expect(await failing(path, bad)).toBe('refused');
    }
  });
  it('serve any part of the file, as video players ask for it', async () => {
    for (const size of sizes.filter(Boolean)) {
      const data = crypto.randomBytes(size), path = lockedPath('v.mp4'), stored = await lockBuffer(path, data);
      const asks = ['bytes=0-', 'bytes=0-0', 'bytes=-1', `bytes=${size - 1}-`, `bytes=0-${size + 500}`, `bytes=${Math.floor(size / 2)}-${size - 1}`,
        ...[PIECE - 1, PIECE, PIECE + 5].filter(n => n < size).flatMap(n => [`bytes=${n}-`, `bytes=${n}-${n}`, `bytes=5-${n}`, `bytes=${n}-${n + PIECE}`])];
      for (const ask of asks) {
        const r = pieceRange(ask, size)!;
        const [, from, to] = r.storedRange.match(/bytes=(\d+)-(\d*)/)!;
        const part = stored.subarray(Number(from), to ? Number(to) + 1 : undefined);
        const got = await read(drip(part).pipe(new UnlockStream(path, r)));
        expect(got.equals(data.subarray(r.start, r.end + 1)), `${ask} of ${size}`).toBe(true);
      }
    }
    for (const bad of ['bytes=500-', 'bytes=-', 'bytes=9-3', 'items=0-1', 'bytes=0-1,4-5']) expect(pieceRange(bad, 100)).toBeNull();
  });
});

describe('file links', () => {
  afterEach(() => { vi.useRealTimers(); });
  const file = 'https://s3.filebase.com/bucket/messages/chat/1-a%20b.pdf';

  it('open the file they were made for, and no other', () => {
    const link = signFileUrl(file) as string;
    expect(canOpenFile(link)).toBe(true);
    expect(signFileUrl(link)).toBe(link);
    expect(acceptFileUrl(link)).toBe(file);
    for (const bad of [file, link.replace('1-a', '2-a'), link.replace(/e=\d+/, 'e=99999999999'), link.slice(0, -1), `${file}?e=9999999999&s=`, 'uploads/x', 'https://evil.example/s3.filebase.com/x', 'https://evilfilebase.com/bucket/x']) {
      expect(canOpenFile(bad), bad).toBe(false);
    }
    expect(acceptFileUrl(file)).toBeNull();
  });
  it('last at least a day and stop within two', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T23:59:00Z'));
    const link = signFileUrl(file) as string;
    vi.setSystemTime(new Date('2026-12-31T23:58:00Z'));
    expect(hasValidSignature(link)).toBe(true);
    vi.setSystemTime(new Date('2027-01-01T00:01:00Z'));
    expect(hasValidSignature(link)).toBe(false);
  });
  it('leave pictures and outside links alone', () => {
    expect(canOpenFile('https://s3.filebase.com/bucket/avatars/u/1.jpg')).toBe(true);
    expect(canOpenFile('https://s3.filebase.com/bucket/avatars%2F..%2Fmessages/1.jpg')).toBe(false);
    expect(canOpenFile('https://s3.filebase.com/bucket/avatars/../messages/1.jpg')).toBe(false);
    for (const other of ['https://example.com/a', '/uploads/a', null, undefined, '']) expect(signFileUrl(other)).toBe(other);
    expect(acceptFileUrl('https://example.com/a')).toBe('https://example.com/a');
  });
});
