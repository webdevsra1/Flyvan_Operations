import { SELF, env } from 'cloudflare:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { dayNow, effectiveDateToronto, offsetDay, weekStart, weekdayIndex } from '../src/lib/constants';
import { clearGoogleDriveBackups, runGoogleDriveBackup, saveAppSetting } from '../src/services/backup';
import { extractFirstPageLayoutText } from '../src/services/pdf';

declare const __TEST_DRIVER_PDF_B64__: string;
declare const __TEST_RENTAL_PDF_B64__: string;

const BASE = 'http://example.com';

const TINY_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9xps4AAAAASUVORK5CYII=',
    'base64',
  ),
);

class TestClient {
  cookie = '';

  async request(
    path: string,
    opts: {
      method?: 'GET' | 'POST';
      form?: Record<string, string>;
      multipart?: FormData;
      origin?: string | null;
      headers?: Record<string, string>;
    } = {},
  ) {
    const method = opts.method ?? 'GET';
    const headers = new Headers(opts.headers);
    if (this.cookie) headers.set('Cookie', this.cookie);
    if (method === 'POST' && opts.origin !== null) {
      headers.set('Origin', opts.origin ?? BASE);
    }

    let body: BodyInit | undefined;
    if (opts.multipart) {
      body = opts.multipart;
    } else if (opts.form) {
      body = new URLSearchParams(opts.form);
      headers.set('Content-Type', 'application/x-www-form-urlencoded');
    }

    const res = await SELF.fetch(`${BASE}${path}`, {
      method,
      headers,
      body,
      redirect: 'manual',
    });

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      if (pair.endsWith('=')) this.cookie = '';
      else this.cookie = pair;
    }

    return res;
  }
}

async function createSyntheticIntelcomPdf(params: {
  driverCode: string;
  stationCode: 'OTTA' | 'PEMB';
  weekMonday: string;
  reference: string;
  parcels: number;
  totalDollars: string;
  extraTxDate?: string;
}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const lines = [
    `Driver: ${params.driverCode}`,
    `Station: ${params.stationCode}`,
    `From: ${params.weekMonday}`,
    `Week reference: ${params.reference}`,
    'Transaction summary',
    `${params.weekMonday} 1 120 $480.00`,
    ...(params.extraTxDate ? [`${params.extraTxDate} 1 40 $120.00`] : []),
    `Total 5 ${params.parcels} $${params.totalDollars}`,
    `Total invoice $${params.totalDollars}`,
    'Manual Fees Detail',
  ];

  let y = 740;
  for (const line of lines) {
    page.drawText(line, { x: 40, y, size: 11, font });
    y -= 20;
  }

  return doc.save();
}

