import crypto from 'crypto';

const ALGORITHM_GCM = 'aes-256-gcm';
const ALGORITHM_CTR = 'aes-256-ctr'; // For backwards compatibility
const PREFIX = 'enc:';

function getKey(): Buffer {
  const raw = process.env.DB_ENCRYPTION_KEY || 'master_pump_default_key_do_not_use';
  return crypto.createHash('sha256').update(raw).digest();
}

export function encrypt(plainText: string): string {
  if (isEncrypted(plainText)) return plainText;
  const key = getKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM_GCM, key, iv);
  
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  
  return PREFIX + iv.toString('hex') + ':' + authTag.toString('hex') + ':' + encrypted.toString('hex');
}

export function decrypt(cipherText: string): string {
  if (!isEncrypted(cipherText)) return cipherText;
  const raw = cipherText.slice(PREFIX.length);
  const parts = raw.split(':');
  const key = getKey();

  // Lazy Migration Support
  if (parts.length === 2) {
    // Old CTR format: iv:encHex
    const iv = Buffer.from(parts[0], 'hex');
    const encrypted = Buffer.from(parts[1], 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM_CTR, key, iv);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  } else if (parts.length === 3) {
    // New GCM format: iv:authTag:encHex
    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const encrypted = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM_GCM, key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  }

  throw new Error('Invalid encryption format');
}

export function isEncrypted(text: string): boolean {
  return text.startsWith(PREFIX);
}

// Function to check if a key needs upgrading to GCM
export function needsMigration(cipherText: string): boolean {
  if (!isEncrypted(cipherText)) return true;
  const raw = cipherText.slice(PREFIX.length);
  return raw.split(':').length === 2; // CTR format needs migration
}
