const mongoose = require('../node_modules/mongoose');
const crypto = require('crypto');
const dns = require('dns');

dns.setDefaultResultOrder('ipv4first');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const MONGO_URI = process.env.MONGODB_URI;
if (!MONGO_URI) throw new Error('MONGODB_URI is required');
const PREFIX = 'enc:v1:';

// Old one-off script (enc:v1). New data is locked by db/lockedFields.ts with DATA_KEYS instead.
const secret = process.env.ENCRYPTION_KEY || process.env.JWT_KEY;
if (!secret) throw new Error('ENCRYPTION_KEY or JWT_KEY is required');

const key = crypto.createHash('sha256').update(secret).digest();

function encryptText(plain) {
  if (!plain || typeof plain !== 'string') return plain;
  if (plain.startsWith(PREFIX)) return plain;
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let ciphertext = cipher.update(plain, 'utf8', 'hex');
    ciphertext += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${PREFIX}${iv.toString('hex')}:${authTag}:${ciphertext}`;
  } catch (err) {
    console.error('Encryption error:', err);
    return plain;
  }
}

function decryptText(cipherText) {
  if (!cipherText || typeof cipherText !== 'string' || !cipherText.startsWith(PREFIX)) return cipherText;
  try {
    const parts = cipherText.split(':');
    if (parts.length !== 5) return cipherText;
    const iv = Buffer.from(parts[2], 'hex');
    const authTag = Buffer.from(parts[3], 'hex');
    const encryptedHex = parts[4];
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    let dec = decipher.update(encryptedHex, 'hex', 'utf8');
    dec += decipher.final('utf8');
    return dec;
  } catch (err) {
    console.error('Decryption error:', err);
    return cipherText;
  }
}

async function runMigration() {
  console.log('Connecting to MongoDB Atlas...');
  await mongoose.connect(MONGO_URI, { dbName: 'test', family: 4 });
  const db = mongoose.connection.db;

  console.log('\n--- 1. MIGRATING MEETING TRANSCRIPTS & SUMMARIES ---');
  const meetings = await db.collection('meetings').find({
    $or: [
      { transcriptRaw: { $exists: true, $ne: '' } },
      { summary: { $exists: true, $ne: '' } },
      { 'transcriptChunks.0': { $exists: true } },
    ],
  }).toArray();

  console.log(`Found ${meetings.length} meetings with potential transcript/summary data.`);
  let meetingsUpdated = 0;

  for (const m of meetings) {
    const updates = {};
    if (m.transcriptRaw && typeof m.transcriptRaw === 'string' && !m.transcriptRaw.startsWith(PREFIX)) {
      updates.transcriptRaw = encryptText(m.transcriptRaw);
    }
    if (m.summary && typeof m.summary === 'string' && !m.summary.startsWith(PREFIX)) {
      updates.summary = encryptText(m.summary);
    }
    if (Array.isArray(m.transcriptChunks) && m.transcriptChunks.length > 0) {
      let chunksModified = false;
      const newChunks = m.transcriptChunks.map(c => {
        if (c.text && typeof c.text === 'string' && !c.text.startsWith(PREFIX)) {
          chunksModified = true;
          return { ...c, text: encryptText(c.text) };
        }
        return c;
      });
      if (chunksModified) {
        updates.transcriptChunks = newChunks;
      }
    }

    if (Object.keys(updates).length > 0) {
      await db.collection('meetings').updateOne(
        { _id: m._id },
        { $set: updates }
      );
      meetingsUpdated++;
    }
  }
  console.log(`Successfully encrypted ${meetingsUpdated} meetings.`);

  console.log('\n--- 2. MIGRATING ORG DOCUMENTS (BRAIN KNOWLEDGE BASE) ---');
  const docs = await db.collection('orgdocuments').find({
    content: { $exists: true, $ne: '' }
  }).toArray();

  console.log(`Found ${docs.length} OrgDocuments to evaluate.`);
  let docsUpdated = 0;

  for (const doc of docs) {
    if (doc.content && typeof doc.content === 'string' && !doc.content.startsWith(PREFIX)) {
      const encryptedContent = encryptText(doc.content);
      await db.collection('orgdocuments').updateOne(
        { _id: doc._id },
        { $set: { content: encryptedContent } }
      );
      docsUpdated++;
    }
  }
  console.log(`Successfully encrypted ${docsUpdated} OrgDocuments.`);

  console.log('\n--- 3. VERIFICATION PASS ---');
  const sampleMeeting = await db.collection('meetings').findOne({
    transcriptRaw: { $exists: true, $ne: '' }
  });
  if (sampleMeeting) {
    console.log('Sample meeting ID:', sampleMeeting._id);
    console.log('Encrypted transcriptRaw starts with prefix:', sampleMeeting.transcriptRaw.startsWith(PREFIX));
    console.log('Sample transcriptRaw ciphertext preview:', sampleMeeting.transcriptRaw.substring(0, 60) + '...');
    const decrypted = decryptText(sampleMeeting.transcriptRaw);
    console.log('Decrypted preview:', decrypted.substring(0, 60) + '...');
  }

  const sampleDoc = await db.collection('orgdocuments').findOne();
  if (sampleDoc) {
    console.log('Sample OrgDoc ID:', sampleDoc._id, 'title:', sampleDoc.title);
    console.log('Encrypted content starts with prefix:', sampleDoc.content.startsWith(PREFIX));
    console.log('Sample content ciphertext preview:', sampleDoc.content.substring(0, 60) + '...');
    const decryptedDoc = decryptText(sampleDoc.content);
    console.log('Decrypted content preview:', decryptedDoc.substring(0, 60) + '...');
  }

  console.log('\n✅ MIGRATION COMPLETED SUCCESSFULLY!');
  await mongoose.disconnect();
}

runMigration().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
