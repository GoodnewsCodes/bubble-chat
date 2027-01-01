import { S3Client, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Response } from 'express';
import crypto from 'crypto';
import { Readable, pipeline } from 'stream';
import { isLockedPath, lockedPath, lockBuffer, LockStream, UnlockStream, originalSize, pieceRange, PieceRange, hasValidSignature, isStorageUrl } from './fileLock';
import dotenv from 'dotenv';
dotenv.config();

export const uploadsDir = process.env.VERCEL
  ? path.join('/tmp', 'uploads')
  : path.join(__dirname, '..', 'uploads');
try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch {
  // Vercel / read-only filesystem — uploads go to S3 anyway
}

// ─── CONFIGURATION & TYPES ───────────────────────────────────────────────────

export interface BucketCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface BucketConfig {
  activeBuckets: string[];
  fallbackBuckets: string[];
  allBuckets: string[];
  bucketCredentials: Record<string, BucketCredentials>;
  bucketWeights: Record<string, number>;
  /** Per-bucket soft capacity in bytes (0 / missing = unlimited). */
  bucketMaxBytes: Record<string, number>;
  primaryBucket: string;
  strategy: 'round-robin' | 'least-in-flight' | 'weighted' | 'random';
}

/**
 * Parses configured storage buckets and per-bucket credentials.
 * Supports:
 * 1. Single or comma-separated active buckets: FILEBASE_BUCKET="bubblle-20,bubblle-21" or FILEBASE_BUCKETS="..."
 * 2. Fallback read-only buckets: FILEBASE_FALLBACK_BUCKETS="bubblle-19,old-bucket"
 * 3. Inline per-bucket credentials & weights: "bucket-name:accessKey:secretKey" or "bucket-name:weight=2"
 * 4. Multi-account JSON: FILEBASE_BUCKET_CREDENTIALS='{"old-bucket": {"accessKey": "...", "secretKey": "..."}}'
 * 5. Environment variables: FILEBASE_ACCESS_KEY_MY_BUCKET=...
 */
let cachedBucketConfig: BucketConfig | null = null;

/** Clears the memoized bucket config (tests / hot env reloads). */
export const resetBucketConfigCache = (): void => {
  cachedBucketConfig = null;
};

export const getBucketConfig = (): BucketConfig => {
  if (!cachedBucketConfig) cachedBucketConfig = parseBucketConfig();
  return cachedBucketConfig;
};

const GB = 1024 * 1024 * 1024;

