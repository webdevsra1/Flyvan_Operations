import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  dayDiff,
  formatMoney,
  formatRatePercent,
  inclusiveDayCount,
  normalizedDriverCode,
  offsetDay,
  ownVanInitials,
  parseCents,
  parsePercentBps,
  routeDisplayNumber,
  validDay,
  weekStart,
} from '../src/lib/constants';
import { rentalEndBadge, vehicleExpiryBadge } from '../src/routes/fleet';
import { sealBytes, sealText, unsealBytes, unsealText } from '../src/lib/crypto';
import { invoiceMath } from '../src/services/invoices';
import { extractRoutesWithVisionAI } from '../src/services/ocr';
import { isEmailConfigured, sendTestEmail } from '../src/services/email';
import {
  extractAllPagesLayoutText,
  needsPdfCompatRewrite,
  personalizeContractPdf,
  rewritePdfClassicXref,
  stampCompanyApprovalOnContractPdf,
  stampSignatureOnContractPdf,
} from '../src/services/pdf';

const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('Core helpers, crypto, invoice math & Vision OCR parser', () => {
  it('validates dates, weeks, currency, and driver/route normalization', () => {
    expect(validDay('2026-12-18')).toBe(true);
    expect(validDay('2026-02-30')).toBe(false);
    expect(weekStart('2026-12-18')).toBe('2026-12-14'); // Friday -> Monday
    expect(offsetDay('2026-12-14', 6)).toBe('2026-12-20');
    expect(dayDiff('2026-12-01', '2026-12-01')).toBe(0);
    expect(dayDiff('2026-12-01', '2026-12-31')).toBe(30);
    expect(inclusiveDayCount('2026-12-01', '2026-12-31')).toBe(31);
    expect(inclusiveDayCount('2026-12-01', '2026-12-01')).toBe(1);
    expect(rentalEndBadge({ ownership: 'Rental', active: 1, rental_end_date: '2026-12-25' }, '2026-12-23')).toEqual({
      text: 'Rental ends in 2 days (2026-12-25) — remember to modify rental',
      tone: 'amber',
      urgent: true,
    });
    expect(vehicleExpiryBadge('Insurance', null, '2026-12-23')).toBeNull();
    expect(vehicleExpiryBadge('Insurance', '2026-12-20', '2026-12-23')).toMatchObject({
      tone: 'red',
      urgent: true,
      daysLeft: -3,
    });
    expect(vehicleExpiryBadge('Safety', '2027-01-10', '2026-12-23')).toMatchObject({
      tone: 'amber',
      urgent: true,
      daysLeft: 18,
    });
    expect(vehicleExpiryBadge('Insurance', '2027-06-01', '2026-12-23')).toMatchObject({
      tone: 'green',
      urgent: false,
    });
    expect(rentalEndBadge({ ownership: 'Rental', active: 1, rental_end_date: '2026-12-22' }, '2026-12-23')?.tone).toBe('red');
    expect(rentalEndBadge({ ownership: 'Rental', active: 1, rental_end_date: '2027-01-15' }, '2026-12-23')?.urgent).toBe(false);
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
    expect(ownVanInitials('Aneesh Krishnakumar')).toBe('AK');
    expect(ownVanInitials('Mary Jane Watson')).toBe('MW');
    expect(ownVanInitials('Élodie Côté')).toBe('EC');
    expect(ownVanInitials('Madonna')).toBe('MA');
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

    // Post-WSIB loaned van rental credit does not alter WSIB and works with $0 Intelcom
    const withLoanedCredit = invoiceMath({
      intelcom_cents: 200000,
      commission_bps: 1500,
      mini_days: 0,
      cargo_days: 0,
      electric_days: 0,
      mini_rate_cents: 6000,
      cargo_rate_cents: 7500,
      electric_rate_cents: 9000,
      other_deductions_cents: 0,
      additions_cents: 0,
      van_rental_credit_cents: 7500,
    });
    // 2000 - 300 = 1700 => WSIB 2% = 34 => payable = 1666 + 75 = 1741
    expect(withLoanedCredit.wsib).toBe(3400);
    expect(withLoanedCredit.vanRentalCredit).toBe(7500);
    expect(withLoanedCredit.payable).toBe(174100);

    const loanedOnly = invoiceMath({
      intelcom_cents: 0,
      commission_bps: 1500,
      mini_days: 0,
      cargo_days: 0,
      electric_days: 0,
      mini_rate_cents: 6000,
      cargo_rate_cents: 7500,
      electric_rate_cents: 9000,
      other_deductions_cents: 0,
      additions_cents: 0,
      van_rental_credit_cents: 6000,
    });
    expect(loanedOnly.wsib).toBe(0);
    expect(loanedOnly.payable).toBe(6000);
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

  it('repairs PDFs with multi-generation incremental updates (/Root gen > 0) and sparse object gaps', async () => {
    // Create a base PDF with classic xref, then append an incremental update bumping /Root to generation 1
    // (mirrors Adobe/C2PA "Content Credentials" PDFs that trigger pdf-lib's shifted-xref bug).
    const base = await PDFDocument.create();
    const page = base.addPage([612, 792]);
    const font = await base.embedFont(StandardFonts.Helvetica);
    page.drawText('Incremental Update Test', { x: 72, y: 720, size: 12, font });
    const baseBytes = await base.save({ useObjectStreams: false });
    const baseStr = Buffer.from(baseBytes).toString('latin1');
    const rootMatch = baseStr.match(/\/Root\s+(\d+)\s+0\s+R/);
    expect(rootMatch).toBeTruthy();
    const rootNum = Number(rootMatch![1]);
    const prevXref = Number(baseStr.match(/startxref\s+(\d+)/)![1]);
    const sizeMatch = baseStr.match(/\/Size\s+(\d+)/);
    const baseSize = Number(sizeMatch![1]);
    const catalogMatch = baseStr.match(new RegExp(`${rootNum} 0 obj\\s*([\\s\\S]*?)endobj`));
    expect(catalogMatch).toBeTruthy();

    // Append generation 1 of /Root + a sparse high object (gap of 5 unused object numbers)
    const sparseNum = baseSize + 5;
    let inc = `\n`;
    const newRootOff = baseStr.length + inc.length;
    inc += `${rootNum} 1 obj\n${catalogMatch![1].trim()}\nendobj\n`;
    const sparseOff = baseStr.length + inc.length;
    inc += `${sparseNum} 0 obj\n<< /Dummy true >>\nendobj\n`;
    const incXrefOff = baseStr.length + inc.length;
    inc +=
      `xref\n` +
      `${rootNum} 1\n${String(newRootOff).padStart(10, '0')} 00001 n \n` +
      `${sparseNum} 1\n${String(sparseOff).padStart(10, '0')} 00000 n \n` +
      `trailer\n<< /Size ${sparseNum + 1} /Root ${rootNum} 1 R /Prev ${prevXref} >>\n` +
      `startxref\n${incXrefOff}\n%%EOF\n`;

    const multiGenPdf = new Uint8Array(Buffer.from(baseStr + inc, 'latin1'));
    const repaired = await rewritePdfClassicXref(multiGenPdf);
    expect(needsPdfCompatRewrite(repaired)).toBe(false);

    const repairedStr = Buffer.from(repaired).toString('latin1');
    expect(repairedStr).not.toContain('/Type /ObjStm');
    expect(repairedStr).not.toContain('/Type /XRef');
    expect(repairedStr.endsWith('%%EOF\n')).toBe(true);
    expect(repairedStr).toContain(`/Root ${rootNum} 1 R`);
    expect(repairedStr).not.toContain('/Prev ');
    const reloaded = await PDFDocument.load(repaired);
    expect(reloaded.getPageCount()).toBe(1);
  });

  it('checks email configuration and handles missing/network-failed Resend requests gracefully', async () => {
    expect(isEmailConfigured({} as Env)).toBe(false);
    expect(isEmailConfigured({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'Flyvan <connect@flyvanexpress.com>' } as Env)).toBe(
      true,
    );

    const missing = await sendTestEmail({ env: {} as Env, to: 'owner@example.com', actorName: 'Owner' });
    expect(missing.sent).toBe(false);
    expect(missing.reason).toContain('RESEND_API_KEY');
  });

  it('personalizes and signs revised sans-serif Vehicle Rental Agreement without leaving underscores', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const helv = await doc.embedFont(StandardFonts.Helvetica);
    const helvBold = await doc.embedFont(StandardFonts.HelveticaBold);
    page.drawText('FLYVAN VEHICLE RENTAL AGREEMENT 2027', { x: 151.1, y: 739.2, size: 13, font: helvBold });
    page.drawText('Driver legal name: ____________________________', { x: 51.8, y: 694.2, size: 9, font: helv });
    page.drawText('Driver ID: ____________________', { x: 279.8, y: 694.2, size: 9, font: helv });
    page.drawText('Effective date: ____________________', { x: 51.8, y: 682.7, size: 9, font: helv });
    page.drawText('Rental van: recorded on each dispatch day', { x: 223.8, y: 682.7, size: 9, font: helv });
    page.drawText('7. Records and signature. services agreement.', { x: 51.8, y: 273.8, size: 9, font: helv });

    const src = new Uint8Array(await doc.save({ useObjectStreams: false }));
    const personalized = await personalizeContractPdf(src, 'Aneesh Krishnakumar', 'DRV-4012');
    const signed = await stampSignatureOnContractPdf(personalized, 'Aneesh Krishnakumar', '2026-12-28T02:25:00.000Z');
    const approved = await stampCompanyApprovalOnContractPdf(signed, 'Owner Admin', '2026-12-28T02:30:00.000Z');
    expect(approved.stamped).toBe(true);
    const pages = await extractAllPagesLayoutText(approved.bytes);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain('Aneesh Krishnakumar');
    expect(pages[0]).toContain('DRV-4012');
    expect(pages[0]).toContain('DRIVER ELECTRONIC SIGNATURE');
    expect(pages[0]).toContain('Printed Name: Aneesh Krishnakumar');
    expect(pages[0]).toContain('FLYVAN AUTHORIZED SIGNATURE');
    expect(pages[0]).toContain('Authorized Signer: Owner Admin');
    expect(pages[0]).toContain('DATE APPROVED');

    const { getDocumentProxy } = await import('unpdf');
    const proxy = await getDocumentProxy(new Uint8Array(approved.bytes));
    const p1 = await proxy.getPage(1);
    const tc = await p1.getTextContent();
    const placedName = (tc.items as Array<{ str?: string; transform?: number[] }>).find((i) => i.str === 'Aneesh Krishnakumar');
    const placedCode = (tc.items as Array<{ str?: string; transform?: number[] }>).find((i) => i.str === 'DRV-4012');
    expect(Math.round((placedName?.transform?.[5] ?? 0) * 10) / 10).toBe(694.2);
    expect(Math.round((placedCode?.transform?.[5] ?? 0) * 10) / 10).toBe(694.2);
    expect(placedName?.transform?.[4] ?? 0).toBeGreaterThan(125);
    expect(placedCode?.transform?.[4] ?? 0).toBeGreaterThan(318);
  });
});
