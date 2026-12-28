import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { getDocumentProxy } from 'unpdf';
import {
  effectiveDateToronto,
  formatMoney,
  formatRatePercent,
  formatTorontoTimestamp,
  offsetDay,
  parseCents,
  validDay,
  weekStart,
  type Station,
} from '../lib/constants';
import { FLYVAN_MARK_PNG_BASE64 } from '../lib/logo-mark';
import { invoicePresentation, type InvoiceRow } from './invoices';

function winAnsiSafe(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/[^\x20-\x7e\u00a0-\u00ff]/g, '?');
}

interface TextToken {
  x: number;
  y: number;
  width: number;
  str: string;
}

function groupPageTextLines(items: Array<{ str?: string; transform?: number[]; width?: number }>): string {
  const tokens: TextToken[] = [];
  for (const rawItem of items) {
    if (!('str' in rawItem) || !rawItem.str) continue;
    const str = rawItem.str;
    if (!str.trim()) continue;
    const transform = rawItem.transform ?? [];
    tokens.push({
      x: transform[4] ?? 0,
      y: transform[5] ?? 0,
      width: typeof rawItem.width === 'number' ? rawItem.width : 0,
      str,
    });
  }

  tokens.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: TextToken[][] = [];
  for (const token of tokens) {
    const lastLine = lines[lines.length - 1];
    if (lastLine && Math.abs(lastLine[0].y - token.y) <= 3.5) {
      lastLine.push(token);
    } else {
      lines.push([token]);
    }
  }

  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);
      let out = '';
      let prevEnd = line[0].x;
      for (let i = 0; i < line.length; i++) {
        const t = line[i];
        if (i > 0) {
          const gap = t.x - prevEnd;
          out += gap > 14 ? '   ' : gap > 2 ? ' ' : '';
        }
        out += t.str;
        prevEnd = t.x + t.width;
      }
      return out.trimEnd();
    })
    .join('\n');
}

export async function extractFirstPageLayoutText(bytes: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
  try {
    if (pdf.numPages < 1) return '';
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    return groupPageTextLines(content.items as Array<{ str?: string; transform?: number[]; width?: number }>);
  } finally {
    await pdf.cleanup();
    await pdf.loadingTask.destroy();
  }
}

export async function extractAllPagesLayoutText(bytes: Uint8Array): Promise<string[]> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
  try {
    const pages: string[] = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      pages.push(groupPageTextLines(content.items as Array<{ str?: string; transform?: number[]; width?: number }>));
    }
    return pages;
  } finally {
    await pdf.cleanup();
    await pdf.loadingTask.destroy();
  }
}

export interface ParsedIntelcomInvoice {
  code: string;
  reference: string;
  week: string;
  station: Station;
  amount: number;
  note: string;
  parcelCount: number | null;
}

const STATION_CODE_MAP: Record<string, Station> = {
  OTTA: 'Ottawa',
  PEMB: 'Pembroke',
};

export async function parseIntelcomInvoicePdf(bytes: Uint8Array): Promise<ParsedIntelcomInvoice> {
  const content = await extractFirstPageLayoutText(bytes);
  const code = content.match(/^Driver:\s*(\S+)/m)?.[1] ?? '';
  const reference = content.match(/^Week reference:\s*([^\r\n]+)/m)?.[1]?.trim() ?? '';
  const week = content.match(/^From:\s*(\d{4}-\d{2}-\d{2})/m)?.[1] ?? '';
  const stationCode = content.match(/^Station:\s*(\S+)/m)?.[1] ?? '';
  const station = STATION_CODE_MAP[stationCode];
  const totalRaw = content.match(/^Total invoice\s+\$([\d,]+\.\d{2})/m)?.[1]?.replaceAll(',', '');
  const parcelMatch = content.match(/^Total\s+\d+\s+([\d,]+)\s+\$[\d,]+\.\d{2}/m)?.[1]?.replaceAll(',', '');
  const parcelCount = parcelMatch ? Number(parcelMatch) : NaN;
  const amount = parseCents(totalRaw);

  if (
    !validDay(week) ||
    weekStart(week) !== week ||
    !station ||
    amount === null ||
    !code ||
    code.length > 40 ||
    reference.length > 100
  ) {
    throw new Error('Could not identify the week, station, driver ID, or final invoice total.');
  }

  const summary = content.split('Transaction summary')[1]?.split('Manual Fees Detail')[0] ?? '';
  const endOfWeek = offsetDay(week, 6);
  const outside = [...summary.matchAll(/^\s*(\d{4}-\d{2}-\d{2})\s+\d+\s+\d+\s+\$/gm)]
    .map((m) => m[1])
    .filter((day) => day < week || day > endOfWeek);

  const note = outside.length
    ? `Check transactions dated outside stated week: ${[...new Set(outside)].join(', ')}`
    : '';

  return {
    code,
    reference,
    week,
    station,
    amount,
    note,
    parcelCount: Number.isInteger(parcelCount) && parcelCount >= 0 ? parcelCount : null,
  };
}

