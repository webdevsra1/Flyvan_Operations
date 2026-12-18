import { z } from 'zod';
import { MAX_PDF_BYTES, MAX_PHOTO_BYTES, PROVINCES, dayNow } from './constants';

export type PhotoFormat = 'jpg' | 'png' | 'heic';

export interface ParsedPhoto {
  format: PhotoFormat;
  bytes: Uint8Array;
}

const POSTAL_RE = /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\d[ABCEGHJ-NPRSTV-Z]\d$/;
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);

export const emailSchema = z
  .string()
  .trim()
  .min(3)
  .max(160)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid email address.');

export const canadianPostalSchema = z
  .string()
  .transform((v) => v.replace(/\s+/g, '').toUpperCase())
  .refine((v) => POSTAL_RE.test(v), 'Enter a valid Canadian postal code (e.g. K1A 0B1).');

export const provinceSchema = z.enum(PROVINCES);

export const usernameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9._-]{2,39}$/, 'Username must be 3–40 characters (letters, numbers, ., _, -), starting with a letter.');

export const passwordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters.')
  .max(128, 'Password must be 128 characters or fewer.');

export function validYearForVehicle(yearStr: string): number | null {
  if (!/^\d{4}$/.test(yearStr)) return null;
  const yr = Number(yearStr);
  const maxYear = Number(dayNow().slice(0, 4)) + 2;
  return yr >= 1900 && yr <= maxYear ? yr : null;
}

export async function readValidatedPhoto(value: File | string | null): Promise<ParsedPhoto | null> {
  if (!value || typeof value === 'string' || value.size === 0) return null;
  if (value.size > MAX_PHOTO_BYTES) {
    throw new Error('Photo must be 10 MB or smaller.');
  }
  const bytes = new Uint8Array(await value.arrayBuffer());
  let format: PhotoFormat | null = null;

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    format = 'jpg';
  } else if (
    bytes.length >= 8 &&
    bytes[0] === 137 &&
    bytes[1] === 80 &&
    bytes[2] === 78 &&
    bytes[3] === 71 &&
    bytes[4] === 13 &&
    bytes[5] === 10 &&
    bytes[6] === 26 &&
    bytes[7] === 10
  ) {
    format = 'png';
  } else if (bytes.length >= 12) {
    const ftyp = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (ftyp === 'ftyp' && HEIC_BRANDS.has(brand)) {
      format = 'heic';
    }
  }

  if (!format) {
    throw new Error('Unsupported image format. Upload JPEG, PNG, or HEIC.');
  }
  return { format, bytes };
}

export async function readValidatedPdf(value: File | string | null): Promise<Uint8Array> {
  if (!value || typeof value === 'string' || value.size < 50 || value.size > MAX_PDF_BYTES) {
    throw new Error('PDF must be between 50 bytes and 5 MB.');
  }
  const bytes = new Uint8Array(await value.arrayBuffer());
  const head = new TextDecoder('ascii').decode(bytes.subarray(0, 5));
  const tail = new TextDecoder('ascii').decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  if (head !== '%PDF-' || !tail.includes('%%EOF')) {
    throw new Error('Invalid PDF file.');
  }
  return bytes;
}

export function formatCanadianAddress(
  street: string,
  unit: string,
  city: string,
  province: string,
  postalNoSpace: string,
): string {
  const line1 = unit ? `${unit}-${street}` : street;
  return `${line1}\n${city} ${province}  ${postalNoSpace.slice(0, 3)} ${postalNoSpace.slice(3)}`;
}

export function csvEscapeCell(value: string | number | null | undefined): string {
  const s = String(value ?? '');
  const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${guarded.replaceAll('"', '""')}"`;
}