const parseBucketConfig = (): BucketConfig => {
  const defaultAccessKey = (process.env.FILEBASE_ACCESS_KEY || '').trim();
  const defaultSecretKey = (process.env.FILEBASE_SECRET_KEY || '').trim();

  const rawActiveEnv = (process.env.FILEBASE_BUCKETS || process.env.FILEBASE_BUCKET || '').trim();
  const rawFallbackEnv = (process.env.FILEBASE_FALLBACK_BUCKETS || process.env.FILEBASE_FALLBACK_BUCKET || '').trim();
  const rawCredentialsEnv = (process.env.FILEBASE_BUCKET_CREDENTIALS || '').trim();
  const rawStrategy = (process.env.FILEBASE_LB_STRATEGY || 'round-robin').toLowerCase().trim();

  const strategy: BucketConfig['strategy'] =
    rawStrategy === 'least-in-flight' || rawStrategy === 'weighted' || rawStrategy === 'random'
      ? rawStrategy
      : 'round-robin';

  const bucketCredentials: Record<string, BucketCredentials> = {};
  const bucketWeights: Record<string, number> = {};
  const bucketMaxBytes: Record<string, number> = {};
  const defaultMaxGb = parseFloat(process.env.FILEBASE_BUCKET_MAX_GB || '');

  // Parse JSON credentials if provided
  if (rawCredentialsEnv) {
    try {
      const parsed = JSON.parse(rawCredentialsEnv);
      for (const [bName, creds] of Object.entries(parsed)) {
        if (creds && typeof creds === 'object') {
          const acc = (creds as any).accessKey || (creds as any).accessKeyId;
          const sec = (creds as any).secretKey || (creds as any).secretAccessKey;
          const weight = (creds as any).weight;
          if (acc && sec) {
            bucketCredentials[bName.trim()] = { accessKeyId: String(acc).trim(), secretAccessKey: String(sec).trim() };
          }
          if (typeof weight === 'number' && weight > 0) {
            bucketWeights[bName.trim()] = weight;
          }
          const maxGb = (creds as any).maxGb;
          if (typeof maxGb === 'number' && maxGb > 0) {
            bucketMaxBytes[bName.trim()] = maxGb * GB;
          }
        }
      }
    } catch (e) {
      console.warn('⚠️ [Filebase] Failed to parse FILEBASE_BUCKET_CREDENTIALS JSON:', e);
    }
  }

  const parseBucketSpec = (spec: string): string => {
    let trimmed = spec.trim();
    if (!trimmed) return '';

    // Inline options: bucket:weight=2 and/or bucket:max=4.5 (GB), in any order
    const optionRe = /:(weight|max)=([0-9.]+)/g;
    let m: RegExpExecArray | null;
    const options: Array<[string, string]> = [];
    while ((m = optionRe.exec(trimmed)) !== null) options.push([m[1], m[2]]);
    if (options.length > 0) {
      trimmed = trimmed.replace(optionRe, '').trim();
      for (const [kind, raw] of options) {
        if (kind === 'weight') {
          const w = parseInt(raw, 10);
          if (!isNaN(w) && w > 0) bucketWeights[trimmed.split(':')[0].trim()] = w;
        } else {
          const gb = parseFloat(raw);
          if (!isNaN(gb) && gb > 0) bucketMaxBytes[trimmed.split(':')[0].trim()] = gb * GB;
        }
      }
    }

    // Check for inline credentials: bucket:accessKey:secretKey
    const parts = trimmed.split(':');
    if (parts.length >= 3) {
      const bName = parts[0].trim();
      const bAccess = parts[1].trim();
      const bSecret = parts.slice(2).join(':').trim();
      if (
        bName &&
        bAccess &&
        bSecret &&
        !bAccess.includes('OLD_ACCESS') &&
        !bAccess.includes('your_') &&
        !bAccess.includes('add_your_')
      ) {
        bucketCredentials[bName] = { accessKeyId: bAccess, secretAccessKey: bSecret };
        return bName;
      }
      return '';
    }

    return trimmed;
  };

  const activeBuckets = rawActiveEnv
    ? rawActiveEnv.split(',').map(parseBucketSpec).filter(Boolean)
    : [];

  const fallbackBuckets = rawFallbackEnv
    ? rawFallbackEnv.split(',').map(parseBucketSpec).filter(Boolean)
    : [];

  const combined = [...activeBuckets, ...fallbackBuckets];
  if (combined.length === 0) {
    combined.push('bubblle-20');
  }

  const allBuckets = Array.from(new Set(combined));
  const resolvedActive = activeBuckets.length > 0 ? Array.from(new Set(activeBuckets)) : [allBuckets[0]];
  const resolvedFallback = allBuckets.filter(b => !resolvedActive.includes(b));
  const primaryBucket = resolvedActive[0] || allBuckets[0];

  // Resolve credentials for all buckets
  for (const bName of allBuckets) {
    if (!bucketWeights[bName]) {
      bucketWeights[bName] = 1;
    }
    if (!bucketMaxBytes[bName] && defaultMaxGb > 0) {
      bucketMaxBytes[bName] = defaultMaxGb * GB;
    }
    if (!bucketCredentials[bName]) {
      const envKeySuffix = bName.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase();
      const envAccess = process.env[`FILEBASE_ACCESS_KEY_${envKeySuffix}`]?.trim();
      const envSecret = process.env[`FILEBASE_SECRET_KEY_${envKeySuffix}`]?.trim();

      const fbAccess = (process.env.FILEBASE_FALLBACK_ACCESS_KEY || '').trim();
      const fbSecret = (process.env.FILEBASE_FALLBACK_SECRET_KEY || '').trim();

      if (envAccess && envSecret) {
        bucketCredentials[bName] = { accessKeyId: envAccess, secretAccessKey: envSecret };
      } else if (!resolvedActive.includes(bName) && fbAccess && fbSecret) {
        // Read-only fallback buckets may live in a different Filebase account
        bucketCredentials[bName] = { accessKeyId: fbAccess, secretAccessKey: fbSecret };
      } else if (defaultAccessKey && defaultSecretKey) {
        bucketCredentials[bName] = { accessKeyId: defaultAccessKey, secretAccessKey: defaultSecretKey };
      }
    }
  }

  return {
    activeBuckets: resolvedActive,
    fallbackBuckets: resolvedFallback,
    allBuckets,
    bucketCredentials,
    bucketWeights,
    bucketMaxBytes,
    primaryBucket,
    strategy,
  };
};

export const getBucket = (): string => getBucketConfig().primaryBucket;

// ─── CLIENT CONNECTION POOL ──────────────────────────────────────────────────
// Maintains reusable S3Client instances per credential pair (maximizes socket reuse & throughput)
const s3ClientPool = new Map<string, S3Client>();

export const getS3ClientForBucket = (bucketName?: string): S3Client => {
  const config = getBucketConfig();
  const targetBucket = bucketName || config.primaryBucket;
  const creds = config.bucketCredentials[targetBucket] || {
    accessKeyId: (process.env.FILEBASE_ACCESS_KEY || '').trim(),
    secretAccessKey: (process.env.FILEBASE_SECRET_KEY || '').trim(),
  };

  const poolKey = `${creds.accessKeyId}:${creds.secretAccessKey}`;
  let client = s3ClientPool.get(poolKey);
  if (!client) {
    client = new S3Client({
      endpoint: process.env.S3_ENDPOINT || 'https://s3.filebase.com',
      region: 'us-east-1',
      credentials: {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
      },
      forcePathStyle: true,
    });
    s3ClientPool.set(poolKey, client);
  }
  return client;
};