function dedupeIndirectObjectGenerations(pdfDoc: PDFDocument): void {
  const byNum = new Map<number, Array<{ objectNumber: number; generationNumber: number }>>();
  for (const [ref] of pdfDoc.context.enumerateIndirectObjects()) {
    const list = byNum.get(ref.objectNumber) ?? [];
    list.push(ref);
    byNum.set(ref.objectNumber, list);
  }
  for (const [, refs] of byNum) {
    if (refs.length <= 1) continue;
    refs.sort((a, b) => b.generationNumber - a.generationNumber);
    for (let i = 1; i < refs.length; i++) {
      pdfDoc.context.delete(refs[i] as Parameters<typeof pdfDoc.context.delete>[0]);
    }
  }
}

/**
 * Rebuild a strict ISO 32000-1 classic xref table from actual top-level `objNum genNum obj`
 * byte offsets. Works around pdf-lib bugs where:
 *  - incremental updates with multiple generations (e.g. Adobe/C2PA `48 0 obj` + `48 1 obj`)
 *    emit duplicate entries in a flat xref table and shift every subsequent object index by +1
 *  - sparse object numbers (e.g. deleted objects 66..75) shift xref indices without free entries
 *  - trailer `/Size` disagrees with the xref entry count
 */
function rebuildClassicXref(bytes: Uint8Array): Uint8Array {
  const latin = Buffer.from(bytes).toString('latin1');
  const startxrefMatch = latin.match(/startxref\s+(\d+)/g);
  if (!startxrefMatch) return bytes;
  const lastStartXref = Number(startxrefMatch[startxrefMatch.length - 1].match(/(\d+)/)?.[1]);
  if (!Number.isFinite(lastStartXref) || lastStartXref <= 0 || lastStartXref >= latin.length) {
    return bytes;
  }

  const tail = latin.slice(lastStartXref);
  const trailerIdx = tail.indexOf('trailer');
  if (trailerIdx === -1) return bytes;
  const trailerSection = tail.slice(trailerIdx);
  const dictStart = trailerSection.indexOf('<<');
  const dictEnd = trailerSection.lastIndexOf('>>');
  if (dictStart === -1 || dictEnd <= dictStart) return bytes;

  const body = latin.slice(0, lastStartXref);
  // Scan top-level objects while skipping binary stream bodies so bytes inside streams cannot match.
  const entries = new Map<number, { offset: number; gen: number }>();
  let pos = 0;
  while (pos < body.length) {
    const objRe = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g;
    objRe.lastIndex = pos;
    const m = objRe.exec(body);
    if (!m) break;
    const leadLen = m[0].length - m[0].trimStart().length;
    const objOffset = m.index + leadLen;
    const objNum = Number(m[1]);
    const genNum = Number(m[2]);

    const prev = entries.get(objNum);
    if (!prev || genNum >= prev.gen) {
      entries.set(objNum, { offset: objOffset, gen: genNum });
    }

    const endObjIdx = body.indexOf('endobj', objOffset);
    const streamRe = />>\s*stream(?:\r\n|\n|\r)/g;
    streamRe.lastIndex = objOffset;
    const streamMatch = streamRe.exec(body);
    if (streamMatch && (endObjIdx === -1 || streamMatch.index < endObjIdx)) {
      const streamIdx = body.indexOf('stream', streamMatch.index);
      const headerSlice = body.slice(objOffset, streamIdx);
      const lenMatch = headerSlice.match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R)/);
      const afterStreamKw = streamMatch.index + streamMatch[0].length;
      if (lenMatch) {
        const declaredLen = Number(lenMatch[1]);
        const endStreamSearchFrom = afterStreamKw + declaredLen;
        const endStreamIdx = body.indexOf('endstream', endStreamSearchFrom);
        const endAfter = endStreamIdx !== -1 ? body.indexOf('endobj', endStreamIdx) : -1;
        pos = endAfter !== -1 ? endAfter + 6 : endStreamIdx !== -1 ? endStreamIdx + 9 : endObjIdx !== -1 ? endObjIdx + 6 : body.length;
        continue;
      }
      const endStreamIdx = body.indexOf('endstream', afterStreamKw);
      if (endStreamIdx !== -1) {
        const endAfter = body.indexOf('endobj', endStreamIdx);
        pos = endAfter !== -1 ? endAfter + 6 : endStreamIdx + 9;
        continue;
      }
    }
    pos = endObjIdx !== -1 ? endObjIdx + 6 : objOffset + m[0].length;
  }

  if (entries.size === 0) return bytes;

  let maxObj = 0;
  for (const objNum of entries.keys()) {
    if (objNum > maxObj) maxObj = objNum;
  }
  const size = maxObj + 1;

  const lines: string[] = [`xref`, `0 ${size}`, `0000000000 65535 f `];
  for (let i = 1; i < size; i++) {
    const entry = entries.get(i);
    if (entry) {
      lines.push(`${String(entry.offset).padStart(10, '0')} ${String(entry.gen).padStart(5, '0')} n `);
    } else {
      lines.push(`0000000000 65535 f `);
    }
  }

  let trailerDict = trailerSection.slice(dictStart, dictEnd + 2);
  trailerDict = trailerDict.replace(/\/Size\s+\d+/, `/Size ${size}`);
  // Remove stale /Prev pointer because this is a flattened full xref table
  trailerDict = trailerDict.replace(/\s*\/Prev\s+\d+/, '');

  const xrefStart = body.length;
  const trailerBlock = `${lines.join('\n')}\n\ntrailer\n${trailerDict}\n\nstartxref\n${xrefStart}\n%%EOF\n`;
  const rebuilt = Buffer.concat([Buffer.from(bytes.subarray(0, xrefStart)), Buffer.from(trailerBlock, 'latin1')]);
  return new Uint8Array(rebuilt);
}