describe('Flyvan Operations end-to-end Workers suite', () => {
  it('runs auth, admin user management, contracts, onboarding, fleet, dispatch, and Intelcom billing flows', async () => {
    const admin = new TestClient();

    // 1. Health & CSRF protection
    const health = await admin.request('/healthz');
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    const badOrigin = await admin.request('/setup', {
      method: 'POST',
      origin: 'https://evil.example',
      form: { bootstrap_secret: 'x' },
    });
    expect(badOrigin.status).toBe(403);

    // 2. First-run admin bootstrap (empty DB -> /setup)
    const loginRedirect = await admin.request('/login');
    expect(loginRedirect.status).toBe(302);
    expect(loginRedirect.headers.get('location')).toBe('/setup');

    const badSetup = await admin.request('/setup', {
      method: 'POST',
      form: {
        bootstrap_secret: 'wrong-secret',
        full_name: 'Owner Admin',
        username: 'owneradmin',
        password: 'StrongAdminPassword123!',
      },
    });
    expect(badSetup.status).toBe(401);

    const setupOk = await admin.request('/setup', {
      method: 'POST',
      form: {
        bootstrap_secret: 'test-bootstrap-secret-2026',
        full_name: 'Owner Admin',
        username: 'owneradmin',
        password: 'StrongAdminPassword123!',
      },
    });
    expect(setupOk.status).toBe(302);
    expect(setupOk.headers.get('location')).toBe('/');

    // Setup should now lock out
    const postSetup = await admin.request('/setup');
    expect(postSetup.status).toBe(302);

    // 3. Admin creates & controls station supervisor account
    const createSup = await admin.request('/users', {
      method: 'POST',
      form: {
        full_name: 'Pembroke Lead',
        username: 'pemblead',
        role: 'supervisor',
        station: 'Pembroke',
        password: 'PembSupervisor99!',
      },
    });
    expect(createSup.status).toBe(302);

    const sup = new TestClient();
    const supLogin = await sup.request('/login', {
      method: 'POST',
      form: { username: 'pemblead', password: 'PembSupervisor99!' },
    });
    expect(supLogin.status).toBe(302);
    expect(supLogin.headers.get('location')).toBe('/');

    // Supervisor cannot access admin-only pages
    expect((await sup.request('/users')).status).toBe(403);
    expect((await sup.request('/contracts')).status).toBe(403);
    expect((await sup.request('/invoices')).status).toBe(403);
    expect((await sup.request('/backups')).status).toBe(403);
    expect((await sup.request('/audit')).status).toBe(403);

    // 4. Admin uploads the real 2027 contract PDF templates
    const driverPdfBytes = Uint8Array.from(Buffer.from(__TEST_DRIVER_PDF_B64__, 'base64'));
    const rentalPdfBytes = Uint8Array.from(Buffer.from(__TEST_RENTAL_PDF_B64__, 'base64'));

    const up1 = new FormData();
    up1.set('title', 'Flyvan Driver Services Agreement 2027');
    up1.set('kind', 'general');
    up1.set('document', new File([driverPdfBytes], 'driver-2027.pdf', { type: 'application/pdf' }));
    expect((await admin.request('/contracts', { method: 'POST', multipart: up1 })).status).toBe(302);

    const up2 = new FormData();
    up2.set('title', 'Flyvan Vehicle Rental Agreement 2027');
    up2.set('kind', 'rental');
    up2.set('document', new File([rentalPdfBytes], 'rental-2027.pdf', { type: 'application/pdf' }));
    expect((await admin.request('/contracts', { method: 'POST', multipart: up2 })).status).toBe(302);

    // 5. Create Ottawa driver (id=1) and Pembroke driver (id=2)
    await admin.request('/drivers', {
      method: 'POST',
      form: { name: 'Alex Mercer', driver_code: 'T1001', station: 'Ottawa', status: 'Onboarding' },
    });
    await admin.request('/drivers', {
      method: 'POST',
      form: { name: 'Taylor Grant', driver_code: 'T2002', station: 'Pembroke', status: 'Onboarding' },
    });

    // Supervisor station isolation: Pembroke supervisor cannot view Ottawa dispatch or edit Ottawa driver
    expect((await sup.request('/dispatch?station=Ottawa')).status).toBe(403);
    expect(
      (
        await sup.request('/drivers/1/quick', {
          method: 'POST',
          form: { status: 'Active', insurance: 'Added' },
        })
      ).status,
    ).toBe(404);

    // 6. Rental onboarding path + contract PDF personalization + e-sign verification
    const inviteRes = await admin.request('/drivers/1/invite', {
      method: 'POST',
      form: { contract_1: 'yes' },
    });
    expect(inviteRes.status).toBe(200);
    const inviteHtml = await inviteRes.text();
    const linkMatch = inviteHtml.match(/http:\/\/example\.com(\/onboard\/[A-Za-z0-9_-]{32,64})/);
    expect(linkMatch).toBeTruthy();
    const invitePath = linkMatch![1];

    const driverClient = new TestClient();
    const firstVisit = await driverClient.request(invitePath);
    expect(firstVisit.status).toBe(302);
    expect(firstVisit.headers.get('location')).toBe(`${invitePath}/identity`);

    const identityPost = await driverClient.request(`${invitePath}/identity`, {
      method: 'POST',
      form: { name: 'Alex Sample', driver_code: 'T1001' },
    });
    expect(identityPost.status).toBe(302);

    // Onboarding page includes Read Agreement in-page modal link without extra Open PDF / Download PDF / inline preview clutter
    const onboardPageHtml = await (await driverClient.request(invitePath)).text();
    expect(onboardPageHtml).toContain(`${invitePath}/contracts/1/read`);
    expect(onboardPageHtml).toContain('Read Agreement');
    expect(onboardPageHtml).toContain('data-read-contract-modal="1"');
    expect(onboardPageHtml).toContain('data-onboarding-form="1"');
    expect(onboardPageHtml).toContain('target="_blank"');
    expect(onboardPageHtml).toContain('id="contract-reader-dialog"');
    expect(onboardPageHtml).toContain('id="contract-reader-data-1"');
    expect(onboardPageHtml).not.toContain('Preview agreement text here');
    expect(onboardPageHtml).not.toContain('>Open PDF<');
    expect(onboardPageHtml).not.toContain('>Download PDF<');
    expect(onboardPageHtml).toContain('2027 Driver Services Agreement');

    const readPageHtml = await (await driverClient.request(`${invitePath}/contracts/1/read`)).text();
    expect(readPageHtml).toContain('Alex Sample');
    expect(readPageHtml).toContain('2027 Driver Services Agreement');

    // Verify personalized PDFs contain confirmed Name, Driver ID, and Toronto date
    // and return PDF-viewer-safe headers (no default-src 'none', no X-Frame-Options: DENY, no no-store)
    const todayText = effectiveDateToronto();
    const genPdfRes = await driverClient.request(`${invitePath}/contracts/1`);
    expect(genPdfRes.status).toBe(200);
    expect(genPdfRes.headers.get('content-security-policy') ?? '').not.toContain("default-src 'none'");
    expect(genPdfRes.headers.get('x-frame-options')).toBeNull();
    expect(genPdfRes.headers.get('cache-control')).toBe('private, must-revalidate');
    const genPdfBytesOut = new Uint8Array(await genPdfRes.arrayBuffer());
    const genPdfRawStr = Buffer.from(genPdfBytesOut).toString('latin1');
    expect(genPdfRawStr).not.toContain('/Type /ObjStm');
    expect(genPdfRawStr).not.toContain('/Type /XRef');
    expect(genPdfRawStr.endsWith('%%EOF\n')).toBe(true);
    const genPdfText = await extractFirstPageLayoutText(genPdfBytesOut);
    expect(genPdfText).toContain('Alex Sample');
    expect(genPdfText).toContain('T1001');
    expect(genPdfText).toContain(todayText);

    const genPdfDownload = await driverClient.request(`${invitePath}/contracts/1?download=1`);
    expect(genPdfDownload.status).toBe(200);
    expect(genPdfDownload.headers.get('content-disposition')).toContain('attachment;');

    const rentPdfRes = await driverClient.request(`${invitePath}/contracts/2`);
    expect(rentPdfRes.status).toBe(200);
    expect(rentPdfRes.headers.get('content-security-policy') ?? '').not.toContain("default-src 'none'");
    expect(rentPdfRes.headers.get('x-frame-options')).toBeNull();
    const rentPdfBytesOut = new Uint8Array(await rentPdfRes.arrayBuffer());
    const rentPdfLoaded = await PDFDocument.load(rentPdfBytesOut);
    expect(rentPdfLoaded.getPageCount()).toBe(1);
    const rentPdfText = await extractFirstPageLayoutText(rentPdfBytesOut);
    expect(rentPdfText).toContain('Alex Sample');
    expect(rentPdfText).toContain('$60');
    expect(rentPdfText).toContain('$75');
    expect(rentPdfText).toContain('$90');

    // Validation failure checks preserve inline form (400) and support async JSON so client files stay intact
    const buildOnboardForm = (overrides: Record<string, string | null> = {}) => {
      const fd = new FormData();
      const base: Record<string, string> = {
        name: 'Alex Sample',
        driver_code: 'T1001',
        street: '123 Sample St',
        city: 'Ottawa',
        province: 'ON',
        postal: 'K1A 0B1',
        phone: '6135550101',
        email: 'alex@example.test',
        sin: '123456789',
        vehicle_choice: 'rental',
        work_declaration: 'accepted',
        signature_name: 'Alex Sample',
        signature_consent: 'accepted',
        contract_1: 'reviewed',
        contract_2: 'reviewed',
      };
      for (const [k, v] of Object.entries(base)) {
        if (overrides[k] === null) continue;
        fd.set(k, overrides[k] ?? v);
      }
      fd.set('front', new File([TINY_PNG], 'front.png', { type: 'image/png' }));
      fd.set('back', new File([TINY_PNG], 'back.png', { type: 'image/png' }));
      return fd;
    };

    const missingContractBox = await driverClient.request(invitePath, {
      method: 'POST',
      multipart: buildOnboardForm({ contract_1: null }),
    });
    expect(missingContractBox.status).toBe(400);
    expect(await missingContractBox.text()).toContain('Tick the review checkbox');

    const badSigName = await driverClient.request(invitePath, {
      method: 'POST',
      multipart: buildOnboardForm({ signature_name: 'Wrong Name' }),
    });
    expect(badSigName.status).toBe(400);
    expect(await badSigName.text()).toContain('Electronic signature name must match');

    const asyncBadSig = await driverClient.request(invitePath, {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      multipart: buildOnboardForm({ signature_name: 'Wrong Name' }),
    });
    expect(asyncBadSig.status).toBe(400);
    expect(await asyncBadSig.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining('Electronic signature name must match'),
    });

    // Valid rental submission (with extra whitespace in signature_name normalized)
    const validSubmit = await driverClient.request(invitePath, {
      method: 'POST',
      multipart: buildOnboardForm({ signature_name: 'Alex   Sample' }),
    });
    expect(validSubmit.status).toBe(302);
    expect(validSubmit.headers.get('location')).toBe('/submitted');

    // Reusing invite fails with 410
    expect((await driverClient.request(invitePath)).status).toBe(410);

    // Live pending count API & approval
    const countBefore = await admin.request('/api/onboarding-count');
    expect(await countBefore.json()).toMatchObject({ count: 1 });

    // SIN must never leak in HTML listings
    const driversHtmlBefore = await (await admin.request('/drivers')).text();
    expect(driversHtmlBefore).not.toContain('123456789');

    // Before Approve: Driver Agreement has Driver Box 1 only (no Flyvan Authorized Signature yet)
    const preApprovePdfRes = await admin.request('/drivers/1/contracts/1/pdf');
    expect(preApprovePdfRes.status).toBe(200);
    const preApproveText = await extractFirstPageLayoutText(new Uint8Array(await preApprovePdfRes.arrayBuffer()));
    expect(preApproveText).toContain('DRIVER ELECTRONIC SIGNATURE');
    expect(preApproveText).toContain('Printed Name: Alex Sample');
    expect(preApproveText).not.toContain('FLYVAN AUTHORIZED SIGNATURE');

    expect((await admin.request('/drivers/1/approve', { method: 'POST' })).status).toBe(302);
    const countAfter = await admin.request('/api/onboarding-count');
    expect(await countAfter.json()).toMatchObject({ count: 0 });

    // Set driver 1 Active for dispatch
    await admin.request('/drivers/1/quick', {
      method: 'POST',
      form: { status: 'Active', insurance: 'Added' },
    });

    const driversHtmlAfter = await (await admin.request('/drivers')).text();
    expect(driversHtmlAfter).toContain('Contract Yes');
    expect(driversHtmlAfter).toContain('Signed Documents (2)');
    expect(driversHtmlAfter).toContain('SIN: <strong>received and encrypted</strong>');
    expect(driversHtmlAfter).not.toContain('123456789');

    // Signed PDF download includes signer name, classic xref format & passes integrity check
    const signedPdfRes = await admin.request('/drivers/1/contracts/1/pdf');
    expect(signedPdfRes.status).toBe(200);
    expect(signedPdfRes.headers.get('content-disposition')).toContain('Flyvan%20-%20Alex%20Sample%20-%20Signed%20Contract');
    const signedPdfStr = Buffer.from(await signedPdfRes.arrayBuffer()).toString('latin1');
    expect(signedPdfStr).not.toContain('/Type /ObjStm');
    expect(signedPdfStr.endsWith('%%EOF\n')).toBe(true);

    // After Approve: Driver Agreement has BOTH Driver Box 1 AND Flyvan Box 2 (approving admin name + approval date)
    const signedPdfForText = await admin.request('/drivers/1/contracts/1/pdf');
    const signedText = await extractFirstPageLayoutText(new Uint8Array(await signedPdfForText.arrayBuffer()));
    expect(signedText).toContain('DRIVER ELECTRONIC SIGNATURE');
    expect(signedText).toContain('Printed Name: Alex Sample');
    expect(signedText).toContain('FLYVAN AUTHORIZED SIGNATURE');
    expect(signedText).toContain('Authorized Signer: Owner Admin');
    expect(signedText).toContain('DATE APPROVED');
    expect(signedText).toContain(todayText);

    // Vehicle Rental Agreement stays unchanged (Driver Box only, no Flyvan Approval box)
    const signedRentalPdfRes = await admin.request('/drivers/1/contracts/2/pdf');
    expect(signedRentalPdfRes.status).toBe(200);
    const signedRentalText = await extractFirstPageLayoutText(new Uint8Array(await signedRentalPdfRes.arrayBuffer()));
    expect(signedRentalText).toContain('DRIVER ELECTRONIC SIGNATURE');
    expect(signedRentalText).not.toContain('FLYVAN AUTHORIZED SIGNATURE');

    const signedPreviewRes = await admin.request('/drivers/1/contracts/1/pdf?preview=1');
    expect(signedPreviewRes.status).toBe(200);
    expect(signedPreviewRes.headers.get('content-disposition')).toBe('inline; filename="Flyvan-Signed-Contract-1.pdf"');
    expect(signedPreviewRes.headers.get('accept-ranges')).toBe('none');
    expect(signedPreviewRes.headers.get('content-security-policy') ?? '').not.toContain("default-src 'none'");

    // Signing record shows a single download button (no duplicate Acrobat-compatible button) plus PDF diagnostics & text preview
    const signingRecordHtml = await (await admin.request('/drivers/1/contracts/1')).text();
    expect(signingRecordHtml).not.toContain('Download Acrobat-Compatible Copy');
    expect(signingRecordHtml).toContain('SHA-256 Verified');
    expect(signingRecordHtml).toContain('KB');
    expect(signingRecordHtml).toContain('DRIVER ELECTRONIC SIGNATURE');
    expect(signingRecordHtml).toContain('FLYVAN AUTHORIZED SIGNATURE');

    // Resend email button appears once driver has email + signed documents, and surfaces inline alerts inside the driver card
    const driversWithEmailBtn = await (await admin.request('/drivers')).text();
    expect(driversWithEmailBtn).toContain('/drivers/1/contracts/email');
    expect(driversWithEmailBtn).toContain('data-driver-sort="id"');
    expect(driversWithEmailBtn).toContain('data-driver-sort="name"');
    expect(driversWithEmailBtn).toContain('data-driver-sort="contract"');
    expect(driversWithEmailBtn).toContain('data-driver-sort="status"');
    expect(driversWithEmailBtn).toContain('data-driver-sort="insurance"');
    expect(driversWithEmailBtn).toContain('data-driver-quick-form');
    expect(driversWithEmailBtn).not.toContain('<span>Email</span>');
    expect(driversWithEmailBtn).not.toContain('<span>Phone</span>');

    const quickJsonRes = await admin.request('/drivers/1/quick', {
      method: 'POST',
      headers: { 'x-requested-with': 'fetch' },
      form: { status: 'Active', insurance: 'Added' },
    });
    expect(quickJsonRes.status).toBe(200);
    expect(await quickJsonRes.json()).toEqual({ ok: true, id: 1, status: 'Active', insurance: 'Added' });

    const emailContractsPost = await admin.request('/drivers/1/contracts/email', { method: 'POST' });
    expect(emailContractsPost.status).toBe(302);
    const emailRedirect = emailContractsPost.headers.get('location') ?? '';
    expect(emailRedirect).toContain('driver=1');
    expect(emailRedirect).toContain('contracts=1');
    expect(emailRedirect).toContain('#driver-1');
    const [redirectPath] = emailRedirect.split('#');
    const focusedDriverHtml = await (await admin.request(redirectPath)).text();
    expect(focusedDriverHtml).toContain('id="driver-1" open');
    const driverSection = focusedDriverHtml.split('id="driver-1"')[1] ?? '';
    expect(driverSection).toContain('Email not configured');

    // Admin SIN reveal requires password & logs to audit_logs
    expect((await sup.request('/drivers/1/sin')).status).toBe(403);
    const sinRevealRes = await admin.request('/drivers/1/sin', {
      method: 'POST',
      form: { password: 'StrongAdminPassword123!' },
    });
    expect(sinRevealRes.status).toBe(200);
    expect(await sinRevealRes.text()).toContain('123456789');

    // 7. Own-van onboarding path (driver 2, Pembroke) -> stores both Driver & Vehicle Rental agreements
    const inv2Res = await admin.request('/drivers/2/invite', {
      method: 'POST',
      form: { contract_1: 'yes' },
    });
    const inv2Path = (await inv2Res.text()).match(/http:\/\/example\.com(\/onboard\/[A-Za-z0-9_-]{32,64})/)![1];
    await driverClient.request(`${inv2Path}/identity`, {
      method: 'POST',
      form: { name: 'Taylor Grant', driver_code: 'T2002' },
    });

    const ownFd = new FormData();
    for (const [k, v] of Object.entries({
      name: 'Taylor Grant',
      driver_code: 'T2002',
      street: '456 Pine Rd',
      city: 'Pembroke',
      province: 'ON',
      postal: 'K8A 1A1',
      phone: '6135550102',
      email: 'taylor@example.test',
      vehicle_choice: 'own',
      van_make: 'Ford',
      van_model: 'Transit',
      van_year: '2024',
      plate: 'DEMO123',
      work_declaration: 'accepted',
      signature_name: 'Taylor Grant',
      signature_consent: 'accepted',
      contract_1: 'reviewed',
      contract_2: 'reviewed',
    })) {
      ownFd.set(k, v);
    }
    ownFd.set('registration', new File([TINY_PNG], 'reg.png', { type: 'image/png' }));
    expect((await driverClient.request(inv2Path, { method: 'POST', multipart: ownFd })).status).toBe(302);
    expect((await admin.request('/drivers/2/approve', { method: 'POST' })).status).toBe(302);

    const drv2Html = await (await admin.request('/drivers?station=Pembroke')).text();
    expect(drv2Html).toContain('Signed Documents (2)');
    expect(drv2Html).toContain('DEMO123');
    expect(drv2Html).toContain('TG01');

    // 8. Fleet van + Sunday mileage chronological check + oil change
    const fleetFd = new FormData();
    fleetFd.set('name', 'Ottawa Van 1');
    fleetFd.set('station', 'Ottawa');
    fleetFd.set('ownership', 'Company');
    fleetFd.set('vehicle_type', 'Cargo');
    fleetFd.set('year', '2025');
    fleetFd.set('make', 'Mercedes');
    fleetFd.set('model', 'Sprinter');
    fleetFd.set('plate', 'FLY001');
    fleetFd.set('oil_change_km', '10000');
    const today = dayNow();
    fleetFd.set('insurance_expiry', offsetDay(today, 10));
    fleetFd.set('safety_expiry', offsetDay(today, 120));
    fleetFd.set('registration', new File([TINY_PNG], 'van-reg.png', { type: 'image/png' }));
    expect((await admin.request('/fleet', { method: 'POST', multipart: fleetFd })).status).toBe(302);

    const badRentalFd = new FormData();
    badRentalFd.set('name', 'Bad Rental');
    badRentalFd.set('station', 'Ottawa');
    badRentalFd.set('ownership', 'Rental');
    badRentalFd.set('vehicle_type', 'Mini');
    badRentalFd.set('year', '2024');
    badRentalFd.set('make', 'Chrysler');
    badRentalFd.set('model', 'Pacifica');
    badRentalFd.set('plate', 'BADRNT');
    badRentalFd.set('rental_start_date', offsetDay(today, 5));
    badRentalFd.set('rental_end_date', today);
    badRentalFd.set('rental_cost', '500.00');
    badRentalFd.set('registration', new File([TINY_PNG], 'rental-reg.png', { type: 'image/png' }));
    const badRentalRes = await admin.request('/fleet', { method: 'POST', multipart: badRentalFd });
    expect(decodeURIComponent(badRentalRes.headers.get('location') ?? '')).toContain('Rental Start Date');

    const rentalFd = new FormData();
    rentalFd.set('name', 'Ottawa Rental 1');
    rentalFd.set('station', 'Ottawa');
    rentalFd.set('ownership', 'Rental');
    rentalFd.set('vehicle_type', 'Mini');
    rentalFd.set('year', '2024');
    rentalFd.set('make', 'Chrysler');
    rentalFd.set('model', 'Pacifica');
    rentalFd.set('plate', 'RENT01');
    rentalFd.set('rental_start_date', offsetDay(today, -10));
    rentalFd.set('rental_end_date', offsetDay(today, 3));
    rentalFd.set('rental_cost', '1400.00');
    rentalFd.set('registration', new File([TINY_PNG], 'rental-reg.png', { type: 'image/png' }));
    const rentalCreateRes = await admin.request('/fleet', { method: 'POST', multipart: rentalFd });
    expect(rentalCreateRes.status).toBe(302);
    expect(decodeURIComponent(rentalCreateRes.headers.get('location') ?? '')).not.toContain('error=');

    // Find a past Sunday and verify both single & bulk Sunday mileage entry + chronological guard
    const pastSunday = offsetDay(today, -((weekdayIndex(today) + 1) % 7 || 7));
    expect((await admin.request('/fleet/1/mileage', { method: 'POST', form: { day: pastSunday, odometer: '16500' } })).status).toBe(302);
    const earlierSunday = offsetDay(pastSunday, -7);
    const badBulkRes = await admin.request('/fleet/mileage/bulk', {
      method: 'POST',
      form: { day: earlierSunday, odometer_1: '18000' },
    });
    expect(decodeURIComponent(badBulkRes.headers.get('location') ?? '')).toContain('chronological');
    const okBulkRes = await admin.request('/fleet/mileage/bulk', {
      method: 'POST',
      form: { day: earlierSunday, odometer_1: '15500' },
    });
    expect(okBulkRes.status).toBe(302);
    expect(decodeURIComponent(okBulkRes.headers.get('location') ?? '')).toContain('Saved Sunday mileage');

    const fleetHtml = await (await admin.request('/fleet')).text();
    expect(fleetHtml).toContain('Company Owned');
    expect(fleetHtml).toContain('Driver Owned');
    expect(fleetHtml).toContain('Rental');
    expect(fleetHtml.indexOf('data-fleet-section="company"')).toBeLessThan(fleetHtml.indexOf('data-fleet-section="owned"'));
    expect(fleetHtml.indexOf('data-fleet-section="owned"')).toBeLessThan(fleetHtml.indexOf('data-fleet-section="rental"'));
    expect(fleetHtml).toContain('data-fleet-picker="company"');
    expect(fleetHtml).toContain('data-fleet-picker="rental"');
    expect(fleetHtml).toContain('data-fleet-picker="owned"');
    expect(fleetHtml).toContain('data-fleet-detail-stage');
    expect(fleetHtml).toContain('data-fleet-placeholder');
    expect(fleetHtml).toContain('All Vehicles Overview');
    expect(fleetHtml).toContain('data-fleet-overview-table');
    expect(fleetHtml).toContain('data-fleet-back');
    expect(fleetHtml).toContain('Van Mileage Entry');
    expect(fleetHtml).toContain('grid-cols-3');
    expect(fleetHtml).toContain('Insurance &amp; Safety / Plate Expiry Alerts');
    expect(fleetHtml).toContain('Insurance expires in 10 days');
    expect(fleetHtml).toContain('Rental ROI Summary');
    expect(fleetHtml).toContain('Oil change due');
    expect(fleetHtml).toContain('Ottawa Rental 1');
    expect(fleetHtml).toContain('14 days');
    expect(fleetHtml).toContain('$1400.00');
    expect(fleetHtml).toContain('Rental End Date Reminder');
    expect(fleetHtml).toContain('#edit-van-2');
    expect(fleetHtml).toContain('/fleet/1/registration?preview=1');
    expect(fleetHtml).toContain('/drivers/2/registration/approved?preview=1');
    expect(fleetHtml).toContain('Open Full Image');
    expect(fleetHtml).toContain('TG01');

    const dashboardHtml = await (await admin.request('/')).text();
    expect(dashboardHtml).toContain('remember to modify rental');
    expect(dashboardHtml).toContain('/fleet#edit-van-2');
    expect(dashboardHtml).toContain('expiring or expired Insurance / Safety');

    // Inline registration image previews return image MIME + inline disposition & CSP allows blob HEIC decoding
    const fleetPageRes = await admin.request('/fleet');
    const csp = fleetPageRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("worker-src 'self' blob:");

    const heicBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]);
    const heicVanFd = new FormData();
    heicVanFd.set('name', 'Ottawa HEIC Van');
    heicVanFd.set('station', 'Ottawa');
    heicVanFd.set('ownership', 'Rental');
    heicVanFd.set('vehicle_type', 'Mini');
    heicVanFd.set('year', '2025');
    heicVanFd.set('make', 'Dodge');
    heicVanFd.set('model', 'Caravan');
    heicVanFd.set('plate', 'HEIC01');
    heicVanFd.set('rental_start_date', today);
    heicVanFd.set('rental_end_date', offsetDay(today, 20));
    heicVanFd.set('rental_days', '21');
    heicVanFd.set('rental_cost', '1890.00');
    heicVanFd.set('registration', new File([heicBytes], 'photo.heic', { type: 'image/heic' }));
    expect((await admin.request('/fleet', { method: 'POST', multipart: heicVanFd })).status).toBe(302);
    const fleetAfterHeic = await (await admin.request('/fleet')).text();
    expect(fleetAfterHeic).toContain('data-heic-open="1"');
    expect(fleetAfterHeic).toContain('data-heic-preview');

    const fleetImgPreview = await admin.request('/fleet/1/registration?preview=1');
    expect(fleetImgPreview.status).toBe(200);
    expect(fleetImgPreview.headers.get('content-type')).toBe('image/png');
    expect(fleetImgPreview.headers.get('content-disposition')).toContain('inline;');

    const driverRegPreview = await admin.request('/drivers/2/registration/approved?preview=1');
    expect(driverRegPreview.status).toBe(200);
    expect(driverRegPreview.headers.get('content-type')).toBe('image/png');
    expect(driverRegPreview.headers.get('content-disposition')).toContain('inline;');

    // 9. Dispatch gate + assignment + split + review invalidation
    await admin.request('/drivers', {
      method: 'POST',
      form: { name: 'Helper Driver', driver_code: 'T1009', station: 'Ottawa', status: 'Active' },
    });

    // Adding a Driver Van later from Fleet tags it to the driver's profile (HD01) and appears in Fleet, Drivers & Dispatch
    const ownVanFd = new FormData();
    ownVanFd.set('ownership', 'Own');
    ownVanFd.set('driver_id', '3');
    ownVanFd.set('year', '2023');
    ownVanFd.set('make', 'Ford');
    ownVanFd.set('model', 'Econoline');
    ownVanFd.set('plate', 'HDVAN1');
    ownVanFd.set('safety_expiry', offsetDay(today, -2));
    ownVanFd.set('registration', new File([TINY_PNG], 'hd-reg.png', { type: 'image/png' }));
    const ownVanRes = await admin.request('/fleet', { method: 'POST', multipart: ownVanFd });
    expect(ownVanRes.status).toBe(302);
    expect(ownVanRes.headers.get('location')).toContain('#owned-3');
    const fleetWithHelperOwn = await (await admin.request('/fleet')).text();
    expect(fleetWithHelperOwn).toContain('Driver Van (Own)');
    expect(fleetWithHelperOwn).toContain('data-driver-van-only');
    expect(fleetWithHelperOwn).toContain('HD01');
    expect(fleetWithHelperOwn).toContain('HDVAN1');
    expect(fleetWithHelperOwn).toContain('Safety expired 2 days ago');
    const driversWithHelperOwn = await (await admin.request('/drivers')).text();
    expect(driversWithHelperOwn).toContain('HD01');
    expect(driversWithHelperOwn).toContain('HDVAN1');
    expect(driversWithHelperOwn).toContain('Contract No');
    expect(driversWithHelperOwn).not.toContain('Contract Unknown');
    expect((await admin.request('/drivers/3/registration/approved?preview=1')).status).toBe(200);

    const weekMon = weekStart(today);
    const yesterday = offsetDay(weekMon, -1);

    // Assigning on weekMon without confirming yesterday must be rejected (redirects with error)
    const lockedAssign = await admin.request('/dispatch', {
      method: 'POST',
      form: {
        day: weekMon,
        station: 'Ottawa',
        route: 'OTTA1220',
        wave: 'Wave 1',
        parcels: '100',
        duration: '6:00 hrs',
        driver_id: '1',
        van_id: '1',
      },
    });
    expect(decodeURIComponent(lockedAssign.headers.get('location') ?? '')).toContain('Confirm the previous');

    // Confirm yesterday, then assign weekMon
    await admin.request('/dispatch/confirm', {
      method: 'POST',
      form: { day: yesterday, station: 'Ottawa', supervisor_name: 'Owner Admin', confirmed: 'yes' },
    });

    const dispatchWithRentalHtml = await (await admin.request(`/dispatch?day=${weekMon}&station=Ottawa`)).text();
    expect(dispatchWithRentalHtml).toContain('Ottawa Rental 1 · Rental');

    const assignedRes = await admin.request('/dispatch', {
      method: 'POST',
      form: {
        day: weekMon,
        station: 'Ottawa',
        route: 'OTTA1220',
        wave: 'Wave 1',
        parcels: '100',
        duration: '6:00 hrs',
        driver_id: '1',
        van_id: '1',
      },
    });
    expect(decodeURIComponent(assignedRes.headers.get('location') ?? '')).toContain('Saved route OTTA1220');

    // Dispatch Ottawa Rental 1 on a route and verify Rental ROI Summary reflects 1 route, 1 day, and $60.00 vehicle recovery
    const rentalAssignRes = await admin.request('/dispatch', {
      method: 'POST',
      form: {
        day: weekMon,
        station: 'Ottawa',
        route: 'OTTA1225',
        wave: 'Wave 1',
        parcels: '80',
        duration: '5:00 hrs',
        driver_id: '3',
        van_id: '2',
      },
    });
    expect(decodeURIComponent(rentalAssignRes.headers.get('location') ?? '')).toContain('Saved route OTTA1225');
    const fleetAfterRentalDispatch = await (await admin.request('/fleet')).text();
    expect(fleetAfterRentalDispatch).toContain('1 route');
    expect(fleetAfterRentalDispatch).toContain('Rental rate:');
    expect(fleetAfterRentalDispatch).toContain('$100.00/day');
    expect(fleetAfterRentalDispatch).toContain('Driver Van Charge');
    expect(fleetAfterRentalDispatch).not.toContain('Vehicle rate:');
    expect(fleetAfterRentalDispatch).toContain('$60.00');
    expect(fleetAfterRentalDispatch).toContain('−$1340.00');

    // Over-transfer split rejected; valid split accepted
    const overSplit = await admin.request('/dispatch/event', {
      method: 'POST',
      form: {
        day: weekMon,
        station: 'Ottawa',
        route: 'OTTA1220',
        kind: 'Split',
        recipient_id: '3',
        recipient_van_id: 'own',
        parcels: '150',
        details: 'Too many',
      },
    });
    expect(decodeURIComponent(overSplit.headers.get('location') ?? '')).toContain('between 1 and the planned');

    const okSplit = await admin.request('/dispatch/event', {
      method: 'POST',
      form: {
        day: weekMon,
        station: 'Ottawa',
        route: 'OTTA1220',
        kind: 'Split',
        recipient_id: '3',
        recipient_van_id: 'own',
        parcels: '25',
        details: 'Afternoon handoff',
      },
    });
    expect(decodeURIComponent(okSplit.headers.get('location') ?? '')).toContain('Split recorded');

    // 10. Intelcom PDF import, C-prefix matching, outside-week flag, WSIB math, Ready to pay & CSV export
    const intelcomPdf = await createSyntheticIntelcomPdf({
      driverCode: 'CT1001', // Leading C equivalence -> matches T1001!
      stationCode: 'OTTA',
      weekMonday: weekMon,
      reference: 'WK-TEST-001',
      parcels: 640,
      totalDollars: '2,000.00',
      extraTxDate: offsetDay(weekMon, -2),
    });

    const invUpload = new FormData();
    invUpload.set('invoice', new File([intelcomPdf], 'intelcom-t1001.pdf', { type: 'application/pdf' }));
    const importRes = await admin.request('/invoices/import', { method: 'POST', multipart: invUpload });
    expect(importRes.status).toBe(200);
    const importHtml = await importRes.text();
    expect(importHtml).toContain('Alex Sample (CT1001)');
    expect(importHtml).toContain('Imported &amp; archived');
    expect(importHtml).toContain('outside-week date flagged');

    // Verify 1 Cargo van day suggested from dispatch, Intelcom $2000, 15% comm = $300, Cargo = $75 => pre-WSIB $1625 => WSIB $32.50 => Net $1592.50
    const invPageHtml = await (await admin.request(`/invoices?week=${weekMon}&driver=1`)).text();
    expect(invPageHtml).toContain('$1592.50');

    // Mark Ready to pay (with negative balance rejected first)
    const negRes = await admin.request('/invoices', {
      method: 'POST',
      form: {
        driver_id: '1',
        week_start: weekMon,
        source_driver_code: 'CT1001',
        intelcom_dollars: '10.00',
        commission_percent: '15.00',
        parcel_count: '640',
        mini_days: '0',
        cargo_days: '1',
        electric_days: '0',
        mini_rate: '60.00',
        cargo_rate: '75.00',
        electric_rate: '90.00',
        other_deductions: '0.00',
        additions: '0.00',
        source_reference: 'WK-TEST-001',
        notes: 'Checked',
        review_status: 'yes',
      },
    });
    expect(negRes.headers.get('location')).toContain('negative');

    // Mark valid invoice Ready to pay
    const readyRes = await admin.request('/invoices', {
      method: 'POST',
      form: {
        driver_id: '1',
        week_start: weekMon,
        source_driver_code: 'CT1001',
        intelcom_dollars: '2000.00',
        commission_percent: '15.00',
        parcel_count: '640',
        mini_days: '0',
        cargo_days: '1',
        electric_days: '0',
        mini_rate: '60.00',
        cargo_rate: '75.00',
        electric_rate: '90.00',
        other_deductions: '0.00',
        additions: '0.00',
        source_reference: 'WK-TEST-001',
        notes: 'CT1001 matches T1001',
        review_status: 'yes',
      },
    });
    expect(decodeURIComponent(readyRes.headers.get('location') ?? '')).toContain('Weekly calculation saved');

    // Download generated Flyvan PDF & source Intelcom PDF archived in R2
    const flyvanInvPdf = await admin.request('/invoices/1.pdf');
    expect(flyvanInvPdf.status).toBe(200);
    expect(flyvanInvPdf.headers.get('content-type')).toBe('application/pdf');

    const srcPdfRes = await admin.request('/invoices/1/source.pdf');
    expect(srcPdfRes.status).toBe(200);

    // Payments CSV includes ready row with exact totals
    const csvRes = await admin.request(`/payments.csv?week=${weekMon}`);
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('"Alex Sample","T1001","2000.00","300.00","75.00","0.00","0.00","32.50","1592.50"');

    // 11. Admin user creation without station field + cross-station Quick Single-Day Update override
    const usersHtml = await (await admin.request('/users')).text();
    expect(usersHtml).toContain('data-role-select');
    expect(usersHtml).toContain('data-role-station');
    expect(usersHtml).toContain('data-role-all-stations');

    const createAdminNoStation = await admin.request('/users', {
      method: 'POST',
      form: {
        full_name: 'Second Admin',
        username: 'secondadmin',
        role: 'admin',
        password: 'SecondAdminPassword99!',
      },
    });
    expect(createAdminNoStation.status).toBe(302);
    expect(decodeURIComponent(createAdminNoStation.headers.get('location') ?? '')).toContain('Created account for secondadmin');

    // Cross-station availability: mark driver 1 (Ottawa) Available on Wed only in Ottawa,
    // then Pembroke supervisor pulls driver 1 into Pembroke for Tuesday (starts as Unconfirmed / none selected).
    const tue = offsetDay(weekMon, 1);
    const wed = offsetDay(weekMon, 2);
    const thu = offsetDay(weekMon, 3);
    const ottawaWeekForm: Record<string, string> = {
      driver_id: '1',
      station: 'Ottawa',
      week: weekMon,
    };
    for (let i = 0; i < 7; i++) {
      ottawaWeekForm[offsetDay(weekMon, i)] = i === 2 ? 'Available' : 'Unconfirmed';
    }
    const saveOttawaWeek = await admin.request('/availability', {
      method: 'POST',
      form: ottawaWeekForm,
    });
    expect(decodeURIComponent(saveOttawaWeek.headers.get('location') ?? '')).toContain('Weekly availability saved');

    // Pembroke supervisor pulls Ottawa driver 1 into Pembroke for Tuesday -> added as Unconfirmed (none selected)
    const pullToPemb = await sup.request('/availability', {
      method: 'POST',
      form: {
        date: tue,
        station: 'Pembroke',
        driver_id: '1',
        availability: 'Unconfirmed',
      },
    });
    expect(decodeURIComponent(pullToPemb.headers.get('location') ?? '')).toContain('none selected');

    // While Pembroke Tuesday is still Unconfirmed (—), Ottawa can still mark Tuesday Available, then unmark it
    const ottawaTueBeforePembYes = await admin.request('/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: { mode: 'cell', station: 'Ottawa', driver_id: '1', date: tue, availability: 'Available' },
    });
    expect(ottawaTueBeforePembYes.status).toBe(200);
    await admin.request('/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: { mode: 'cell', station: 'Ottawa', driver_id: '1', date: tue, availability: 'Unconfirmed' },
    });

    // Unpulled days (e.g. Thursday) are NOT editable at Pembroke until pulled again for that day
    const unpulledDayEdit = await sup.request('/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: { mode: 'cell', station: 'Pembroke', driver_id: '1', date: thu, availability: 'Available' },
    });
    expect(unpulledDayEdit.status).toBe(400);

    // Once Pembroke marks Tuesday Available, parent station Ottawa automatically becomes Unavailable for Tuesday
    const pembConfirmTue = await sup.request('/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: { mode: 'cell', station: 'Pembroke', driver_id: '1', date: tue, availability: 'Available' },
    });
    expect(pembConfirmTue.status).toBe(200);
    expect(await pembConfirmTue.json()).toMatchObject({
      ok: true,
      station: 'Pembroke',
      status: 'Available',
      parentStationUpdate: { station: 'Ottawa', status: 'Unavailable' },
    });

    // Trying to mark driver 1 Available at Ottawa on Tuesday via Save Week must now be rejected
    const conflictWeek = await admin.request('/availability', {
      method: 'POST',
      form: {
        ...ottawaWeekForm,
        [tue]: 'Available',
      },
    });
    expect(decodeURIComponent(conflictWeek.headers.get('location') ?? '')).toContain('already marked Available at Pembroke');

    // Wednesday remains Available at Ottawa; Pembroke only has editable select on Tuesday (unpulled days locked)
    const pembAvailHtml = await (await sup.request(`/availability?day=${weekMon}`)).text();
    expect(pembAvailHtml).toContain('from Ottawa');
    expect(pembAvailHtml).toContain('@Ottawa');
    expect(pembAvailHtml).not.toContain('@Ottawa (');
    expect(pembAvailHtml).toContain('data-avail-search');
    expect(pembAvailHtml).toContain('data-avail-station="Pembroke"');
    expect(pembAvailHtml).toContain('Pull Driver from Other Station');
    expect(pembAvailHtml).toContain(`name="1_${tue}"`);
    expect(pembAvailHtml).not.toContain(`name="1_${thu}"`);
    expect(pembAvailHtml).toContain('data-avail-unpulled-cell');

    // Admin station tab filter hides the other station section and filters Pull Driver to only the opposite station
    const ottawaOnlyAvail = await (await admin.request(`/availability?day=${weekMon}&station=Ottawa`)).text();
    expect(ottawaOnlyAvail).toContain('data-avail-station="Ottawa"');
    expect(ottawaOnlyAvail).not.toContain('data-avail-station="Pembroke"');
    expect(ottawaOnlyAvail).toContain('disabled=""');
    expect(ottawaOnlyAvail).toContain('data-avail-trigger');
    expect(ottawaOnlyAvail).toContain('<option value="Available" disabled="">Yes</option>');
    expect(ottawaOnlyAvail).not.toContain('✕ Yes');
    const ottawaPullMatch = ottawaOnlyAvail.match(/data-pull-driver[\s\S]*?<\/select>/);
    expect(ottawaPullMatch?.[0]).toContain('No active drivers at other station');
    expect(ottawaPullMatch?.[0]).not.toContain('Alex Sample · Ottawa');

    const pembrokeOnlyAvail = await (await admin.request(`/availability?day=${weekMon}&station=Pembroke`)).text();
    const pembPullMatch = pembrokeOnlyAvail.match(/data-pull-driver[\s\S]*?<\/select>/);
    expect(pembPullMatch?.[0]).toContain('Alex Sample · Ottawa');
    expect(pembPullMatch?.[0]).not.toContain('Taylor Grant · Pembroke');

    // Compact table batch save ("Save All") still enforces conflict checks on POST
    const batchConflict = await admin.request('/availability', {
      method: 'POST',
      form: {
        mode: 'batch',
        station: 'Ottawa',
        week: weekMon,
        driver_ids: '1',
        ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`1_${offsetDay(weekMon, i)}`, i === 1 ? 'Available' : 'Unconfirmed'])),
      },
    });
    expect(decodeURIComponent(batchConflict.headers.get('location') ?? '')).toContain('already marked Available at Pembroke');

    // Live cell auto-save (mode=cell) rejects conflicting Yes (409) and saves non-conflicting day (200)
    const cellConflict = await admin.request('/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: {
        mode: 'cell',
        station: 'Ottawa',
        driver_id: '1',
        date: tue,
        availability: 'Available',
      },
    });
    expect(cellConflict.status).toBe(409);

    const cellOk = await admin.request('/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: {
        mode: 'cell',
        station: 'Ottawa',
        driver_id: '1',
        date: thu,
        availability: 'Available',
      },
    });
    expect(cellOk.status).toBe(200);
    expect(await cellOk.json()).toMatchObject({ ok: true, driverId: 1, station: 'Ottawa', status: 'Available' });

    // Pembroke supervisor can now assign a Tuesday route in Pembroke to driver 1 (after confirming Mon)
    await sup.request('/dispatch/confirm', {
      method: 'POST',
      form: { day: weekMon, station: 'Pembroke', supervisor_name: 'Pembroke Lead', confirmed: 'yes' },
    });
    const crossAssign = await sup.request('/dispatch', {
      method: 'POST',
      form: {
        day: tue,
        station: 'Pembroke',
        route: 'PEMB2210',
        wave: 'Wave 1',
        parcels: '90',
        duration: '5:30 hrs',
        driver_id: '1',
        van_id: 'own',
      },
    });
    expect(decodeURIComponent(crossAssign.headers.get('location') ?? '')).toContain('Saved route PEMB2210');

    // @Pembroke badge on Ottawa's table must NOT include "(2210)" route number
    const ottawaAfterRouteAvail = await (await admin.request(`/availability?day=${weekMon}&station=Ottawa`)).text();
    expect(ottawaAfterRouteAvail).toContain('@Pembroke');
    expect(ottawaAfterRouteAvail).not.toContain('@Pembroke (');

    // Attempting to override driver 1 back to Ottawa on Tuesday while assigned PEMB2210 is blocked
    const blockedMove = await admin.request('/availability', {
      method: 'POST',
      form: {
        date: tue,
        station: 'Ottawa',
        driver_id: '1',
        availability: 'Available',
      },
    });
    expect(decodeURIComponent(blockedMove.headers.get('location') ?? '')).toContain('already assigned route 2210 at Pembroke');

    // Wednesday is still clear for Ottawa
    const wedAvail = await admin.request('/availability', {
      method: 'POST',
      form: {
        date: wed,
        station: 'Ottawa',
        driver_id: '1',
        availability: 'Available',
      },
    });
    expect(decodeURIComponent(wedAvail.headers.get('location') ?? '')).toContain('Availability saved');

    // Onboarding keeps already-approved drivers collapsed and includes search/filter controls
    const onboardingHtml = await (await admin.request('/onboarding')).text();
    expect(onboardingHtml).toContain('Expand ▾');
    expect(onboardingHtml).toContain('data-filter-search="onboard"');

    // Setting fleet van 1 Inactive shows Inactive badge on /fleet and hides it from /dispatch dropdown
    const deactivateVan = new FormData();
    deactivateVan.set('name', 'Ottawa Van 1');
    deactivateVan.set('station', 'Ottawa');
    deactivateVan.set('ownership', 'Company');
    deactivateVan.set('vehicle_type', 'Cargo');
    deactivateVan.set('year', '2025');
    deactivateVan.set('make', 'Mercedes');
    deactivateVan.set('model', 'Sprinter');
    deactivateVan.set('plate', 'FLY001');
    deactivateVan.set('oil_change_km', '10000');
    deactivateVan.set('active', '0');
    expect((await admin.request('/fleet/1', { method: 'POST', multipart: deactivateVan })).status).toBe(302);
    const fleetAfterInactive = await (await admin.request('/fleet')).text();
    expect(fleetAfterInactive).toContain('Inactive');
    expect(fleetAfterInactive).toContain('/fleet?show=active');
    expect(fleetAfterInactive).toContain('data-filter-search="fleet"');
    const fleetActiveOnly = await (await admin.request('/fleet?show=active')).text();
    expect(fleetActiveOnly).not.toContain('id="van-1"');
    const dispatchAfterInactive = await (await admin.request(`/dispatch?day=${weekMon}&station=Ottawa`)).text();
    expect(dispatchAfterInactive).not.toContain('Ottawa Van 1 · Company');
    expect(dispatchAfterInactive).toContain('data-filter-search="routes"');
    expect(dispatchAfterInactive).toContain('Thank You\n𝗙𝗹𝘆𝘃𝗮𝗻 𝗘𝘅𝗽𝗿𝗲𝘀𝘀');
    const availFooterHtml = await (await admin.request('/availability')).text();
    expect(availFooterHtml).toContain('Thank You\n𝗙𝗹𝘆𝘃𝗮𝗻 𝗘𝘅𝗽𝗿𝗲𝘀𝘀');

    const invoicesFilterHtml = await (await admin.request(`/invoices?week=${weekMon}`)).text();
    expect(invoicesFilterHtml).toContain('data-filter-search="invoices"');

    // Reports tag cross-station driver allocations & provide direct branded PDF download
    const reportHtml = await (await admin.request(`/reports?view=daily&day=${tue}`)).text();
    expect(reportHtml).toContain('from Ottawa');
    expect(reportHtml).toContain(`/reports/pdf?view=daily&amp;day=${tue}`);

    const adminPdfRes = await admin.request(`/reports/pdf?view=weekly&week=${weekMon}`);
    expect(adminPdfRes.status).toBe(200);
    expect(adminPdfRes.headers.get('content-type')).toContain('application/pdf');
    const adminPdfDoc = await PDFDocument.load(new Uint8Array(await adminPdfRes.arrayBuffer()));
    expect(adminPdfDoc.getPageCount()).toBeGreaterThanOrEqual(1);

    // Supervisor can view & download station-scoped Daily & Weekly reports only (no Monthly, Yearly, or Invoice summary)
    const supDashHtml = await (await sup.request('/')).text();
    expect(supDashHtml).toContain('/reports');
    const supDailyRes = await sup.request(`/reports?view=daily&day=${tue}`);
    expect(supDailyRes.status).toBe(200);
    const supDailyHtml = await supDailyRes.text();
    expect(supDailyHtml).toContain('Pembroke');
    expect(supDailyHtml).not.toContain('value="monthly"');
    expect(supDailyHtml).not.toContain('value="yearly"');
    const supWeeklyRes = await sup.request(`/reports?view=weekly&week=${weekMon}`);
    expect(supWeeklyRes.status).toBe(200);
    const supWeeklyHtml = await supWeeklyRes.text();
    expect(supWeeklyHtml).not.toContain('Invoice &amp; Accounts Summary');
    expect(supWeeklyHtml).not.toContain('value="monthly"');
    expect((await sup.request(`/reports/pdf?view=weekly&week=${weekMon}`)).status).toBe(200);
    expect((await sup.request('/reports?view=monthly')).status).toBe(403);
    expect((await sup.request('/reports?view=yearly')).status).toBe(403);
    expect((await sup.request('/reports/pdf?view=monthly')).status).toBe(403);
    expect((await sup.request('/reports/pdf?view=yearly')).status).toBe(403);

    // Uploading an unused draft contract allows deleting it cleanly; uploading a same-title replacement auto-archives the old one
    const tempDraftPdf = await PDFDocument.create();
    tempDraftPdf.addPage([612, 792]);
    const tempDraftBytes = await tempDraftPdf.save({ useObjectStreams: false });
    const upDraft = new FormData();
    upDraft.set('title', 'Temporary Draft Policy');
    upDraft.set('kind', 'general');
    upDraft.set('document', new File([tempDraftBytes], 'draft.pdf', { type: 'application/pdf' }));
    expect((await admin.request('/contracts', { method: 'POST', multipart: upDraft })).status).toBe(302);
    const contractsHtml = await (await admin.request('/contracts')).text();
    expect(contractsHtml).toContain('Temporary Draft Policy');
    expect(contractsHtml).toContain('/contracts/3/delete');
    expect(contractsHtml).toContain('data-confirm-label="Yes, Delete Contract"');
    const delDraft = await admin.request('/contracts/3/delete', { method: 'POST' });
    expect(decodeURIComponent(delDraft.headers.get('location') ?? '')).toContain('Deleted "Temporary Draft Policy"');

    // Deleting a driver with route/invoice history is blocked; deleting an unused driver succeeds
    const blockedDelDriver = await admin.request('/drivers/1/delete', { method: 'POST' });
    expect(decodeURIComponent(blockedDelDriver.headers.get('location') ?? '')).toContain('Cannot delete');

    await admin.request('/drivers', {
      method: 'POST',
      form: { name: 'No Show Driver', driver_code: 'T9999', station: 'Ottawa', status: 'Onboarding' },
    });
    const noShowDriversHtml = await (await admin.request('/drivers')).text();
    expect(noShowDriversHtml).toContain('/drivers/4/delete');
    expect(noShowDriversHtml).toContain('confirm-delete-dialog');
    const delNoShow = await admin.request('/drivers/4/delete', { method: 'POST' });
    expect(decodeURIComponent(delNoShow.headers.get('location') ?? '')).toContain('Deleted driver "No Show Driver"');

    // Confirm popup wired onto User Remove, and Email PDF button appears on ready invoice
    const readyInvHtml = await (await admin.request(`/invoices?week=${weekMon}&driver=1`)).text();
    expect(readyInvHtml).toContain('/invoices/1/email');
    const usersConfirmHtml = await (await admin.request('/users')).text();
    expect(usersConfirmHtml).toContain('data-confirm-label="Yes, Remove User"');

    // Admin disables supervisor -> active supervisor session is immediately revoked
    await admin.request('/users/2/update', {
      method: 'POST',
      form: {
        full_name: 'Pembroke Lead',
        role: 'supervisor',
        station: 'Pembroke',
        active: '0',
      },
    });
    expect((await sup.request('/')).status).toBe(302);

    // Own-van driver appears with TG01 in Dispatch WhatsApp list, duplicate initials get TG02, and Quit/Delete removes from Fleet
    await admin.request('/drivers/2/quick', {
      method: 'POST',
      form: { status: 'Active', insurance: 'Added' },
    });
    await admin.request('/dispatch', {
      method: 'POST',
      form: {
        day: tue,
        station: 'Pembroke',
        route: 'PEMB2299',
        wave: 'Wave 1',
        parcels: '50',
        duration: '3:00 hrs',
        driver_id: '2',
        van_id: 'own',
      },
    });
    const pembDispatchOwnHtml = await (await admin.request(`/dispatch?day=${tue}&station=Pembroke`)).text();
    expect(pembDispatchOwnHtml).toContain('2299 - Taylor Grant (T2002) - TG01');
    expect(pembDispatchOwnHtml).toContain('TG01 · Own van');

    // Second own-van driver with same TG initials gets TG02, requires Rental contract too, supports Cargo + 1-day override + loaned billing
    await admin.request('/drivers', {
      method: 'POST',
      form: { name: 'Tyler Green', driver_code: 'T2099', station: 'Pembroke', status: 'Active' },
    });
    const invTg2Res = await admin.request('/drivers/5/invite', {
      method: 'POST',
      form: { contract_1: 'yes' },
    });
    const invTg2Path = (await invTg2Res.text()).match(/http:\/\/example\.com(\/onboard\/[A-Za-z0-9_-]{32,64})/)![1];
    await driverClient.request(`${invTg2Path}/identity`, {
      method: 'POST',
      form: { name: 'Tyler Green', driver_code: 'T2099' },
    });
    const buildTg2Fd = (withRentalContract: boolean) => {
      const fd = new FormData();
      const fields: Record<string, string> = {
        name: 'Tyler Green',
        driver_code: 'T2099',
        street: '789 Oak Ave',
        city: 'Pembroke',
        province: 'ON',
        postal: 'K8A 1A1',
        phone: '6135550199',
        email: 'tyler@example.test',
        vehicle_choice: 'own',
        van_type: 'Cargo',
        van_make: 'Ram',
        van_model: 'ProMaster',
        van_year: '2024',
        plate: 'TG02PLT',
        work_declaration: 'accepted',
        signature_name: 'Tyler Green',
        signature_consent: 'accepted',
        contract_1: 'reviewed',
      };
      if (withRentalContract) fields.contract_2 = 'reviewed';
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      fd.set('registration', new File([TINY_PNG], 'reg2.png', { type: 'image/png' }));
      return fd;
    };

    // Own-van driver must still review Vehicle Rental Agreement when invited
    const tg2MissingRental = await driverClient.request(invTg2Path, { method: 'POST', multipart: buildTg2Fd(false) });
    expect(tg2MissingRental.status).toBe(400);
    expect(await tg2MissingRental.text()).toContain('Tick the review checkbox');

    expect((await driverClient.request(invTg2Path, { method: 'POST', multipart: buildTg2Fd(true) })).status).toBe(302);
    expect((await admin.request('/drivers/5/approve', { method: 'POST' })).status).toBe(302);
    const fleetWithTg2 = await (await admin.request('/fleet')).text();
    expect(fleetWithTg2).toContain('TG01');
    expect(fleetWithTg2).toContain('TG02');
    expect(fleetWithTg2).toContain('Cargo');

    // Fleet Available / Unavailable toggle blocks Dispatch assignment & renders Red tile
    const markUnavailRes = await admin.request('/fleet/1/availability', {
      method: 'POST',
      form: { available: '0' },
    });
    expect(markUnavailRes.status).toBe(302);
    const fleetUnavailHtml = await (await admin.request('/fleet')).text();
    expect(fleetUnavailHtml).toContain('border-l-rose-400');
    expect(fleetUnavailHtml).toContain('bg-rose-50/70');
    expect(fleetUnavailHtml).toContain('>Unavailable<');
    expect(fleetUnavailHtml).toContain('>Mark Unavailable<');

    const assignUnavailVan = await admin.request('/dispatch', {
      method: 'POST',
      form: {
        day: weekMon,
        station: 'Ottawa',
        route: 'OTTA1999',
        wave: 'Wave 1',
        parcels: '40',
        driver_id: '1',
        van_id: '1',
      },
    });
    expect(decodeURIComponent(assignUnavailVan.headers.get('location') ?? '')).toContain('available van');

    const asyncAvailRes = await admin.request('/fleet/1/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: { available: '1' },
    });
    expect(asyncAvailRes.status).toBe(200);
    expect(await asyncAvailRes.json()).toMatchObject({ ok: true, id: 1, available: true });

    // Driver-owned availability override + Flyvan Fleet Availability card + borrowed van post-WSIB billing
    expect(fleetUnavailHtml).toContain('>Mark Available<');
    expect(fleetUnavailHtml).not.toContain('Mark Available (1 Day)');

    const tomorrowDay = offsetDay(today, 1);
    const availBeforeOverride = await (await admin.request('/availability')).text();
    expect(availBeforeOverride).toContain(`Flyvan Driver Availability · ${tomorrowDay}`);
    expect(availBeforeOverride).toContain(`Flyvan Fleet Availability · ${tomorrowDay}`);
    expect(availBeforeOverride).not.toContain('• TG02');

    // Mark TG02 manually Available for tomorrow via non-refreshing async endpoint and for Tuesday (dispatch day)
    const asyncOwnedRes = await admin.request('/fleet/owned/5/availability', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
      form: { day: tomorrowDay, status: 'Available' },
    });
    expect(asyncOwnedRes.status).toBe(200);
    expect(await asyncOwnedRes.json()).toMatchObject({ ok: true, driverId: 5, availTomorrow: true });
    expect(
      (
        await admin.request('/fleet/owned/5/availability', {
          method: 'POST',
          form: { day: tue, status: 'Available' },
        })
      ).status,
    ).toBe(302);

    const availAfterOverride = await (await admin.request('/availability')).text();
    expect(availAfterOverride).toContain('• TG02');
    expect(availAfterOverride).not.toContain('• TG02 · Cargo');

    // Assign Taylor Grant (driver 2, Pembroke) to borrow Tyler Green's TG02 (driver 5, Cargo $75) on Tuesday
    const borrowDispatchRes = await admin.request('/dispatch', {
      method: 'POST',
      form: {
        day: tue,
        station: 'Pembroke',
        route: 'PEMB2301',
        wave: 'Wave 1',
        parcels: '65',
        duration: '4:00 hrs',
        driver_id: '2',
        van_id: 'drv-van-5',
      },
    });
    expect(borrowDispatchRes.status).toBe(302);
    const pembBorrowedHtml = await (await admin.request(`/dispatch?day=${tue}&station=Pembroke`)).text();
    expect(pembBorrowedHtml).toContain('2301 - Taylor Grant (T2002) - TG02');

    // Borrower (Taylor Grant) gets 1 Cargo day suggested on /invoices
    const borrowerInvHtml = await (await admin.request(`/invoices?week=${weekMon}&driver=2`)).text();
    expect(borrowerInvHtml).toContain('name="cargo_days"');

    // Owner (Tyler Green) has no Intelcom PDF but automatically appears in /invoices with $0.00 + $75.00 post-WSIB loaned van credit
    const ownerInvHtml = await (await admin.request(`/invoices?week=${weekMon}&driver=5`)).text();
    expect(ownerInvHtml).toContain('Loaned TG02 (Cargo) · 1 day');
    expect(ownerInvHtml).toContain('value="0.00"');
    expect(ownerInvHtml).toContain('value="75.00"');
    expect(ownerInvHtml).toContain('Loaned van pending');

    const saveOwnerInv = await admin.request('/invoices', {
      method: 'POST',
      form: {
        driver_id: '5',
        week_start: weekMon,
        source_driver_code: 'T2099',
        intelcom_dollars: '0.00',
        commission_percent: '15.00',
        mini_days: '0',
        cargo_days: '0',
        electric_days: '0',
        mini_rate: '60.00',
        cargo_rate: '75.00',
        electric_rate: '90.00',
        other_deductions: '0.00',
        additions: '0.00',
        van_rental_credit: '75.00',
        notes: 'Loaned TG02 payout',
        review_status: 'yes',
      },
    });
    expect(decodeURIComponent(saveOwnerInv.headers.get('location') ?? '')).toContain('Weekly calculation saved');

    const ownerInvAfterHtml = await (await admin.request(`/invoices?week=${weekMon}&driver=5`)).text();
    expect(ownerInvAfterHtml).toContain('Current calculated net pay: <strong class="text-base text-brand-700">$75.00</strong>');
    const ownerInvPdfLink = ownerInvAfterHtml.match(/\/invoices\/(\d+)\.pdf/)?.[1];
    expect(ownerInvPdfLink).toBeTruthy();
    const ownerInvDetailHtml = await (await admin.request(`/invoices/${ownerInvPdfLink}`)).text();
    expect(ownerInvDetailHtml).toContain(`Van rental (${tue.slice(5)})`);
    expect(ownerInvDetailHtml).toContain('$75.00');
    expect(ownerInvDetailHtml).not.toContain('Taylor Grant');
    const ownerInvPdf = await admin.request(`/invoices/${ownerInvPdfLink}.pdf`);
    expect(ownerInvPdf.status).toBe(200);
    expect(ownerInvPdf.headers.get('content-type')).toBe('application/pdf');
    const ownerPdfText = await extractFirstPageLayoutText(new Uint8Array(await ownerInvPdf.arrayBuffer()));
    expect(ownerPdfText).toContain(`Van rental (${tue.slice(5)})`);
    expect(ownerPdfText).toContain('$75.00');
    expect(ownerPdfText).not.toContain('Taylor Grant');

    // Marking Taylor Grant & Tyler Green Quit removes TG01 and TG02 from Fleet
    await admin.request('/drivers/2/quick', {
      method: 'POST',
      form: { status: 'Quit', insurance: 'Added' },
    });
    await admin.request('/drivers/5/quick', {
      method: 'POST',
      form: { status: 'Quit', insurance: 'Added' },
    });
    const fleetAfterQuit = await (await admin.request('/fleet')).text();
    expect(fleetAfterQuit).not.toContain('TG01');
    expect(fleetAfterQuit).not.toContain('TG02');

    // Adding an own van directly via Fleet for a new driver without history, then deleting removes it from Fleet
    await admin.request('/drivers', {
      method: 'POST',
      form: { name: 'Toby Grant', driver_code: 'T2088', station: 'Pembroke', status: 'Active' },
    });
    const ownFleetFd = new FormData();
    ownFleetFd.set('ownership', 'Own');
    ownFleetFd.set('driver_id', '6');
    ownFleetFd.set('vehicle_type', 'Electric');
    ownFleetFd.set('year', '2025');
    ownFleetFd.set('make', 'Ford');
    ownFleetFd.set('model', 'E-Transit');
    ownFleetFd.set('plate', 'TG03PLT');
    expect((await admin.request('/fleet', { method: 'POST', multipart: ownFleetFd })).status).toBe(302);
    const fleetWithTg3 = await (await admin.request('/fleet')).text();
    expect(fleetWithTg3).toContain('TG03');
    expect(fleetWithTg3).toContain('Electric');

    await admin.request('/drivers/6/delete', { method: 'POST' });
    const fleetAfterDel = await (await admin.request('/fleet')).text();
    expect(fleetAfterDel).not.toContain('TG03');

    // Verify audit log recorded SIN reveal & invoice approval
    const auditHtml = await (await admin.request('/audit')).text();
    expect(auditHtml).toContain('sin_revealed');
    expect(auditHtml).toContain('invoice_marked_ready');

    // Backups page: unauthenticated/deactivated user redirects (302); admin saves settings without leaking secrets back to HTML
    expect((await sup.request('/backups')).status).toBe(302);
    const saveBackupSettings = await admin.request('/backups/settings', {
      method: 'POST',
      form: {
        client_id: 'test-client-id.apps.googleusercontent.com',
        client_secret: 'super-secret-client-secret',
        folder_name: 'Flyvan_Backups',
        root_folder_id: '',
        alert_email: 'connect@flyvanexpress.com',
      },
    });
    expect(saveBackupSettings.status).toBe(302);

    // Verify HTTPS /backups/oauth/start works cleanly with __Host-flyvan-gdrive-state cookie (Path=/)
    const httpsLoginRes = await SELF.fetch('https://ops.flyvanexpress.com/login', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://ops.flyvanexpress.com' },
      body: new URLSearchParams({ username: 'owneradmin', password: 'StrongAdminPassword123!' }).toString(),
    });
    const httpsCookie = httpsLoginRes.headers.get('set-cookie')!.split(';')[0];
    expect(httpsLoginRes.headers.get('set-cookie')).toContain('SameSite=Lax');
    const oauthStartRes = await SELF.fetch('https://ops.flyvanexpress.com/backups/oauth/start', {
      redirect: 'manual',
      headers: { cookie: httpsCookie },
    });
    expect(oauthStartRes.status).toBe(302);
    expect(oauthStartRes.headers.get('location')).toContain('https://accounts.google.com/o/oauth2/v2/auth');
    const stateSetCookie = oauthStartRes.headers.get('set-cookie')!;
    expect(stateSetCookie).toContain('__Host-flyvan-gdrive-state=');
    expect(stateSetCookie).toContain('Path=/');
    const stateParam = new URL(oauthStartRes.headers.get('location')!).searchParams.get('state')!;
    const stateCookiePair = stateSetCookie.split(';')[0];

    // Simulate returning from Google WITHOUT the session cookie (only __Host-flyvan-gdrive-state):
    // callback should still validate sealed state, exchange/attempt code, and re-issue session cookie (not bounce to /login)
    const callbackNoSession = await SELF.fetch(
      `https://ops.flyvanexpress.com/backups/oauth/callback?state=${encodeURIComponent(stateParam)}`,
      {
        redirect: 'manual',
        headers: { cookie: stateCookiePair },
      },
    );
    expect(callbackNoSession.status).toBe(302);
    expect(callbackNoSession.headers.get('location')).toContain('/backups?error=Missing%20Google%20authorization%20code');
    expect(callbackNoSession.headers.get('set-cookie')).toContain('__Host-flyvan=');

    await saveAppSetting(env.DB, 'gdrive_refresh_token', 'mock-refresh-token', env.DATA_KEY);
    await saveAppSetting(env.DB, 'gdrive_connected_email', 'connect@flyvanexpress.com', env.DATA_KEY);

    const backupsPageHtml = await (await admin.request('/backups')).text();
    expect(backupsPageHtml).toContain('Connected');
    expect(backupsPageHtml).toContain('connect@flyvanexpress.com');
    expect(backupsPageHtml).toContain('Backup Logs');
    expect(backupsPageHtml).toContain('data-backup-run-form');
    expect(backupsPageHtml).not.toContain('super-secret-client-secret');
    expect(backupsPageHtml).not.toContain('mock-refresh-token');

    // In-memory Google Drive v3 API mock
    interface MockDriveEntry {
      id: string;
      name: string;
      mimeType: string;
      parentId: string;
      trashed: boolean;
      bytes: Uint8Array;
    }
    const driveEntries = new Map<string, MockDriveEntry>();
    let driveSeq = 1;

    const parseMultipartBody = (buf: Uint8Array, contentType: string): { meta: { name?: string; parents?: string[] }; data: Uint8Array } => {
      const m = contentType.match(/boundary=([^\s;]+)/);
      const boundary = m![1];
      const raw = Buffer.from(buf);
      const delim = Buffer.from(`--${boundary}`);
      const p1Start = raw.indexOf(delim) + delim.length + 2;
      const p1HdrEnd = raw.indexOf(Buffer.from('\r\n\r\n'), p1Start);
      const p2Delim = raw.indexOf(delim, p1HdrEnd);
      const meta = JSON.parse(raw.subarray(p1HdrEnd + 4, p2Delim - 2).toString('utf8'));
      const p2HdrEnd = raw.indexOf(Buffer.from('\r\n\r\n'), p2Delim);
      const p3Delim = raw.indexOf(delim, p2HdrEnd);
      const data = new Uint8Array(raw.subarray(p2HdrEnd + 4, p3Delim - 2));
      return { meta, data };
    };

    const mockDriveFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(urlStr);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/token') {
        return new Response(JSON.stringify({ access_token: 'mock-access-token' }), { status: 200 });
      }

      if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/files' && method === 'GET') {
        const q = u.searchParams.get('q') ?? '';
        const nameMatch = q.match(/name = '([^']*)'/);
        const parentMatch = q.match(/'([^']*)' in parents/);
        const folderOnly = q.includes("mimeType = 'application/vnd.google-apps.folder'");
        const results = [...driveEntries.values()].filter((e) => {
          if (e.trashed) return false;
          if (nameMatch && e.name !== nameMatch[1]) return false;
          if (parentMatch && e.parentId !== parentMatch[1]) return false;
          if (folderOnly && e.mimeType !== 'application/vnd.google-apps.folder') return false;
          return true;
        });
        return new Response(
          JSON.stringify({ files: results.map((r) => ({ id: r.id, name: r.name, mimeType: r.mimeType })) }),
          { status: 200 },
        );
      }

      if (u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/drive/v3/files/') && method === 'GET') {
        const id = decodeURIComponent(u.pathname.split('/').pop()!);
        const e = driveEntries.get(id);
        if (!e) return new Response('Not found', { status: 404 });
        return new Response(JSON.stringify({ id: e.id, name: e.name, mimeType: e.mimeType, trashed: e.trashed }), { status: 200 });
      }

      if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/files' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; mimeType: string; parents?: string[] };
        const id = `gd-${driveSeq++}`;
        driveEntries.set(id, {
          id,
          name: body.name,
          mimeType: body.mimeType,
          parentId: body.parents?.[0] ?? 'root',
          trashed: false,
          bytes: new Uint8Array(),
        });
        return new Response(JSON.stringify({ id }), { status: 200 });
      }

      if (u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/drive/v3/files/') && method === 'PATCH') {
        const id = decodeURIComponent(u.pathname.split('/').pop()!);
        const e = driveEntries.get(id);
        if (!e) return new Response('Not found', { status: 404 });
        const body = JSON.parse(String(init?.body ?? '{}')) as { trashed?: boolean };
        if (body.trashed !== undefined) e.trashed = body.trashed;
        return new Response(JSON.stringify({ id: e.id }), { status: 200 });
      }

      if (u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/upload/drive/v3/files')) {
        const headers = new Headers(init?.headers);
        const ct = headers.get('content-type') ?? '';
        const rawBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
        const { meta, data } = parseMultipartBody(rawBytes, ct);
        if (method === 'PATCH') {
          const id = decodeURIComponent(u.pathname.split('/').pop()!);
          const e = driveEntries.get(id);
          if (!e) return new Response('Not found', { status: 404 });
          if (meta.name) e.name = meta.name;
          e.bytes = data;
          return new Response(JSON.stringify({ id: e.id }), { status: 200 });
        }
        const id = `gd-${driveSeq++}`;
        driveEntries.set(id, {
          id,
          name: meta.name ?? 'file',
          mimeType: 'application/octet-stream',
          parentId: meta.parents?.[0] ?? 'root',
          trashed: false,
          bytes: data,
        });
        return new Response(JSON.stringify({ id }), { status: 200 });
      }

      return new Response('Unhandled mock URL', { status: 500 });
    };

    const backup1 = await runGoogleDriveBackup(env, 'manual', {
      fetchFn: mockDriveFetch,
      todayOverride: '2026-12-29',
      maxUploads: 200,
    });
    expect(backup1.status).toBe('success');
    expect(backup1.filesUploaded).toBeGreaterThan(10);

    const pathOf = (entry: MockDriveEntry): string => {
      const parts = [entry.name];
      let cur = entry.parentId;
      while (cur && cur !== 'root') {
        const p = driveEntries.get(cur);
        if (!p) break;
        parts.unshift(p.name);
        cur = p.parentId;
      }
      return parts.join('/');
    };

    const allPaths = [...driveEntries.values()].filter((e) => !e.trashed).map(pathOf);
    expect(allPaths).toContain('Flyvan_Backups/Database_Snapshots/flyvan_db_2026-12-29.json');
    expect(allPaths).toContain('Flyvan_Backups/Operations_Reports/2026-12-29/drivers_roster.csv');
    expect(allPaths).toContain('Flyvan_Backups/Drivers/Alex Sample (T1001)/Profile.csv');
    expect(allPaths).toContain('Flyvan_Backups/Drivers/Alex Sample (T1001)/Licence/licence_front.png');
    expect(allPaths.some((p) => p.startsWith('Flyvan_Backups/Drivers/Alex Sample (T1001)/Contracts/'))).toBe(true);
    expect(allPaths.some((p) => /^Flyvan_Backups\/Drivers\/Alex Sample \(T1001\)\/Invoices\/Week \d{2} - /.test(p))).toBe(true);
    expect(allPaths.some((p) => p.startsWith('Flyvan_Backups/Fleet/') && p.endsWith('/Van_Details.csv'))).toBe(true);

    // SIN must be masked inside readable Profile.csv & drivers_roster.csv
    const alexProfile = [...driveEntries.values()].find((e) => pathOf(e) === 'Flyvan_Backups/Drivers/Alex Sample (T1001)/Profile.csv')!;
    const alexProfileText = Buffer.from(alexProfile.bytes).toString('utf8');
    expect(alexProfileText).toContain('***-***-***');
    expect(alexProfileText).not.toContain('123456789');

    // Second run with no changes must skip all files incrementally
    const backup2 = await runGoogleDriveBackup(env, 'manual', {
      fetchFn: mockDriveFetch,
      todayOverride: '2026-12-29',
      maxUploads: 200,
    });
    expect(backup2.status).toBe('success');
    expect(backup2.filesUploaded).toBe(0);
    expect(backup2.filesSkipped).toBe(backup1.filesUploaded);

    // Retention test: older than 30 days non-1st (2026-11-15) gets pruned, 1st-of-month (2026-11-01) is kept
    const opsFolder = [...driveEntries.values()].find((e) => pathOf(e) === 'Flyvan_Backups/Operations_Reports')!;
    const dbFolder = [...driveEntries.values()].find((e) => pathOf(e) === 'Flyvan_Backups/Database_Snapshots')!;
    driveEntries.set('old-ops-15', {
      id: 'old-ops-15',
      name: '2026-11-15',
      mimeType: 'application/vnd.google-apps.folder',
      parentId: opsFolder.id,
      trashed: false,
      bytes: new Uint8Array(),
    });
    driveEntries.set('old-ops-01', {
      id: 'old-ops-01',
      name: '2026-11-01',
      mimeType: 'application/vnd.google-apps.folder',
      parentId: opsFolder.id,
      trashed: false,
      bytes: new Uint8Array(),
    });
    driveEntries.set('old-db-15', {
      id: 'old-db-15',
      name: 'flyvan_db_2026-11-15.json',
      mimeType: 'application/json',
      parentId: dbFolder.id,
      trashed: false,
      bytes: new Uint8Array(),
    });

    const backup3 = await runGoogleDriveBackup(env, 'cron', {
      fetchFn: mockDriveFetch,
      todayOverride: '2026-12-29',
      maxUploads: 200,
    });
    expect(backup3.prunedCount).toBe(2);
    expect(driveEntries.get('old-ops-15')?.trashed).toBe(true);
    expect(driveEntries.get('old-db-15')?.trashed).toBe(true);
    expect(driveEntries.get('old-ops-01')?.trashed).toBe(false);

    const backupsPageAfter = await (await admin.request('/backups')).text();
    expect(backupsPageAfter).toContain('Success');

    const statusRes = await admin.request('/backups/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      ok: true,
      trackedFiles: backup1.filesUploaded,
      run: { id: backup3.runId, status: 'success', prunedCount: 2 },
    });

    const asyncRunRes = await admin.request('/backups/run', {
      method: 'POST',
      headers: { 'X-Flyvan-Async': '1' },
    });
    expect(asyncRunRes.status).toBe(202);
    expect(await asyncRunRes.json()).toMatchObject({ ok: true, status: 'running' });

    expect(backupsPageAfter).toContain('/backups/drive/clear');
    expect(backupsPageAfter).toContain('/backups/data/clear');
    const cleared = await clearGoogleDriveBackups(env, mockDriveFetch);
    expect(cleared.trashedCount).toBeGreaterThanOrEqual(4);
    const statusAfterClear = await (await admin.request('/backups/status')).json();
    expect(statusAfterClear).toMatchObject({ ok: true, trackedFiles: 0, run: null });

    const { clearAllOperationsData } = await import('../src/services/backup');
    const fullClear = await clearAllOperationsData(env, mockDriveFetch);
    expect(fullClear.deletedR2Count).toBeGreaterThanOrEqual(1);
    const counts = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM users) AS users,
              (SELECT COUNT(*) FROM contract_documents) AS contracts,
              (SELECT COUNT(*) FROM app_settings) AS settings,
              (SELECT COUNT(*) FROM station_commission) AS commissions,
              (SELECT COUNT(*) FROM drivers) AS drivers,
              (SELECT COUNT(*) FROM fleet) AS fleet,
              (SELECT COUNT(*) FROM routes) AS routes,
              (SELECT COUNT(*) FROM invoice_checks) AS invoices,
              (SELECT COUNT(*) FROM audit_logs) AS audit_logs`,
    ).first<Record<string, number>>();
    expect(counts).toMatchObject({
      drivers: 0,
      fleet: 0,
      routes: 0,
      invoices: 0,
      audit_logs: 0,
    });
    expect(counts!.users).toBeGreaterThanOrEqual(1);
    expect(counts!.contracts).toBeGreaterThanOrEqual(1);
    expect(counts!.settings).toBeGreaterThanOrEqual(1);
    expect(counts!.commissions).toBe(2);

    // Sanity check AI binding exists in environment
    expect(env.AI).toBeDefined();
  });
});