export const getS3Client = (): S3Client => getS3ClientForBucket();
export const s3Client = getS3Client();

// ─── CIRCUIT BREAKER & BUCKET LOAD BALANCER ─────────────────────────────────

interface BucketHealth {
  consecutiveFailures: number;
  lastFailureTime: number;
  circuitOpen: boolean;
  activeUploads: number;
  cooldownMs: number;
}

class BucketLoadBalancer {
  private healthMap = new Map<string, BucketHealth>();
  private roundRobinIndex = 0;
  private readonly FAILURE_THRESHOLD = 3;
  private readonly CIRCUIT_COOLDOWN_MS = 30 * 1000; // 30 seconds
  private readonly QUOTA_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes for full / forbidden buckets
  /** Bytes written per bucket by this process (seeded from Redis); drives capacity-aware selection. */
  private usedBytes = new Map<string, number>();

  private getHealth(bucket: string): BucketHealth {
    let health = this.healthMap.get(bucket);
    if (!health) {
      health = {
        consecutiveFailures: 0,
        lastFailureTime: 0,
        circuitOpen: false,
        activeUploads: 0,
        cooldownMs: this.CIRCUIT_COOLDOWN_MS,
      };
      this.healthMap.set(bucket, health);
    }
    return health;
  }

  public isHealthy(bucket: string): boolean {
    const health = this.getHealth(bucket);
    if (!health.circuitOpen) return true;

    // Check if cooldown window has elapsed (half-open state: allow trial)
    if (Date.now() - health.lastFailureTime > health.cooldownMs) {
      health.circuitOpen = false;
      health.consecutiveFailures = 0;
      return true;
    }
    return false;
  }

  public recordUploadStart(bucket: string): void {
    const health = this.getHealth(bucket);
    health.activeUploads++;
  }

  public recordUploadSuccess(bucket: string): void {
    const health = this.getHealth(bucket);
    health.activeUploads = Math.max(0, health.activeUploads - 1);
    health.consecutiveFailures = 0;
    health.circuitOpen = false;
    health.cooldownMs = this.CIRCUIT_COOLDOWN_MS;
  }

  /** Records bytes stored in a bucket so capacity caps (FILEBASE_BUCKET_MAX_GB / bucket:max=) can skip full buckets. */
  public recordBytes(bucket: string, bytes: number): void {
    if (!bytes || bytes < 0) return;
    this.usedBytes.set(bucket, (this.usedBytes.get(bucket) || 0) + bytes);
    import('./redis')
      .then(({ default: redis }) => redis.incrby(`storage:bytes:${bucket}`, Math.round(bytes)))
      .catch(() => {});
  }

  public async loadUsage(buckets: string[]): Promise<void> {
    try {
      const { default: redis } = await import('./redis');
      for (const b of buckets) {
        const v = await redis.get(`storage:bytes:${b}`);
        const n = v ? parseInt(v, 10) : 0;
        if (n > (this.usedBytes.get(b) || 0)) this.usedBytes.set(b, n);
      }
    } catch {
      // Redis optional
    }
  }

  public isOverCapacity(bucket: string): boolean {
    const max = getBucketConfig().bucketMaxBytes[bucket];
    return !!max && (this.usedBytes.get(bucket) || 0) >= max;
  }

  public recordUploadFailure(bucket: string, error?: any): void {
    const health = this.getHealth(bucket);
    health.activeUploads = Math.max(0, health.activeUploads - 1);
    health.consecutiveFailures++;
    health.lastFailureTime = Date.now();

    const isQuota =
      error?.name === 'AccessDenied' ||
      error?.name === 'QuotaExceeded' ||
      error?.$metadata?.httpStatusCode === 403 ||
      error?.$metadata?.httpStatusCode === 429;

    if (isQuota || health.consecutiveFailures >= this.FAILURE_THRESHOLD) {
      health.circuitOpen = true;
      // A full / forbidden bucket will not recover in seconds — back off much longer
      health.cooldownMs = isQuota ? this.QUOTA_COOLDOWN_MS : this.CIRCUIT_COOLDOWN_MS;
      console.warn(
        `⚠️ [BucketLoadBalancer] Circuit tripped for bucket "${bucket}" (${health.consecutiveFailures} consecutive failures). Isolated for ${Math.round(health.cooldownMs / 1000)}s.`
      );
    }
  }

