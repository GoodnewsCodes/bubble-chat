import dns from 'dns';
import mongoose from 'mongoose';
import type { mongo } from 'mongoose';
type Db = mongo.Db;

/**
 * Two MongoDB clusters:
 *  - PRIMARY (new)  → `MONGODB_URI`        → mongoose's default connection. All models live here; all writes go here.
 *  - LEGACY  (old)  → `MONGODB_URI_LEGACY` → optional. Old data stays here: it is read alongside primary and
 *                      edited in place, but never copied and never receives new documents. See ./legacyFallback.ts.
 *
 * If MONGODB_URI_LEGACY is unset (or equals MONGODB_URI) the app behaves as a normal single-DB app.
 */

const PRIMARY_DEFAULT_URI = 'mongodb://localhost:27017/bubble-chat';

const getPrimaryUri = (): string => process.env.MONGODB_URI || PRIMARY_DEFAULT_URI;
const getLegacyUri = (): string | undefined => {
  const uri = (process.env.MONGODB_URI_LEGACY || '').trim();
  if (!uri || uri === getPrimaryUri()) return undefined;
  return uri;
};

// Atlas SRV lookups fail on some networks with the system resolver — resolve A records directly first.
export const customDnsLookup: mongoose.ConnectOptions['lookup'] = (
  hostname: string,
  options: any,
  callback?: any
) => {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'object' ? options : {};

  if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1') {
    return dns.lookup(hostname, opts, cb);
  }

  dns.resolve4(hostname, (err, addresses) => {
    if (!err && addresses && addresses.length > 0) {
      if (opts.all) {
        return cb(null, addresses.map(addr => ({ address: addr, family: 4 })));
      }
      return cb(null, addresses[0], 4);
    }
    dns.lookup(hostname, opts, cb);
  });
};

// ─── PRIMARY ────────────────────────────────────────────────────────────────

let primaryPromise: Promise<typeof mongoose> | null = null;

export const connectPrimary = async (): Promise<void> => {
  if (mongoose.connection.readyState === 1) return;
  if (!primaryPromise) {
    primaryPromise = mongoose
      .connect(getPrimaryUri(), { lookup: customDnsLookup })
      .catch(err => {
        primaryPromise = null;
        throw err;
      });
  }
  await primaryPromise;
};

// ─── LEGACY (old data, edited in place) ─────────────────────────────────────────────────

let legacyConn: mongoose.Connection | null = null;
let legacyPromise: Promise<void> | null = null;
let legacyState: 'disabled' | 'connecting' | 'connected' | 'failed' = getLegacyUri() ? 'connecting' : 'disabled';
let legacyLastError: string | null = null;

/**
 * Connects the legacy cluster. Never throws: a dead legacy DB must not take the app down —
 * reads simply degrade to primary-only until it comes back.
 */
export const connectLegacy = async (): Promise<void> => {
  const uri = getLegacyUri();
  if (!uri) {
    legacyState = 'disabled';
    return;
  }
  if (legacyConn?.readyState === 1) return;
  if (!legacyPromise) {
    legacyPromise = (async () => {
      try {
        const conn = mongoose.createConnection(uri, {
          lookup: customDnsLookup,
          dbName: process.env.LEGACY_DB_NAME || undefined,
          // Never create collections or build indexes on legacy — it only holds the old data as-is
          autoIndex: false,
          autoCreate: false,
          maxPoolSize: 5,
          serverSelectionTimeoutMS: 8000,
        });
        await conn.asPromise();
        conn.on('disconnected', () => {
          legacyState = 'failed';
        });
        conn.on('reconnected', () => {
          legacyState = 'connected';
        });
        legacyConn = conn;
        legacyState = 'connected';
        legacyLastError = null;
      } catch (err: any) {
        legacyState = 'failed';
        legacyLastError = err?.message || String(err);
        console.error('⚠️ [DB] Legacy MongoDB unavailable — serving from primary only:', legacyLastError);
        legacyPromise = null; // allow a retry on the next request
      }
    })();
  }
  await legacyPromise;
};

/** Mongoose connection to the legacy DB, or null when disabled / down. Used by ./legacyFallback.ts. */
export const getLegacyConnection = (): mongoose.Connection | null => {
  if (legacyState !== 'connected' || !legacyConn || legacyConn.readyState !== 1) return null;
  return legacyConn;
};

/** Raw driver handle for the legacy DB, or null when disabled / down. */
export const getLegacyDb = (): Db | null => {
  if (legacyState !== 'connected' || !legacyConn || legacyConn.readyState !== 1) return null;
  return legacyConn.db as unknown as Db;
};

export const isLegacyEnabled = (): boolean => !!getLegacyUri();

// ─── COMBINED ───────────────────────────────────────────────────────────────

let installed = false;

export const connectDatabases = async (): Promise<void> => {
  await connectPrimary();
  if (!installed && isLegacyEnabled()) {
    installed = true;
    const { installLegacyFallback } = await import('./legacyFallback');
    installLegacyFallback();
  }
  // Legacy connects in parallel with startup but never blocks or fails it
  await connectLegacy();
};

export const dbHealth = () => ({
  primary: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
  legacy: legacyState,
  ...(legacyLastError ? { legacyError: legacyLastError } : {}),
});