export function needsPdfCompatRewrite(bytes: Uint8Array): boolean {
  const s = Buffer.from(bytes).toString('latin1');
  if (s.includes('/Type /ObjStm') || s.includes('/Type /XRef') || !s.endsWith('%%EOF\n')) {
    return true;
  }
  const sxMatches = s.match(/startxref\s+(\d+)/g);
  if (!sxMatches) return true;
  const sx = Number(sxMatches[sxMatches.length - 1].match(/(\d+)/)?.[1]);
  if (!Number.isFinite(sx) || sx <= 0 || sx >= s.length) return true;

  const tail = s.slice(sx);
  const head = tail.match(/^xref\s+(\d+)\s+(\d+)/);
  if (!head) return true;
  const startObj = Number(head[1]);
  const count = Number(head[2]);
  const sizeMatch = tail.match(/\/Size\s+(\d+)/);
  if (!sizeMatch || Number(sizeMatch[1]) !== startObj + count) {
    return true;
  }

  // Verify every `n` entry points to the exact `<objNum> <gen> obj` header
  const rows = [...tail.matchAll(/^(\d{10}) (\d{5}) ([nf])\s*$/gm)];
  if (rows.length < count) return true;
  for (let i = 0; i < count; i++) {
    const [, offStr, genStr, flag] = rows[i];
    if (flag !== 'n') continue;
    const objNum = startObj + i;
    const gen = Number(genStr);
    const off = Number(offStr);
    const hdr = s.slice(off, off + 28).match(/^(\d+)\s+(\d+)\s+obj\b/);
    if (!hdr || Number(hdr[1]) !== objNum || Number(hdr[2]) !== gen) {
      return true;
    }
  }
  return false;
}

async function saveCompatPdf(pdfDoc: PDFDocument): Promise<Uint8Array> {
  dedupeIndirectObjectGenerations(pdfDoc);
  const bytes = await pdfDoc.save({ useObjectStreams: false });
  const rebuilt = needsPdfCompatRewrite(bytes) ? rebuildClassicXref(bytes) : bytes;
  if (rebuilt.length > 0 && rebuilt[rebuilt.length - 1] === 0x0a) return rebuilt;
  const out = new Uint8Array(rebuilt.length + 1);
  out.set(rebuilt, 0);
  out[rebuilt.length] = 0x0a;
  return out;
}

export async function rewritePdfClassicXref(bytes: Uint8Array): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: false });
  return saveCompatPdf(pdfDoc);
}