  /**
   * Selects an ordered list of candidate buckets for an upload.
   * The first bucket is selected by the configured strategy (round-robin, least-in-flight, etc.).
   * Any remaining buckets serve as in-flight automatic failovers.
   */
  public selectUploadCandidates(): string[] {
    const { activeBuckets, strategy, bucketWeights } = getBucketConfig();
    if (activeBuckets.length <= 1) return [...activeBuckets];

    // Skip tripped circuits and buckets over their configured capacity cap
    const healthyBuckets = activeBuckets.filter(b => this.isHealthy(b) && !this.isOverCapacity(b));
    const pool = healthyBuckets.length > 0 ? healthyBuckets : activeBuckets;

    let chosenBucket: string;

    switch (strategy) {
      case 'least-in-flight': {
        chosenBucket = pool.reduce((best, curr) => {
          const bestHealth = this.getHealth(best);
          const currHealth = this.getHealth(curr);
          return currHealth.activeUploads < bestHealth.activeUploads ? curr : best;
        }, pool[0]);
        break;
      }

      case 'weighted': {
        const expanded: string[] = [];
        for (const b of pool) {
          const w = bucketWeights[b] || 1;
          for (let i = 0; i < w; i++) expanded.push(b);
        }
        const idx = (this.roundRobinIndex++) % expanded.length;
        chosenBucket = expanded[idx];
        break;
      }

      case 'random': {
        chosenBucket = pool[Math.floor(Math.random() * pool.length)];
        break;
      }

      case 'round-robin':
      default: {
        const idx = (this.roundRobinIndex++) % pool.length;
        chosenBucket = pool[idx];
        break;
      }
    }

    // Chosen bucket first, then other healthy buckets, then tripped / full ones as last resorts
    const rest = activeBuckets.filter(b => b !== chosenBucket);
    const restHealthy = rest.filter(b => healthyBuckets.includes(b));
    const restUnhealthy = rest.filter(b => !healthyBuckets.includes(b));
    return [chosenBucket, ...restHealthy, ...restUnhealthy];
  }
}

export const bucketLoadBalancer = new BucketLoadBalancer();
bucketLoadBalancer.loadUsage(getBucketConfig().activeBuckets).catch(() => {});

const safeSize = (p: string): number => {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
};

// ─── HIGH PERFORMANCE BUCKET RESOLUTION & CACHING ────────────────────────────
const memoryBucketCache = new Map<string, { bucket: string; expiresAt: number }>();
const MEMORY_CACHE_MAX_SIZE = 10000;
const MEMORY_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

const getCachedBucket = async (key: string): Promise<string | null> => {
  const now = Date.now();
  const mem = memoryBucketCache.get(key);
  if (mem) {
    if (mem.expiresAt > now) {
      return mem.bucket;
    }
    memoryBucketCache.delete(key);
  }

  try {
    const { getCache } = await import('./redis');
    const redisBucket = await getCache(`media:bucket:${key}`);
    if (redisBucket && typeof redisBucket === 'string') {
      setMemoryBucket(key, redisBucket);
      return redisBucket;
    }
  } catch {
    // Redis unavailable / optional
  }

  return null;
};

