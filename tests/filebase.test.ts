import { describe, it, expect, beforeEach } from 'vitest';
import { getBucketConfig, resetBucketConfigCache, extractBucketAndKey, bucketLoadBalancer } from '../utils/filebase';

const setEnv = (env: Record<string, string>) => {
  for (const k of Object.keys(process.env)) if (k.startsWith('FILEBASE_')) delete process.env[k];
  Object.assign(process.env, { FILEBASE_ACCESS_KEY: 'ak', FILEBASE_SECRET_KEY: 'sk', ...env });
  resetBucketConfigCache();
};

describe('bucket config', () => {
  beforeEach(() => setEnv({}));

  it('parses weights, caps and fallback buckets', () => {
    setEnv({ FILEBASE_BUCKET: 'b21:weight=2:max=4,b22', FILEBASE_FALLBACK_BUCKETS: 'old' });
    const c = getBucketConfig();
    expect(c.activeBuckets).toEqual(['b21', 'b22']);
    expect(c.fallbackBuckets).toEqual(['old']);
    expect(c.bucketWeights.b21).toBe(2);
    expect(c.bucketMaxBytes.b21).toBe(4 * 1024 ** 3);
    expect(c.bucketMaxBytes.b22).toBeUndefined();
  });

  it('uses fallback credentials only for fallback buckets', () => {
    setEnv({
      FILEBASE_BUCKET: 'b21',
      FILEBASE_FALLBACK_BUCKET: 'old',
      FILEBASE_FALLBACK_ACCESS_KEY: 'fak',
      FILEBASE_FALLBACK_SECRET_KEY: 'fsk',
    });
    const c = getBucketConfig();
    expect(c.bucketCredentials.old.accessKeyId).toBe('fak');
    expect(c.bucketCredentials.b21.accessKeyId).toBe('ak');
  });

  it('memoizes config', () => {
    expect(getBucketConfig()).toBe(getBucketConfig());
  });
});

describe('key parsing', () => {
  it('reads bucket from path-style and virtual-hosted URLs', () => {
    expect(extractBucketAndKey('https://s3.filebase.com/b21/messages/x.png')).toEqual({ bucket: 'b21', key: 'messages/x.png' });
    expect(extractBucketAndKey('https://b22.s3.filebase.com/a/b.png')).toEqual({ bucket: 'b22', key: 'a/b.png' });
  });
});

describe('load balancer', () => {
  it('skips tripped buckets, puts them last, and honours capacity caps', () => {
    setEnv({ FILEBASE_BUCKET: 'b1:max=1,b2,b3' });
    bucketLoadBalancer.recordUploadFailure('b2', { $metadata: { httpStatusCode: 403 } });
    bucketLoadBalancer.recordBytes('b1', 2 * 1024 ** 3);
    const order = bucketLoadBalancer.selectUploadCandidates();
    expect(order[0]).toBe('b3');
    expect(order.slice(-2)).toEqual(expect.arrayContaining(['b1', 'b2']));
    expect(order).toHaveLength(3);
  });
});
