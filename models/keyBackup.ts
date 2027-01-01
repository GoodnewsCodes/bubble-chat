import mongoose, { Document, Schema } from 'mongoose';

/**
 * Someone's message history, locked on their device with a recovery code only they have.
 * We hold the locked file and a fingerprint that tells whether a code is the right one. Neither can
 * open the backup.
 */
export interface IKeyBackup extends Document {
  userId: mongoose.Types.ObjectId;
  /** The locked file in storage. */
  blobUrl: string;
  /** Goes up by one with each save, so a device that is behind can't overwrite newer history. */
  version: number;
  sizeBytes?: number;
  svrVerifier: string;
  attemptCount: number;
  lockedUntil?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const KeyBackupSchema: Schema<IKeyBackup> = new Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    blobUrl: { type: String, required: true },
    version: { type: Number, default: 1 },
    sizeBytes: { type: Number },
    svrVerifier: { type: String, required: true },
    attemptCount: { type: Number, default: 0 },
    lockedUntil: { type: Date },
  },
  { timestamps: true }
);

export const KeyBackup = mongoose.model<IKeyBackup>('KeyBackup', KeyBackupSchema);