const setMemoryBucket = (key: string, bucket: string): void => {
  if (memoryBucketCache.size >= MEMORY_CACHE_MAX_SIZE) {
    const keysToDelete = Array.from(memoryBucketCache.keys()).slice(0, 1000);
    for (const k of keysToDelete) memoryBucketCache.delete(k);
  }
  memoryBucketCache.set(key, { bucket, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
};

export const setCachedBucket = async (key: string, bucket: string): Promise<void> => {
  setMemoryBucket(key, bucket);
  try {
    const { setCache } = await import('./redis');
    await setCache(`media:bucket:${key}`, bucket, 604800); // 7 days TTL
  } catch {
    // Redis unavailable / optional
  }
};

/**
 * Extract storage bucket and key from a URL or raw key.
 * Handles both virtual-hosted style (bucket.s3.filebase.com/KEY)
 * and path-style (s3.filebase.com/bucket/KEY).
 */
export const extractBucketAndKey = (urlOrKey: string): { bucket?: string; key: string } => {
  if (!urlOrKey) return { key: '' };

  if (urlOrKey.startsWith('/uploads/') || urlOrKey.startsWith('uploads/')) {
    return { key: urlOrKey };
  }

  try {
    const parsed = new URL(urlOrKey);
    let pathname = decodeURIComponent(parsed.pathname);
    if (pathname.startsWith('/')) pathname = pathname.slice(1);

    const hostname = parsed.hostname.toLowerCase();
    const { allBuckets } = getBucketConfig();

    // Check virtual-hosted style: <bucket>.s3.filebase.com
    if (hostname.endsWith('.s3.filebase.com') || hostname.endsWith('.filebase.com')) {
      const subdomain = hostname.split('.')[0];
      if (subdomain && subdomain !== 's3') {
        return { bucket: subdomain, key: pathname };
      }
    }

    // Check path style: s3.filebase.com/<bucket>/<key>
    if (hostname === 's3.filebase.com' || hostname === 'filebase.com') {
      const firstSlashIdx = pathname.indexOf('/');
      if (firstSlashIdx !== -1) {
        const potentialBucket = pathname.substring(0, firstSlashIdx);
        const actualKey = pathname.substring(firstSlashIdx + 1);
        return { bucket: potentialBucket, key: actualKey };
      }
    }

    // Check if pathname starts with any known bucket prefix
    for (const b of allBuckets) {
      if (pathname.startsWith(`${b}/`)) {
        return { bucket: b, key: pathname.slice(b.length + 1) };
      }
    }

    return { key: pathname };
  } catch {
    // Raw key string — check if prefixed with any known bucket
    const { allBuckets } = getBucketConfig();
    for (const b of allBuckets) {
      if (urlOrKey.startsWith(`${b}/`)) {
        return { bucket: b, key: urlOrKey.slice(b.length + 1) };
      }
    }
    return { key: urlOrKey };
  }
};

/**
 * Backward compatibility helper to extract just the storage KEY.
 */
export const extractKeyFromUrl = (url: string): string => {
  return extractBucketAndKey(url).key;
};

/**
 * Resolves which bucket holds a given key without unneeded round-trips.
 * Fast-path:
 * 1. Explicit bucket extracted from URL / key (0 ms)
 * 2. In-memory cache hit (~0.001 ms)
 * 3. Redis cache hit (~0.5 ms)
 * 4. Defaults to primary bucket
 */
export const resolveBucketForKey = async (
  keyOrUrl: string
): Promise<{ bucket: string; key: string; isExplicit: boolean }> => {
  const parsed = extractBucketAndKey(keyOrUrl);
  if (parsed.bucket) {
    return { bucket: parsed.bucket, key: parsed.key, isExplicit: true };
  }

  const cached = await getCachedBucket(parsed.key);
  if (cached) {
    return { bucket: cached, key: parsed.key, isExplicit: true };
  }

  const { primaryBucket, allBuckets } = getBucketConfig();
  if (allBuckets.length > 1 && !parsed.key.startsWith('uploads/') && !parsed.key.startsWith('/uploads/')) {
    const found = await probeBucketsForKey(parsed.key, allBuckets);
    if (found) return { bucket: found, key: parsed.key, isExplicit: true };
  }
  return { bucket: primaryBucket, key: parsed.key, isExplicit: false };
};

// Concurrent lookups of the same bare key share one probe
const inflightProbes = new Map<string, Promise<string | null>>();

/**
 * Finds which bucket holds a bare key by HEAD-ing every bucket in parallel
 * (first hit wins) instead of trying them one after another. Caches the winner.
 */
const probeBucketsForKey = (key: string, buckets: string[]): Promise<string | null> => {
  const existing = inflightProbes.get(key);
  if (existing) return existing;

  const probe = (async () => {
    try {
      const winner = await Promise.any(
        buckets.map(async bucket => {
          await getS3ClientForBucket(bucket).send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
          return bucket;
        })
      );
      setCachedBucket(key, winner).catch(() => {});
      return winner;
    } catch {
      return null; // not in any bucket (or all probes failed)
    } finally {
      inflightProbes.delete(key);
    }
  })();
  inflightProbes.set(key, probe);
  return probe;
};

/** Profile, background and group pictures. */
export const isPublicPicture = (key: string): boolean => /^(avatars|backgrounds|uploads)\//.test(key) && !key.includes('..');

/** May whoever holds this link open the file? Pictures yes; anything else needs a link we signed. */
export const canOpenFile = (url: string): boolean =>
  isStorageUrl(url) && (isPublicPicture(extractBucketAndKey(url).key) || hasValidSignature(url));

// ─── LOAD-BALANCED UPLOAD (FILEBASE ONLY) ────────────────────────────────────

/**
 * Upload a file stream or buffer to Filebase using the Bucket Load Balancer.
 * Distributes writes across active buckets via Round-Robin or configured strategy.
 * If the selected bucket errors or hits quota limits, the circuit breaker trips
 * and the upload automatically retries against the next healthy bucket in the pool.
 *
 * NOTE: All uploads are strictly uploaded to Filebase S3 only (no local storage).
 *
 * Files are locked before they leave the server (see ./fileLock), so the storage company and anyone
 * who gets into the bucket can't open them. Profile and group pictures are not: they are shown to
 * everyone, and phones load them straight from storage.
 */
export const uploadToFilebase = async (
  fileData: Buffer | fs.ReadStream,
  originalKey: string,
  contentType: string
): Promise<{ url: string; key: string; bucket: string }> => {
  const locked = !isPublicPicture(originalKey);
  const fileKey = locked ? lockedPath(originalKey) : originalKey;
  const config = getBucketConfig();

  if (config.activeBuckets.length === 0) {
    throw new Error('No active Filebase storage buckets configured');
  }

  // If fileData is a ReadStream from a file on disk, read it as a Buffer if <= 50MB
  // so that S3 upload (and any automatic retries across candidate buckets) is 100% reliable
  // with exact Content-Length and no consumed-stream issues.
  let preparedData: Buffer | fs.ReadStream = fileData;
  let sourceFilePath: string | undefined;

  if (fileData instanceof fs.ReadStream) {
    const p = (fileData as any).path;
    if (typeof p === 'string' && fs.existsSync(p)) {
      sourceFilePath = p;
      try {
        const stat = fs.statSync(p);
        if (stat.size <= 50 * 1024 * 1024) {
          preparedData = fs.readFileSync(p);
        }
      } catch {}
    }
  }

  if (locked && Buffer.isBuffer(preparedData)) preparedData = await lockBuffer(fileKey, preparedData);

  // Get prioritized list of upload target buckets (selected strategy first, then failover standbys)
  const candidateBuckets = bucketLoadBalancer.selectUploadCandidates();
  let lastError: any = null;

  for (let i = 0; i < candidateBuckets.length; i++) {
    const targetBucket = candidateBuckets[i];
    const client = getS3ClientForBucket(targetBucket);

    bucketLoadBalancer.recordUploadStart(targetBucket);

    try {
      let bodyData: Buffer | Readable = preparedData;
      // If retrying with a large stream (>50MB), recreate stream from disk if path exists
      if (i > 0 && sourceFilePath && fs.existsSync(sourceFilePath)) {
        bodyData = fs.createReadStream(sourceFilePath);
      }

      if (locked && !Buffer.isBuffer(bodyData)) bodyData = pipeline(bodyData, new LockStream(fileKey), () => {});

      const upload = new Upload({
        client,
        params: {
          Bucket: targetBucket,
          Key: fileKey,
          Body: bodyData,
          ContentType: contentType,
        },
      });

      await upload.done();

      bucketLoadBalancer.recordUploadSuccess(targetBucket);
      bucketLoadBalancer.recordBytes(targetBucket, Buffer.isBuffer(preparedData) ? preparedData.length : sourceFilePath ? safeSize(sourceFilePath) : 0);
      setCachedBucket(fileKey, targetBucket).catch(() => {});

      if (i > 0) {
        console.info(
          `ℹ️ [BucketLoadBalancer] Upload succeeded on failover bucket: "${targetBucket}" (after failure on primary selection).`
        );
      }

      // Always return path-style URL so the exact storage bucket is permanently encoded
      const url = `https://s3.filebase.com/${targetBucket}/${fileKey}`;
      return { url, key: fileKey, bucket: targetBucket };
    } catch (error: any) {
      lastError = error;
      bucketLoadBalancer.recordUploadFailure(targetBucket, error);
      console.warn(
        `⚠️ [BucketLoadBalancer] Upload to bucket "${targetBucket}" failed (${error?.message || error}). Trying next bucket in pool...`
      );
    }
  }

  // Strictly Filebase only: throw error if all active buckets fail
  console.error('❌ [Filebase] All configured Filebase S3 buckets failed for upload:', lastError);
  throw new Error(`Filebase S3 upload failed across all active buckets: ${lastError?.message || lastError}`);
};

// ─── PRESIGNED MEDIA URLS ────────────────────────────────────────────────────

/**
 * Generate a short-lived (1 hour) presigned URL for accessing a private Filebase object.
 * Automatically resolves the correct storage bucket and client credentials.
 */
export const getSignedMediaUrl = async (keyOrUrl: string, downloadName?: string): Promise<string> => {
  if (keyOrUrl.startsWith('http') && !keyOrUrl.includes('filebase.com')) {
    return keyOrUrl;
  }
  const { bucket, key } = await resolveBucketForKey(keyOrUrl);
  const client = getS3ClientForBucket(bucket);
  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ...(downloadName && { ResponseContentDisposition: `attachment; filename="${downloadName}"` }),
  });
  return await getSignedUrl(client, command, { expiresIn: 3600 });
};

