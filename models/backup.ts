import mongoose, { Document, Schema } from 'mongoose';
import { lockFields } from '../db/lockedFields';

export interface IBackup extends Document {
  userId: mongoose.Types.ObjectId;
  backupData: string;
  createdAt: Date;
  updatedAt: Date;
}

const BackupSchema: Schema<IBackup> = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    backupData: { type: String, required: true },
  },
  { timestamps: true }
);

// Unreadable in the database without DATA_KEYS
BackupSchema.plugin(lockFields, { paths: ['backupData'] });

export const Backup = mongoose.model<IBackup>('Backup', BackupSchema);
