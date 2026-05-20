import mongoose, { Schema, Document } from 'mongoose';
import { encrypt, decrypt, isEncrypted, needsMigration } from '../utils/crypto';

export type WalletPersona = 'scalper' | 'hodler' | 'swing' | 'sniper' | 'cold' | 'panic';

export interface IWallet extends Document {
  address: string;
  privateKey: string;
  type: 'master' | 'node' | 'sub';
  persona?: WalletPersona;
  retired?: boolean;
  label?: string;
  tokenAta?: string;
  lastKnownBalance?: string;
  lastKnownBalanceUpdatedAt?: Date;
  solBalance?: string;
  solBalanceUpdatedAt?: Date;
  createdAt: Date;
}

const WalletSchema: Schema = new Schema({
  address: { type: String, required: true, unique: true },
  privateKey: { type: String, required: true },
  type: { type: String, enum: ['master', 'node', 'sub'], default: 'sub' },
  persona: { type: String, enum: ['scalper', 'hodler', 'swing', 'sniper', 'cold', 'panic'], default: 'swing' },
  retired: { type: Boolean, default: false },
  label: { type: String },
  tokenAta: { type: String },
  lastKnownBalance: { type: String, default: '0' },
  lastKnownBalanceUpdatedAt: { type: Date },
  solBalance: { type: String, default: '0' },
  solBalanceUpdatedAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
});

// Pre-save hook: encrypt private key before saving
WalletSchema.pre('save', function (next) {
  if (this.isModified('privateKey') && !isEncrypted(this.privateKey as string)) {
    this.privateKey = encrypt(this.privateKey as string);
  }
  next();
});

// Static helper to get decrypted key
WalletSchema.statics.getDecryptedKey = async function (walletId: string): Promise<string> {
  const wallet = await this.findById(walletId);
  if (!wallet) throw new Error('Wallet not found');
  const pk = wallet.privateKey;
  // Lazy migration: if not encrypted yet, encrypt and save
  if (!isEncrypted(pk)) {
    wallet.privateKey = encrypt(pk);
    await wallet.save();
    return pk;
  }
  
  const decrypted = decrypt(pk);
  
  // Lazy migration for CTR -> GCM
  if (needsMigration(pk)) {
    wallet.privateKey = encrypt(decrypted);
    await wallet.save();
  }
  
  return decrypted;
};

// Instance method to get decrypted key
WalletSchema.methods.getDecryptedPK = function (): string {
  return decrypt(this.privateKey);
};

// Decrypt helper (standalone function for convenience)
export function decryptWalletKey(encryptedKey: string): string {
  return decrypt(encryptedKey);
}

const WalletModel = mongoose.model<IWallet>('Wallet', WalletSchema);
export default WalletModel;
