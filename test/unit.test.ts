import { describe, expect, it } from 'vitest';
import {
  formatMoney,
  formatRatePercent,
  normalizedDriverCode,
  offsetDay,
  parseCents,
  parsePercentBps,
  routeDisplayNumber,
  validDay,
  weekStart,
} from '../src/lib/constants';
import { sealBytes, sealText, unsealBytes, unsealText } from '../src/lib/crypto';
import { invoiceMath } from '../src/services/invoices';
import { extractRoutesWithVisionAI } from '../src/services/ocr';

const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('Core helpers, crypto, invoice math & Vision OCR parser', () => {
  it('validates dates, weeks, currency, and driver/route normalization', () => {
    expect(validDay('2026-12-18')).toBe(true);
    expect(validDay('2026-02-30')).toBe(false);
    expect(weekStart('2026-12-18')).toBe('2026-12-14'); // Friday -> Monday
    expect(offsetDay('2026-12-14', 6)).toBe('2026-12-20');
    expect(parseCents('123.45')).toBe(12345);
    expect(parseCents('-10.00')).toBeNull();
    expect(parsePercentBps('15')).toBe(1500);
    expect(parsePercentBps('101')).toBeNull();
    expect(formatMoney(159250)).toBe('$1592.50');
    expect(formatRatePercent(1500)).toBe('15%');
    expect(normalizedDriverCode('cT1001')).toBe('T1001');
    expect(normalizedDriverCode('C999')).toBe('C999'); // <= 4 chars keeps C
    expect(routeDisplayNumber('OTTA1220')).toBe('1220');
    expect(routeDisplayNumber('PEMB2201')).toBe('2201');
  });

  it('encrypts and decrypts payloads with AES-256-GCM + AAD enforcement', async () => {
    const sealed = await sealText('123456789', 'driver-42', KEY);
    expect(sealed).not.toContain('123456789');
    expect(await unsealText(sealed, 'driver-42', KEY)).toBe('123456789');
    await expect(unsealText(sealed, 'driver-99', KEY)).rejects.toThrow();

    const raw = new Uint8Array([1, 2, 3, 4, 5]);
    const sealedBin = await sealBytes(raw, 'r2-obj', KEY);
    expect(await unsealBytes(sealedBin, 'r2-obj', KEY)).toEqual(raw);
    await expect(unsealBytes(sealedBin, 'wrong-aad', KEY)).rejects.toThrow();
  });

  it('calculates WSIB, commissions, and zero-floor WSIB on negative pre-WSIB balances', () => {
    const standard = invoiceMath({
      intelcom_cents: 200000,
      commission_bps: 1500,
      mini_days: 1,
      cargo_days: 0,
      electric_days: 0,
      mini_rate_cents: 6000,
      cargo_rate_cents: 7500,
      electric_rate_cents: 9000,
      other_deductions_cents: 5000,
      additions_cents: 10000,
    });
    // 2000 - 300 (comm) - 60 (mini) - 50 (ded) + 100 (add) = 1690 => WSIB 2% = 33.80 => payable 1656.20
    expect(standard.flyvan).toBe(30000);
    expect(standard.vans).toBe(6000);
    expect(standard.beforeWsib).toBe(169000);
    expect(standard.wsib).toBe(3380);
    expect(standard.payable).toBe(165620);

    const negative = invoiceMath({
      intelcom_cents: 5000,
      commission_bps: 1500,
      mini_days: 2,
      cargo_days: 0,
      electric_days: 0,
      mini_rate_cents: 6000,
      cargo_rate_cents: 7500,
      electric_rate_cents: 9000,
      other_deductions_cents: 0,
      additions_cents: 0,
    });
    expect(negative.beforeWsib).toBeLessThan(0);
    expect(negative.wsib).toBe(0);
    expect(negative.payable).toBe(negative.beforeWsib);
  });

  it('parses structured Vision AI route extraction responses safely', async () => {
    const fakeAi = {
      async run() {
        return {
          response: JSON.stringify({
            routes: [
              {
                route: 'OTTA1220',
                wave: 'Wave 1',
                city: 'Ottawa',
                area: 'East',
                parcels: '145',
                stops: '112',
                duration: '6:30 hrs',
                average: '22/hr',
                pickups: '4',
              },
            ],
          }),
        };
      },
    } as unknown as Ai;

    const rows = await extractRoutesWithVisionAI(fakeAi, {
      format: 'png',
      bytes: new Uint8Array([137, 80, 78, 71]),
    });

    expect(rows).toEqual([
      {
        route: 'OTTA1220',
        wave: 'Wave 1',
        city: 'Ottawa',
        area: 'East',
        parcels: '145',
        stops: '112',
        duration: '6:30 hrs',
        average: '22/hr',
        pickups: '4',
      },
    ]);
  });
});