function drawElectronicSignatureBox(params: {
  page: ReturnType<PDFDocument['getPages']>[number];
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  leftTitle: string;
  rightTitle: string;
  signerText: string;
  subLeftText: string;
  dateText: string;
  subRightText: string;
  italicFont: Awaited<ReturnType<PDFDocument['embedFont']>>;
  regularFont: Awaited<ReturnType<PDFDocument['embedFont']>>;
  boldFont: Awaited<ReturnType<PDFDocument['embedFont']>>;
}) {
  const { page, boxX, boxY, boxW, boxH, leftTitle, rightTitle, signerText, subLeftText, dateText, subRightText, italicFont, regularFont, boldFont } = params;

  page.drawRectangle({
    x: boxX,
    y: boxY,
    width: boxW,
    height: boxH,
    color: rgb(0.97, 0.96, 1),
    borderColor: rgb(0.32, 0.04, 0.72),
    borderWidth: 0.9,
  });

  page.drawText(leftTitle, {
    x: boxX + 14,
    y: boxY + boxH - 17,
    size: 8.5,
    font: boldFont,
    color: rgb(0.32, 0.04, 0.72),
  });

  let sigSize = 15;
  while (italicFont.widthOfTextAtSize(signerText, sigSize) > 260 && sigSize > 8) {
    sigSize -= 0.5;
  }
  page.drawText(signerText, {
    x: boxX + 14,
    y: boxY + 34,
    size: sigSize,
    font: italicFont,
    color: rgb(0.08, 0.08, 0.25),
  });
  page.drawLine({
    start: { x: boxX + 14, y: boxY + 29 },
    end: { x: boxX + 290, y: boxY + 29 },
    thickness: 0.6,
    color: rgb(0.45, 0.45, 0.55),
  });
  page.drawText(winAnsiSafe(subLeftText), {
    x: boxX + 14,
    y: boxY + 14,
    size: 8,
    font: regularFont,
    color: rgb(0.28, 0.28, 0.36),
  });

  page.drawText(rightTitle, {
    x: boxX + 320,
    y: boxY + boxH - 17,
    size: 7.5,
    font: boldFont,
    color: rgb(0.4, 0.4, 0.5),
  });
  page.drawText(winAnsiSafe(dateText), {
    x: boxX + 320,
    y: boxY + 34,
    size: 11,
    font: regularFont,
    color: rgb(0.08, 0.08, 0.14),
  });
  page.drawLine({
    start: { x: boxX + 320, y: boxY + 29 },
    end: { x: boxX + boxW - 14, y: boxY + 29 },
    thickness: 0.6,
    color: rgb(0.45, 0.45, 0.55),
  });
  page.drawText(winAnsiSafe(subRightText), {
    x: boxX + 320,
    y: boxY + 14,
    size: 7.5,
    font: regularFont,
    color: rgb(0.35, 0.35, 0.42),
  });
}

