import mongoose, { Schema, Document } from 'mongoose';
import { lockFields } from '../db/lockedFields';

export interface ICallLog extends Document {
  user: mongoose.Types.ObjectId;
  roomId: string;
  type: 'voice' | 'video';
  label: string;
  timestamp: Date;
  duration?: number;
  missed: boolean;
  // User-attached follow-up context for a past call.
  agenda?: string;
  notes?: string;
}

const CallLogSchema = new Schema<ICallLog>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    roomId: { type: String, required: true },
    type: { type: String, enum: ['voice', 'video'], required: true },
    label: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now },
    duration: { type: Number },
    missed: { type: Boolean, default: false },
    agenda: { type: String, default: '' },
    notes: { type: String, default: '' },
  },
  { timestamps: false }
);

// Unreadable in the database without DATA_KEYS
CallLogSchema.plugin(lockFields, { paths: ['agenda', 'notes'] });

export default mongoose.model<ICallLog>('CallLog', CallLogSchema);
