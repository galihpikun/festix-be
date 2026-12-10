import { InternalServerErrorException } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'crypto';

const NIK_REGEX = /^\d{16}$/;
const HMAC_DOMAIN = 'festix-order-nik-hmac-v1';
const AES_DOMAIN = 'festix-order-nik-aes-256-gcm-v1';

export function normalizeNik(nik: string): string {
  return nik.trim();
}

export function isValidNik(nik: string): boolean {
  return NIK_REGEX.test(nik);
}

function derivePurposeKey(
  envValue: string | undefined,
  domain: string,
): Buffer {
  const secret = envValue || process.env.JWT_SECRET;
  if (!secret || secret.trim().length === 0) {
    throw new InternalServerErrorException(
      'NIK cryptographic secret is not configured',
    );
  }
  return createHmac('sha256', secret).update(domain).digest();
}

export function computeNikHmac(nik: string): string {
  const key = derivePurposeKey(process.env.NIK_HMAC_SECRET, HMAC_DOMAIN);
  return createHmac('sha256', key).update(nik).digest('hex');
}

export function encryptNik(nik: string): string {
  const key = derivePurposeKey(process.env.NIK_ENCRYPTION_KEY, AES_DOMAIN);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(nik, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptNik(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new InternalServerErrorException('Unsupported encrypted NIK format');
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const key = derivePurposeKey(process.env.NIK_ENCRYPTION_KEY, AES_DOMAIN);
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(ivHex, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}
