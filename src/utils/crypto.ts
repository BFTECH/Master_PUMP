import crypto from 'crypto';

const ALGORITHM = 'aes-256-ctr';
const PREFIX = 'enc:';

function getKey(): Buffer {
  const raw = process.env.DB_ENCRYPTION_KEY || 'master_pump_default_key_do_not_use';
  return crypto.createHash('sha256').update(raw).digest();
}

export function encrypt(plainText: string): string {
  if (isEncrypted(plainText)) return plainText;
  const key = getKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  return PREFIX + iv.toString('hex') + ':' + encrypted.toString('hex');
}

export function decrypt(cipherText: string): string {
  if (!isEncrypted(cipherText)) return cipherText;
  const raw = cipherText.slice(PREFIX.length);
  const [ivHex, encHex] = raw.split(':');
  const key = getKey();
  const iv = Buffer.from(ivHex, 'hex');
  const encrypted = Buffer.from(encHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function isEncrypted(text: string): boolean {
  return text.startsWith(PREFIX);
}
