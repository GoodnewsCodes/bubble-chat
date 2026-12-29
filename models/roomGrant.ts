import mongoose, { Schema } from 'mongoose';

/** One person allowed into one call room: they were rung, admitted, or used a signed link. */
const RoomGrantSchema = new Schema({
  roomId: { type: String, required: true },
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  expiresAt: { type: Date, required: true },
});

RoomGrantSchema.index({ roomId: 1, user: 1 }, { unique: true });
RoomGrantSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RoomGrant = mongoose.model('RoomGrant', RoomGrantSchema);