export async function stampSignatureOnContractPdf(
  sourceBytes: Uint8Array,
  signerName: string,
  signedAtIso: string,
): Promise<Uint8Array> {
  const pageText = await extractFirstPageLayoutText(sourceBytes);
  const pdfDoc = await PDFDocument.load(sourceBytes, { ignoreEncryption: false });
  const pages = pdfDoc.getPages();
  if (!pages.length) {
    throw new Error('Cannot sign an empty PDF.');
  }

  const italicFont = await pdfDoc.embedFont(StandardFonts.TimesRomanItalic);
  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const safeName = winAnsiSafe(signerName.trim().replace(/\s+/g, ' '));
  const dateOnly = winAnsiSafe(effectiveDateToronto());
  const timestamp = winAnsiSafe(formatTorontoTimestamp(signedAtIso));

  const isDriverAgreement =
    pageText.includes('2027 Driver Services Agreement') && pageText.includes('Driver legal name:');
  const isRentalAgreement =
    pageText.includes('FLYVAN VEHICLE RENTAL AGREEMENT 2027') && pageText.includes('Driver legal name:');

  if (isDriverAgreement) {
    const page = pages[0];
    if (pageText.includes('Driver: _')) {
      // Legacy template with underline for Driver
      let sigSize = 12.5;
      while (italicFont.widthOfTextAtSize(safeName, sigSize) > 192 && sigSize > 7) {
        sigSize -= 0.5;
      }
      page.drawText(safeName, {
        x: 92,
        y: 139.0,
        size: sigSize,
        font: italicFont,
        color: rgb(0.08, 0.08, 0.25),
      });
      let dateSize = 9.5;
      while (regularFont.widthOfTextAtSize(dateOnly, dateSize) > 90 && dateSize > 6.5) {
        dateSize -= 0.25;
      }
      page.drawText(dateOnly, {
        x: 326,
        y: 139.0,
        size: dateSize,
        font: regularFont,
        color: rgb(0.08, 0.08, 0.14),
      });
      page.drawText(winAnsiSafe(`Electronically signed by ${safeName} on ${timestamp} (America/Toronto)`), {
        x: 54.1,
        y: 120,
        size: 7.5,
        font: regularFont,
        color: rgb(0.35, 0.35, 0.42),
      });
    } else if (pageText.includes('Flyvan authorized signer:')) {
      // Intermediate revised template keeping Flyvan underline
      drawElectronicSignatureBox({
        page,
        boxX: 54,
        boxY: 52,
        boxW: 504,
        boxH: 74,
        leftTitle: 'DRIVER ELECTRONIC SIGNATURE',
        rightTitle: 'DATE SIGNED',
        signerText: safeName,
        subLeftText: `Printed Name: ${safeName}`,
        dateText: dateOnly,
        subRightText: `${timestamp} (America/Toronto)`,
        italicFont,
        regularFont,
        boldFont,
      });
    } else {
      // Signature-free Driver Services Agreement: Box 1 (Driver) on top, Box 2 (Flyvan Approval) below on Approve
      drawElectronicSignatureBox({
        page,
        boxX: 54,
        boxY: 186,
        boxW: 504,
        boxH: 78,
        leftTitle: 'DRIVER ELECTRONIC SIGNATURE',
        rightTitle: 'DATE SIGNED',
        signerText: safeName,
        subLeftText: `Printed Name: ${safeName}`,
        dateText: dateOnly,
        subRightText: `${timestamp} (America/Toronto)`,
        italicFont,
        regularFont,
        boldFont,
      });
    }
  } else if (isRentalAgreement) {
    const hasLegacyRentalSigText = pageText.includes('Flyvan accepts each rental');
    drawElectronicSignatureBox({
      page: pages[0],
      boxX: 52,
      boxY: hasLegacyRentalSigText ? 136 : 186,
      boxW: 508,
      boxH: 78,
      leftTitle: 'DRIVER ELECTRONIC SIGNATURE',
      rightTitle: 'DATE SIGNED',
      signerText: safeName,
      subLeftText: `Printed Name: ${safeName}`,
      dateText: dateOnly,
      subRightText: `${timestamp} (America/Toronto)`,
      italicFont,
      regularFont,
      boldFont,
    });
  } else {
    // Generic custom PDF: append a clean, non-overlapping Electronic Signature Page
    const sigPage = pdfDoc.addPage([612, 792]);
    sigPage.drawText('Flyvan Express - Electronic Signature Execution', {
      x: 54,
      y: 720,
      size: 16,
      font: boldFont,
      color: rgb(0.32, 0.04, 0.72),
    });
    sigPage.drawText('This page records the electronic signatures for the preceding agreement.', {
      x: 54,
      y: 696,
      size: 10,
      font: regularFont,
      color: rgb(0.3, 0.3, 0.38),
    });
    drawElectronicSignatureBox({
      page: sigPage,
      boxX: 54,
      boxY: 590,
      boxW: 504,
      boxH: 82,
      leftTitle: 'DRIVER ELECTRONIC SIGNATURE',
      rightTitle: 'DATE SIGNED',
      signerText: safeName,
      subLeftText: `Signed electronically by ${safeName}`,
      dateText: dateOnly,
      subRightText: `${timestamp} (America/Toronto)`,
      italicFont,
      regularFont,
      boldFont,
    });
  }

  return saveCompatPdf(pdfDoc);
}

