export const STATIONS = ['Ottawa', 'Pembroke'] as const;
export type Station = (typeof STATIONS)[number];

export const DRIVER_STATUSES = ['Active', 'Inactive', 'Quit', 'Onboarding'] as const;
export type DriverStatus = (typeof DRIVER_STATUSES)[number];

export const PROVINCES = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'] as const;

export const CONTRACT_OUTCOMES = ['No', 'Yes'] as const;
export const INSURANCE_CHOICES = ['Not added', 'Added'] as const;
export const AVAILABILITY_STATUSES = ['Unconfirmed', 'Available', 'Unavailable'] as const;
export const VEHICLE_TYPES = ['Mini', 'Cargo', 'Electric'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const REPAIR_TYPES = [
  'Oil change',
  'Brake work',
  'Tires',
  'Battery',
  'Lights',
  'Suspension',
  'Engine',
  'Transmission',
  'Body work',
  'Inspection',
  'Other',
] as const;

export const VEHICLE_DAILY_RATES_CENTS: Record<VehicleType, number> = {
  Mini: 6000,
  Cargo: 7500,
  Electric: 9000,
};

export const DEFAULT_COMMISSION_BPS: Record<Station, number> = {
  Ottawa: 1500,
  Pembroke: 1200,
};

export const WORK_DECLARATION_TEXT =
  'I declare that I am legally authorized to work in Canada. I take responsibility for maintaining my authorization, complying with its conditions, and notifying Flyvan immediately if my authorization changes or expires. I confirm that the information I provide is accurate.';

export const SIGNATURE_CONSENT_TEXT =
  'I agree to use electronic records and signatures for these documents. I have opened and reviewed each selected document. By typing my full legal name and submitting, I intend to sign each document listed above.';

export const WHATSAPP_FOOTER = 'Thank You\n𝗙𝗹𝘆𝘃𝗮𝗻 𝗘𝘅𝗽𝗿𝗲𝘀𝘀';

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_BYTES = 5 * 1024 * 1024;
export const MAX_BATCH_PDF_COUNT = 20;
export const MAX_BATCH_UPLOAD_BYTES = 30 * 1024 * 1024;
export const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export const TORONTO_TZ = 'America/Toronto';

export function dayNow(): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TORONTO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function torontoHourNow(now = new Date()): number {
  const hourStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: TORONTO_TZ,
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  return Number(hourStr);
}

export function effectiveDateToronto(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TORONTO_TZ,
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date());
}

export function offsetDay(day: string, delta: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

export function weekStart(day: string): string {
  const weekday = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
  return offsetDay(day, -weekday);
}

export function weekdayIndex(day: string): number {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

export function validDay(day: string | null | undefined): day is string {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  if (!Number.isFinite(Date.parse(`${day}T12:00:00Z`))) return false;
  return offsetDay(day, 0) === day;
}

export function dayDiff(fromDay: string, toDay: string): number {
  const fromMs = Date.parse(`${fromDay}T12:00:00Z`);
  const toMs = Date.parse(`${toDay}T12:00:00Z`);
  return Math.round((toMs - fromMs) / 86_400_000);
}

export function inclusiveDayCount(startDay: string, endDay: string): number {
  return dayDiff(startDay, endDay) + 1;
}

export function weekdayLabel(day: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(`${day}T12:00:00Z`));
}

export function shortDayLabel(day: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(new Date(`${day}T12:00:00Z`));
}

export function formatTorontoTimestamp(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TORONTO_TZ,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(d);
}

export function parseCents(value: string | number | null | undefined): number | null {
  const s = String(value ?? '').trim();
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(s)) return null;
  const [whole, dec = ''] = s.split('.');
  return Number(whole) * 100 + Number((dec + '00').slice(0, 2));
}

export function parsePercentBps(value: string | number | null | undefined): number | null {
  const s = String(value ?? '').trim();
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(s)) return null;
  const bps = parseCents(s);
  return bps !== null && bps <= 10000 ? bps : null;
}

export function centsToDollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function formatMoney(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export function formatRatePercent(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.00$/, '')}%`;
}

export function normalizedDriverCode(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/^C(?=.{4,}$)/, '');
}

export function routeDisplayNumber(route: string): string {
  return route.replace(/^(?:OTTA|PEMB)(?=\d+$)/i, '');
}

export function ownVanInitials(name: string | null | undefined): string {
  const ascii = String(name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
  const words = ascii
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z0-9]/g, ''))
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
  }
  if (words.length === 1) {
    const single = words[0];
    return (single.length >= 2 ? single.slice(0, 2) : `${single}V`).toUpperCase();
  }
  return 'OV';
}

