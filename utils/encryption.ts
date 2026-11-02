import * as crypto from 'crypto';

const PREFIX = 'enc:v1:';

let cachedKey: Buffer | null = null;

/**
 * Returns a 32-byte AES-256 key deterministically derived from server secret.
 */
export function getServerEncryptionKey(): Buffer {
  if (cachedKey) return cachedKey;
  const secret =
    process.env.ENCRYPTION_KEY ||
    process.env.JWT_KEY ||
    process.env.JWT_REFRESH_KEY ||
    'bubblespace-master-transcript-and-brain-encryption-key-2026';
  cachedKey = crypto.createHash('sha256').update(secret).digest();
  return cachedKey;
}

/**
 * Checks if a string is encrypted with the enc:v1 format.
 */
export function isEncrypted(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/**
 * Encrypts a plaintext string using AES-256-GCM.
 * Output format: enc:v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>
 */
export function encryptText(plain: string | null | undefined): string {
  if (!plain || typeof plain !== 'string') return plain as any;
  if (plain.startsWith(PREFIX)) return plain; // Already encrypted

  try {
    const key = getServerEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let ciphertext = cipher.update(plain, 'utf8', 'hex');
    ciphertext += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${PREFIX}${iv.toString('hex')}:${authTag}:${ciphertext}`;
  } catch (err) {
    console.error('[Encryption] Failed to encrypt text:', err);
    return plain;
  }
}

/**
 * Decrypts an AES-256-GCM ciphertext formatted as enc:v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>.
 * If the string does not start with the prefix, it is returned as-is (plaintext).
 */
export function decryptText(cipherText: string | null | undefined): string {
  if (!cipherText || typeof cipherText !== 'string') return cipherText as any;
  if (!cipherText.startsWith(PREFIX)) return cipherText; // Plaintext legacy string

  try {
    const parts = cipherText.split(':');
    if (parts.length !== 5) return cipherText;
    const iv = Buffer.from(parts[2], 'hex');
    const authTag = Buffer.from(parts[3], 'hex');
    const encryptedHex = parts[4];

    const key = getServerEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    console.error('[Encryption] Failed to decrypt text:', err);
    return cipherText;
  }
}

/**
 * Encrypts transcript chunks array: [{ speaker, speakerId, text, timestamp }]
 */
export function encryptChunks<T extends { text: string }>(chunks: T[]): T[] {
  if (!Array.isArray(chunks)) return chunks;
  return chunks.map(c => ({
    ...c,
    text: encryptText(c.text),
  }));
}

/**
 * Decrypts transcript chunks array: [{ speaker, speakerId, text, timestamp }]
 */
export function decryptChunks<T extends { text: string }>(chunks: T[]): T[] {
  if (!Array.isArray(chunks)) return chunks;
  return chunks.map(c => ({
    ...c,
    text: decryptText(c.text),
  }));
}