export async function stampCompanyApprovalOnContractPdf(
  sourceBytes: Uint8Array,
  adminName: string,
  approvedAtIso: string,
): Promise<{ bytes: Uint8Array; stamped: boolean }> {
  const allPages = await extractAllPagesLayoutText(sourceBytes);
  const firstPageText = allPages[0] ?? '';
  const isRentalAgreement =
    firstPageText.includes('FLYVAN VEHICLE RENTAL AGREEMENT 2027') && firstPageText.includes('Driver legal name:');
  if (isRentalAgreement && firstPageText.includes('Flyvan accepts each rental')) {
    return { bytes: sourceBytes, stamped: false };
  }

  const pdfDoc = await PDFDocument.load(sourceBytes, { ignoreEncryption: false });
  const pages = pdfDoc.getPages();
  if (!pages.length) {
    return { bytes: sourceBytes, stamped: false };
  }

  const italicFont = await pdfDoc.embedFont(StandardFonts.TimesRomanItalic);
  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const safeAdmin = winAnsiSafe(adminName.trim().replace(/\s+/g, ' ') || 'Flyvan Express');
  const dateOnly = winAnsiSafe(effectiveDateToronto());
  const timestamp = winAnsiSafe(formatTorontoTimestamp(approvedAtIso));

  if (isRentalAgreement) {
    drawElectronicSignatureBox({
      page: pages[0],
      boxX: 52,
      boxY: 94,
      boxW: 508,
      boxH: 78,
      leftTitle: 'FLYVAN AUTHORIZED SIGNATURE',
      rightTitle: 'DATE APPROVED',
      signerText: safeAdmin,
      subLeftText: `Authorized Signer: ${safeAdmin} · Flyvan Express`,
      dateText: dateOnly,
      subRightText: `${timestamp} (America/Toronto)`,
      italicFont,
      regularFont,
      boldFont,
    });
    return { bytes: await saveCompatPdf(pdfDoc), stamped: true };
  }

  const isDriverAgreement =
    firstPageText.includes('2027 Driver Services Agreement') && firstPageText.includes('Driver legal name:');

  if (isDriverAgreement) {
    const page = pages[0];
    if (firstPageText.includes('Flyvan authorized signer:')) {
      // Legacy / intermediate template with "Flyvan authorized signer: ____ Date: ____" underline
      let sigSize = 11.5;
      while (italicFont.widthOfTextAtSize(safeAdmin, sigSize) > 125 && sigSize > 7) {
        sigSize -= 0.5;
      }
      page.drawText(safeAdmin, {
        x: 168,
        y: 162.5,
        size: sigSize,
        font: italicFont,
        color: rgb(0.08, 0.08, 0.25),
      });
      let dateSize = 9.5;
      while (regularFont.widthOfTextAtSize(dateOnly, dateSize) > 82 && dateSize > 6.5) {
        dateSize -= 0.25;
      }
      page.drawText(dateOnly, {
        x: 330,
        y: 162.5,
        size: dateSize,
        font: regularFont,
        color: rgb(0.08, 0.08, 0.14),
      });
    } else {
      // Signature-free Driver Services Agreement: Box 2 directly below Box 1
      drawElectronicSignatureBox({
        page,
        boxX: 54,
        boxY: 94,
        boxW: 504,
        boxH: 78,
        leftTitle: 'FLYVAN AUTHORIZED SIGNATURE',
        rightTitle: 'DATE APPROVED',
        signerText: safeAdmin,
        subLeftText: `Authorized Signer: ${safeAdmin} · Flyvan Express`,
        dateText: dateOnly,
        subRightText: `${timestamp} (America/Toronto)`,
        italicFont,
        regularFont,
        boldFont,
      });
    }
    return { bytes: await saveCompatPdf(pdfDoc), stamped: true };
  }

  const lastPageText = allPages[allPages.length - 1] ?? '';
  if (lastPageText.includes('Flyvan Express - Electronic Signature Execution')) {
    drawElectronicSignatureBox({
      page: pages[pages.length - 1],
      boxX: 54,
      boxY: 486,
      boxW: 504,
      boxH: 82,
      leftTitle: 'FLYVAN AUTHORIZED SIGNATURE',
      rightTitle: 'DATE APPROVED',
      signerText: safeAdmin,
      subLeftText: `Authorized Signer: ${safeAdmin} · Flyvan Express`,
      dateText: dateOnly,
      subRightText: `${timestamp} (America/Toronto)`,
      italicFont,
      regularFont,
      boldFont,
    });
    return { bytes: await saveCompatPdf(pdfDoc), stamped: true };
  }

  return { bytes: sourceBytes, stamped: false };
}