/**
 * Cached variant of getSignedMediaUrl for hot read paths (avatars, profile images).
 * Presigning is cached in Redis for 50 minutes to preserve browser cache and eliminate latency.
 */
export const getSignedMediaUrlCached = async (keyOrUrl: string): Promise<string> => {
  if (keyOrUrl.startsWith('http') && !keyOrUrl.includes('filebase.com')) {
    return keyOrUrl;
  }
  const { bucket, key } = await resolveBucketForKey(keyOrUrl);
  const cacheKey = `media:signed:${bucket}:${key}`;
  try {
    const { getCache, setCache } = await import('./redis');
    const cached = await getCache(cacheKey);
    if (cached && typeof cached === 'string') return cached;
    const signed = await getSignedMediaUrl(keyOrUrl);
    await setCache(cacheKey, signed, 3000);
    return signed;
  } catch {
    return getSignedMediaUrl(keyOrUrl);
  }
};

const lockedSizes = new Map<string, number>();
/** The real size of a locked file. Video players ask for many parts of the same file, so remember it. */
const lockedFileSize = async (client: S3Client, bucket: string, key: string): Promise<number> => {
  let size = lockedSizes.get(key);
  if (size === undefined) {
    const { ContentLength } = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    size = originalSize(ContentLength || 0);
    if (lockedSizes.size >= 5000) lockedSizes.clear();
    lockedSizes.set(key, size);
  }
  return size;
};

