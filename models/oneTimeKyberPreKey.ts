import mongoose, { Document, Schema } from 'mongoose';

/**
 * Single-use Kyber prekeys for PQXDH post-quantum hardened session setup.
 */
export interface IOneTimeKyberPreKey extends Document {
  userId: mongoose.Types.ObjectId;
  deviceId: string;
  keyId: number;
  publicKey: string; // base64
  signature: string; // base64
  createdAt: Date;
}

const OneTimeKyberPreKeySchema: Schema<IOneTimeKyberPreKey> = new Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, required: true },
    keyId: { type: Number, required: true },
    publicKey: { type: String, required: true },
    signature: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

OneTimeKyberPreKeySchema.index({ userId: 1, deviceId: 1, keyId: 1 }, { unique: true });
OneTimeKyberPreKeySchema.index({ userId: 1, deviceId: 1, createdAt: 1 });

export const OneTimeKyberPreKey = mongoose.model<IOneTimeKyberPreKey>('OneTimeKyberPreKey', OneTimeKyberPreKeySchema);