export async function personalizeContractPdf(
  sourceBytes: Uint8Array,
  name: string,
  code: string,
): Promise<Uint8Array> {
  const effectiveDate = effectiveDateToronto();
  const pdfProxy = await getDocumentProxy(new Uint8Array(sourceBytes), { verbosity: 0 });
  let pageText = '';
  let pageItems: Array<{ str: string; x: number; y: number; width: number; height: number; sansSerif: boolean }> = [];
  try {
    if (pdfProxy.numPages < 1) {
      throw new Error('An unencrypted PDF with at least one page is required.');
    }
    const page1 = await pdfProxy.getPage(1);
    const content = await page1.getTextContent();
    const rawItems = content.items as Array<{ str?: string; transform?: number[]; width?: number; height?: number; fontName?: string }>;
    const styles = (content.styles ?? {}) as Record<string, { fontFamily?: string }>;
    pageText = groupPageTextLines(rawItems);
    pageItems = rawItems
      .filter((it) => typeof it.str === 'string' && Array.isArray(it.transform))
      .map((it) => ({
        str: it.str!,
        x: it.transform![4] ?? 0,
        y: it.transform![5] ?? 0,
        width: it.width ?? 0,
        height: it.height ?? 0,
        sansSerif: styles[it.fontName ?? '']?.fontFamily === 'sans-serif',
      }));
  } finally {
    await pdfProxy.cleanup();
    await pdfProxy.loadingTask.destroy();
  }

  const pdfDoc = await PDFDocument.load(sourceBytes, { ignoreEncryption: false });
  const pages = pdfDoc.getPages();
  if (!pages.length) {
    throw new Error('An unencrypted PDF with at least one page is required.');
  }

  const firstPage = pages[0];
  const { width, height } = firstPage.getSize();
  const timesFont = await pdfDoc.embedFont(StandardFonts.TimesRoman);
  const helveticaFont = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const isDriverAgreement =
    pageText.includes('2027 Driver Services Agreement') && pageText.includes('Driver legal name:');
  const isRentalAgreement =
    pageText.includes('FLYVAN VEHICLE RENTAL AGREEMENT 2027') && pageText.includes('Driver legal name:');

  if (isDriverAgreement || isRentalAgreement) {
    if (Math.abs(width - 612) > 3 || Math.abs(height - 792) > 3) {
      throw new Error('Unexpected Flyvan agreement page size.');
    }

    const baseFontSize = isDriverAgreement ? 10 : 10.5;
    const findDynamicField = (
      label: string,
      value: string,
      fallback: [string, number, number, number, number, number, boolean],
    ): [string, number, number, number, number, number, boolean] => {
      const item = pageItems.find((it) => it.str.trimStart().startsWith(label));
      if (!item) return fallback;
      const fieldSize = item.height >= 8 && item.height <= 13 ? item.height : baseFontSize;
      const measureFont = item.sansSerif ? helveticaFont : timesFont;
      const labelEndX = item.x + measureFont.widthOfTextAtSize(label, fieldSize) + 2;
      const boxW = Math.max(85, item.x + item.width - labelEndX + 6);
      return [value, labelEndX, labelEndX + 3, boxW, item.y, fieldSize, item.sansSerif];
    };

    // [value, clearX, textX, clearWidth, baselineY, fontSize, sansSerif]
    const fields: Array<[string, number, number, number, number, number, boolean]> = isDriverAgreement
      ? [
          findDynamicField('Driver legal name:', winAnsiSafe(name), [winAnsiSafe(name), 144, 147, 170, 683.75, baseFontSize, false]),
          findDynamicField('Driver ID:', winAnsiSafe(code), [winAnsiSafe(code), 370, 373, 92, 683.75, baseFontSize, false]),
          findDynamicField('Effective date:', winAnsiSafe(effectiveDate), [winAnsiSafe(effectiveDate), 123, 126, 154, 666.45, baseFontSize, false]),
        ]
      : [
          findDynamicField('Driver legal name:', winAnsiSafe(name), [winAnsiSafe(name), 137, 140, 140, 691.35, baseFontSize, false]),
          findDynamicField('Driver ID:', winAnsiSafe(code), [winAnsiSafe(code), 357, 360, 98, 691.35, baseFontSize, false]),
          findDynamicField('Effective date:', winAnsiSafe(effectiveDate), [winAnsiSafe(effectiveDate), 120, 123, 156, 676.3, baseFontSize, false]),
        ];

    for (const [value, clearX, x, boxWidth, y, fieldSize, sansSerif] of fields) {
      const drawFont = sansSerif ? helveticaFont : timesFont;
      let size = fieldSize;
      while (drawFont.widthOfTextAtSize(value, size) > boxWidth - 6 && size > 6) {
        size -= 0.25;
      }
      if (drawFont.widthOfTextAtSize(value, size) > boxWidth - 6) {
        throw new Error('Name or Driver ID is too long for the contract field.');
      }
      firstPage.drawRectangle({
        x: clearX,
        y: y - 3,
        width: boxWidth,
        height: 11.5,
        color: rgb(1, 1, 1),
      });
      firstPage.drawText(value, {
        x,
        y,
        size,
        font: drawFont,
        color: rgb(0, 0, 0),
      });
    }
  } else {
    const coverPage = pdfDoc.insertPage(0, [612, 792]);
    const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);

    coverPage.drawText('Flyvan Express - Contract identity', {
      x: 54,
      y: 720,
      size: 16,
      font: helveticaBold,
      color: rgb(0, 0, 0),
    });

    const rows: Array<[string, string, number]> = [
      ['Driver legal name:', winAnsiSafe(name), 670],
      ['Driver ID:', winAnsiSafe(code), 640],
      ['Effective date:', winAnsiSafe(effectiveDate), 610],
    ];
    for (const [label, value, y] of rows) {
      coverPage.drawText(label, { x: 54, y, size: 11, font: helvetica, color: rgb(0, 0, 0) });
      coverPage.drawText(value, { x: 185, y, size: 11, font: helvetica, color: rgb(0, 0, 0) });
    }
    coverPage.drawText('The following pages are the contract reviewed by this driver.', {
      x: 54,
      y: 590,
      size: 11,
      font: helvetica,
      color: rgb(0, 0, 0),
    });
  }

  return saveCompatPdf(pdfDoc);
}

