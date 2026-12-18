import { randomBytes, scryptSync } from 'node:crypto';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'));
}

export function randomToken(byteLength = 32): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

export function hashPassword(password: string, saltHex?: string): { salt: string; hash: string } {
  const salt = saltHex ?? randomBytes(16).toString('hex');
  const derived = scryptSync(password, Buffer.from(salt, 'hex'), 64).toString('hex');
  return { salt, hash: derived };
}

export async function verifyPassword(password: string, saltHex: string, expectedHashHex: string): Promise<boolean> {
  const { hash } = hashPassword(password, saltHex);
  return timingSafeEqualStr(hash, expectedHashHex);
}

export function assertValidDataKey(keyHex: string | undefined): string {
  const normalized = keyHex?.trim();
  if (!normalized || !/^[a-f0-9]{64}$/i.test(normalized)) {
    throw new Error('DATA_KEY must be a 64-character hexadecimal string.');
  }
  return normalized;
}

async function importAesKey(keyHex: string, usage: Array<'encrypt' | 'decrypt'>): Promise<CryptoKey> {
  const validHex = assertValidDataKey(keyHex);
  const raw = new Uint8Array(Buffer.from(validHex, 'hex'));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, usage);
}

export async function sealBytes(plain: Uint8Array, aad: string, keyHex: string): Promise<Uint8Array> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const key = await importAesKey(keyHex, ['encrypt']);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(aad), tagLength: 128 },
      key,
      plain,
    ),
  );
  const out = new Uint8Array(iv.length + encrypted.length);
  out.set(iv, 0);
  out.set(encrypted, iv.length);
  return out;
}

export async function unsealBytes(sealed: Uint8Array, aad: string, keyHex: string): Promise<Uint8Array> {
  if (sealed.length <= 28) {
    throw new Error('Corrupt encrypted payload');
  }
  const iv = sealed.subarray(0, 12);
  const ciphertext = sealed.subarray(12);
  const key = await importAesKey(keyHex, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad), tagLength: 128 },
    key,
    ciphertext,
  );
  return new Uint8Array(decrypted);
}

export async function sealText(value: string, aad: string, keyHex: string): Promise<string> {
  const sealed = await sealBytes(encoder.encode(value), aad, keyHex);
  return bytesToBase64(sealed);
}

export async function unsealText(encoded: string, aad: string, keyHex: string): Promise<string> {
  const decrypted = await unsealBytes(base64ToBytes(encoded), aad, keyHex);
  return decoder.decode(decrypted);
}

export async function sealToR2(
  bucket: R2Bucket,
  key: string,
  plain: Uint8Array,
  aad: string,
  keyHex: string,
  metadata?: Record<string, string>,
): Promise<void> {
  const sealed = await sealBytes(plain, aad, keyHex);
  await bucket.put(key, sealed, {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: metadata,
  });
}

export async function unsealFromR2(
  bucket: R2Bucket,
  key: string,
  aad: string,
  keyHex: string,
): Promise<Uint8Array | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const sealed = new Uint8Array(await obj.arrayBuffer());
  return unsealBytes(sealed, aad, keyHex);
}