// ─── STREAMING & PROXYING ────────────────────────────────────────────────────

/**
 * Streams a Filebase object directly to the client response with proper cross-origin headers.
 * Supports Range headers for smooth audio and video streaming on mobile & desktop browsers.
 */
export const streamS3Object = async (
  keyOrUrl: string,
  res: Response,
  downloadName?: string,
  range?: string
): Promise<void> => {
  if (keyOrUrl.startsWith('http') && !keyOrUrl.includes('filebase.com')) {
    res.redirect(keyOrUrl);
    return;
  }

  const { bucket: resolvedBucket, key } = await resolveBucketForKey(keyOrUrl);
  const inBucket = !!extractBucketAndKey(keyOrUrl).bucket;

  // Helper to locate a local file across all potential upload directories
  const findLocalPath = (fileIdentifier: string): string | null => {
    const raw = fileIdentifier.replace(/^\/?uploads\//, '').replace(/^.*[\\\/]/, '');
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {}

    const candidates = [
      path.join(uploadsDir, raw),
      path.join(uploadsDir, decoded),
      path.join(__dirname, '..', 'uploads', raw),
      path.join(__dirname, '..', 'uploads', decoded),
      path.join(__dirname, '..', 'Backend', 'uploads', raw),
      path.join(__dirname, '..', 'Backend', 'uploads', decoded),
      path.join(process.cwd(), 'uploads', raw),
      path.join(process.cwd(), 'uploads', decoded),
      path.join(process.cwd(), 'Backend', 'uploads', raw),
      path.join(process.cwd(), 'Backend', 'uploads', decoded),
    ];

    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  };

  // Handle local fallback files directly
  if (!inBucket && (key.startsWith('/uploads/') || key.startsWith('uploads/') || keyOrUrl.includes('/uploads/'))) {
    const localPath = findLocalPath(key);
    if (localPath) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (downloadName) {
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(downloadName)}"`);
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, Content-Type');
      }
      fs.createReadStream(localPath).pipe(res);
      return;
    } else {
      res.status(404).json({ message: 'Local file not found' });
      return;
    }
  }

  const { allBuckets } = getBucketConfig();

  // Try the resolved bucket first, then remaining fallback buckets
  const candidateBuckets = [
    resolvedBucket,
    ...allBuckets.filter(b => b !== resolvedBucket),
  ];

  let lastError: any = null;

  for (let i = 0; i < candidateBuckets.length; i++) {
    const currentBucket = candidateBuckets[i];
    const client = getS3ClientForBucket(currentBucket);

    try {
      // A locked file is stored in pieces, so a request for part of it needs the pieces around it.
      const locked = isLockedPath(key);
      let pieces: PieceRange | null = null;
      if (locked && range) {
        const size = await lockedFileSize(client, currentBucket, key);
        pieces = pieceRange(range, size);
        if (!pieces) { res.status(416).setHeader('Content-Range', `bytes */${size}`); res.end(); return; }
      }
      const command = new GetObjectCommand({
        Bucket: currentBucket,
        Key: key,
        ...(range && { Range: pieces ? pieces.storedRange : range }),
        ...(downloadName && { ResponseContentDisposition: `attachment; filename="${downloadName}"` }),
      });

      const response = await client.send(command);
      if (locked) {
        if (pieces) {
          response.ContentLength = pieces.end - pieces.start + 1;
          response.ContentRange = `bytes ${pieces.start}-${pieces.end}/${await lockedFileSize(client, currentBucket, key)}`;
        } else {
          response.ContentLength = originalSize(response.ContentLength!);
        }
      }

      // Successfully retrieved! Cache bucket association for future instant lookups
      setCachedBucket(key, currentBucket).catch(() => {});

      if (range && response.ContentRange) {
        res.status(206);
      }

      if (response.ContentType) {
        res.setHeader('Content-Type', response.ContentType);
      }
      if (response.ContentLength) {
        res.setHeader('Content-Length', response.ContentLength);
      }
      if (response.ContentRange) {
        res.setHeader('Content-Range', response.ContentRange);
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');

      if (!range) {
        res.setHeader('Cache-Control', `${isPublicPicture(key) ? 'public' : 'private'}, max-age=86400, stale-while-revalidate=604800`);
        res.setHeader('Vary', 'Accept-Encoding');
      }

      if (downloadName) {
        res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, Content-Type');
      }

      const body = response.Body as Readable;
      const stream: Readable = locked ? pipeline(body, new UnlockStream(key, pieces || undefined), () => {}) as unknown as Readable : body;
      // Destroy the S3 body if the client disconnects, and never leave an unhandled stream error
      res.on('close', () => stream.destroy());
      stream.on('error', err => {
        console.error(`[Filebase] Stream error for key: ${key}`, err);
        if (!res.headersSent) res.status(500).end();
        else res.destroy(err);
      });
      stream.pipe(res);
      return;
    } catch (error: any) {
      lastError = error;
      const isNotFound =
        error.name === 'NoSuchKey' ||
        error.name === 'NoSuchBucket' ||
        error.name === 'NotFound' ||
        error.$metadata?.httpStatusCode === 404;

      if (!isNotFound && error.name !== 'AccessDenied') {
        break;
      }
    }
  }

  // Resilient fallback: If not found on S3, check if it was saved locally
  const localFallbackPath = findLocalPath(key);
  if (localFallbackPath) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (downloadName) {
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(downloadName)}"`);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, Content-Type');
    }
    fs.createReadStream(localFallbackPath).pipe(res);
    return;
  }

  console.error(`[Filebase] Streaming error for key: ${key}`, lastError);
  if (
    lastError?.name === 'NoSuchKey' ||
    lastError?.name === 'NoSuchBucket' ||
    lastError?.name === 'NotFound' ||
    lastError?.$metadata?.httpStatusCode === 404
  ) {
    res.status(404).json({ message: 'File not found on storage server' });
  } else {
    res.status(500).json({ message: 'Error streaming file: ' + (lastError?.message || 'Unknown error') });
  }
};