export async function generateFlyvanInvoicePdf(row: InvoiceRow, billToAddress = ''): Promise<Uint8Array> {
  const p = invoicePresentation(row);
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const text = (x: number, y: number, size: number, value: string, isBold = false) => {
    page.drawText(winAnsiSafe(value), {
      x,
      y,
      size,
      font: isBold ? bold : regular,
      color: rgb(0.08, 0.08, 0.14),
    });
  };

  const rule = (y: number) => {
    page.drawLine({
      start: { x: 55, y },
      end: { x: 540, y },
      thickness: 0.8,
      color: rgb(0.76, 0.78, 0.84),
    });
  };

  try {
    const logoBytes = Buffer.from(FLYVAN_MARK_PNG_BASE64, 'base64');
    const logoImg = await pdfDoc.embedPng(logoBytes);
    const drawH = 38;
    const drawW = (logoImg.width / logoImg.height) * drawH;
    page.drawImage(logoImg, {
      x: 540 - drawW,
      y: 766,
      width: drawW,
      height: drawH,
    });
  } catch {
    // Continue with text-only header if PNG embedding is unavailable
  }

  text(55, 775, 23, 'INVOICE', true);
  text(55, 745, 10, `Ref.No: ${p.reference}`, true);
  text(55, 717, 11, row.driver_code || 'Driver ID pending', true);
  text(55, 699, 11, row.name, true);

  const addrParts = String(row.address || '')
    .split(/\r?\n/)
    .flatMap((line) => line.match(/.{1,60}(?:\s|$)/g) ?? [line])
    .map((s) => s.trim())
    .filter(Boolean);
  for (const [i, part] of addrParts.slice(0, 3).entries()) {
    text(55, 683 - i * 15, 9, part);
  }

  text(385, 718, 10, 'Bill To', true);
  text(385, 700, 10, 'Flyvan Express');
  const billToParts = String(billToAddress || '')
    .match(/.{1,35}(?:\s|$)/g)
    ?.map((s) => s.trim())
    .filter(Boolean) ?? [];
  for (const [i, part] of billToParts.slice(0, 3).entries()) {
    text(385, 684 - i * 15, 9, part);
  }

  text(55, 620, 10, `Week: ${p.weekNumber} / ${row.week_start} to ${p.end}`);
  text(400, 620, 10, `Date: ${p.date}`);
  rule(603);

  text(60, 580, 10, 'DESCRIPTION', true);
  text(385, 580, 10, 'QTY', true);
  text(470, 580, 10, 'AMOUNT', true);
  rule(567);

  text(60, 546, 10, `${row.station} earnings after commission`, true);
  text(385, 546, 10, p.quantity);
  text(470, 546, 10, formatMoney(p.afterCommission));
  text(
    60,
    528,
    9,
    `Intelcom ${formatMoney(row.intelcom_cents)} less Flyvan ${formatRatePercent(row.commission_bps)} (${formatMoney(p.m.flyvan)})`,
  );

  let y = 496;
  rule(y + 11);
  text(60, y, 10, 'OTHER EXPENSES / ADJUSTMENTS', true);
  y -= 25;

  for (const [label, count, amount] of p.charges) {
    text(60, y, 10, label);
    if (count !== '') text(385, y, 10, String(count));
    text(470, y, 10, `${amount < 0 ? '- ' : ''}${formatMoney(Math.abs(amount))}`);
    rule(y - 9);
    y -= 30;
  }

  text(330, y - 7, 11, 'TOTAL AMOUNT', true);
  text(470, y - 7, 11, formatMoney(p.m.payable), true);
  rule(y - 19);

  text(55, 140, 9, 'All amounts are in CAD. Confirm tax treatment before issuing.');
  text(55, 117, 9, `Intelcom reference: ${row.source_reference || 'not recorded'}`);
  text(55, 82, 10, 'THANK YOU FOR YOUR BUSINESS!', true);

  return saveCompatPdf(pdfDoc);
}