// ─── LOCKING FILES THAT ARE ALREADY STORED ───────────────────────────────────

const hashFile = async (filePath: string): Promise<string> => {
  const hash = crypto.createHash('sha256');
  for await (const part of fs.createReadStream(filePath)) hash.update(part as Buffer);
  return hash.digest('hex');
};

/**
 * Store a locked copy of a file that was saved readable (call recordings arrive that way, straight
 * from LiveKit) and check that it opens to exactly the same content. The original stays: update
 * whatever points to it first, then delete it.
 */
export const makeLockedCopy = async (keyOrUrl: string): Promise<{ url: string; key: string; bucket: string }> => {
  const { bucket, key } = await resolveBucketForKey(keyOrUrl);
  if (isLockedPath(key)) throw new Error('This file is already locked');
  const { ContentType } = await getS3ClientForBucket(bucket).send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  const original = await downloadS3ObjectToTempFile(keyOrUrl);
  let check: string | undefined;
  try {
    const copy = await uploadToFilebase(fs.createReadStream(original), key, ContentType || 'application/octet-stream');
    check = await downloadS3ObjectToTempFile(copy.url);
    if (await hashFile(original) !== await hashFile(check)) {
      await deleteFromFilebase(copy.url);
      throw new Error('The locked copy did not match the original');
    }
    return copy;
  } finally {
    for (const p of [original, check]) if (p) try { fs.unlinkSync(p); } catch { /* already gone */ }
  }
};

// ─── DELETION & DOWNLOAD HELPERS ─────────────────────────────────────────────

/**
 * Delete an object across Filebase buckets with their respective credentials.
 */
export const deleteFromFilebase = async (keyOrUrl: string): Promise<void> => {
  const { bucket: resolvedBucket, key, isExplicit } = await resolveBucketForKey(keyOrUrl);
  const { allBuckets } = getBucketConfig();

  // Unknown location → try every bucket; known location → just that one
  const targets = isExplicit ? [resolvedBucket] : allBuckets;
  await Promise.allSettled(
    targets.map(bucket => {
      const client = getS3ClientForBucket(bucket);
      return client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    })
  );

  memoryBucketCache.delete(key);
  try {
    const { deleteCache } = await import('./redis');
    await deleteCache(`media:bucket:${key}`);
  } catch {}
};

/**
 * Download a Filebase/S3 object to a temp file, searching primary & fallback buckets.
 */
export const downloadS3ObjectToTempFile = async (keyOrUrl: string): Promise<string> => {
  const { bucket: resolvedBucket, key } = await resolveBucketForKey(keyOrUrl);
  const { allBuckets } = getBucketConfig();
  const ext = path.extname(key) || '.ogg';
  const tmpPath = path.join(os.tmpdir(), `egress-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);

  const candidateBuckets = [
    resolvedBucket,
    ...allBuckets.filter(b => b !== resolvedBucket),
  ];

  let lastError: any = null;

  for (const currentBucket of candidateBuckets) {
    try {
      const client = getS3ClientForBucket(currentBucket);
      const command = new GetObjectCommand({ Bucket: currentBucket, Key: key });
      const response = await client.send(command);
      const body = response.Body as Readable;

      await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(tmpPath);
        const finished = (err?: Error | null) => (err ? reject(err) : resolve());
        if (isLockedPath(key)) pipeline(body, new UnlockStream(key), out, finished);
        else pipeline(body, out, finished);
      });

      setCachedBucket(key, currentBucket).catch(() => {});
      return tmpPath;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error(`Could not download S3 object ${key}`);
};
