import { Hono } from 'hono';
import {
  PROVINCES,
  SIGNATURE_CONSENT_TEXT,
  WORK_DECLARATION_TEXT,
  dayNow,
} from '../lib/constants';
import { sealText, sealToR2, sha256Hex, unsealFromR2 } from '../lib/crypto';
import {
  canadianPostalSchema,
  emailSchema,
  formatCanadianAddress,
  provinceSchema,
  readValidatedPhoto,
  validYearForVehicle,
  type ParsedPhoto,
} from '../lib/validation';
import { getClientIp, type AppVariables } from '../services/auth';
import { hashIp, recordAudit } from '../services/audit';
import {
  extractAllPagesLayoutText,
  personalizeContractPdf,
  rewritePdfClassicXref,
  stampSignatureOnContractPdf,
} from '../services/pdf';
import { Layout } from '../views/layout';
import { Alert, Card, Field, PrimaryButton } from '../views/ui';

export const onboardingRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface InviteRow {
  token_hash: string;
  driver_id: number;
  expires_at: number;
  used: number;
  identity_name: string | null;
  identity_code: string | null;
  driver_name: string;
  driver_code: string;
  station: 'Ottawa' | 'Pembroke';
}

interface InvitedContractRow {
  id: number;
  title: string;
  kind: 'general' | 'rental';
  personalized_r2_key: string | null;
  personalized_sha256: string | null;
}

async function loadValidInvite(db: D1Database, rawToken: string): Promise<InviteRow | null> {
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(rawToken)) return null;
  const tokenHash = await sha256Hex(rawToken);
  return db
    .prepare(
      `SELECT i.*, d.name AS driver_name, d.driver_code, d.station
       FROM invites i
       JOIN drivers d ON d.id = i.driver_id
       WHERE i.token_hash = ? AND i.used = 0 AND i.expires_at > ?`,
    )
    .bind(tokenHash, Date.now())
    .first<InviteRow>();
}

async function loadInvitedContracts(db: D1Database, tokenHash: string): Promise<InvitedContractRow[]> {
  const res = await db
    .prepare(
      `SELECT cd.id, cd.title, cd.kind, ic.personalized_r2_key, ic.personalized_sha256
       FROM invite_contracts ic
       JOIN contract_documents cd ON cd.id = ic.document_id
       WHERE ic.invite_token_hash = ?
       ORDER BY cd.id`,
    )
    .bind(tokenHash)
    .all<InvitedContractRow>();
  return res.results;
}

function normalizePersonName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-CA');
}

onboardingRoutes.get('/submitted', (c) => {
  return c.html(
    <Layout title="Details Submitted" subtitle="Thank you for completing your Flyvan onboarding.">
      <div class="mx-auto max-w-lg">
        <Card title="Submission Received">
          <Alert
            tone="success"
            message="Your profile, documents, and signed agreements have been received securely. Flyvan will review your submission shortly. You can now close this page."
          />
        </Card>
      </div>
    </Layout>,
  );
});

onboardingRoutes.get('/onboard/:token/contracts/:docId', async (c) => {
  const rawToken = c.req.param('token');
  const docId = Number(c.req.param('docId'));
  const invite = await loadValidInvite(c.env.DB, rawToken);
  if (!invite || !invite.identity_name) {
    return c.html(
      <Layout title="Contract Unavailable">
        <Alert message="Confirm your legal name and Driver ID before opening the contract PDF." />
      </Layout>,
      404,
    );
  }

  const row = await c.env.DB.prepare(
    'SELECT personalized_r2_key FROM invite_contracts WHERE invite_token_hash = ? AND document_id = ?',
  )
    .bind(invite.token_hash, docId)
    .first<{ personalized_r2_key: string | null }>();

  if (!row?.personalized_r2_key) {
    return c.text('Contract PDF not prepared yet.', 404);
  }

  const bytes = await unsealFromR2(
    c.env.FILES,
    row.personalized_r2_key,
    `invite-contract/${invite.token_hash}/${docId}`,
    c.env.DATA_KEY,
  );
  if (!bytes) return c.text('Contract file unavailable.', 404);

  const isDownload = c.req.query('download') === '1';
  const rawStr = Buffer.from(bytes).toString('latin1');
  const needsCompat =
    rawStr.includes('/Type /ObjStm') ||
    rawStr.includes('/Type /XRef') ||
    !rawStr.endsWith('%%EOF\n');
  const outBytes = needsCompat ? await rewritePdfClassicXref(bytes) : bytes;

  return new Response(new Uint8Array(outBytes), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${isDownload ? 'attachment' : 'inline'}; filename="flyvan-contract-${docId}.pdf"`,
      'Content-Length': String(outBytes.byteLength),
      'Accept-Ranges': 'none',
      'Cache-Control': 'private, must-revalidate',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

onboardingRoutes.get('/onboard/:token/contracts/:docId/read', async (c) => {
  const rawToken = c.req.param('token');
  const docId = Number(c.req.param('docId'));
  const invite = await loadValidInvite(c.env.DB, rawToken);
  if (!invite || !invite.identity_name) {
    return c.html(
      <Layout title="Contract Unavailable">
        <Alert message="Confirm your legal name and Driver ID before reading this contract." />
      </Layout>,
      404,
    );
  }

  const row = await c.env.DB.prepare(
    `SELECT cd.title, ic.personalized_r2_key
     FROM invite_contracts ic
     JOIN contract_documents cd ON cd.id = ic.document_id
     WHERE ic.invite_token_hash = ? AND ic.document_id = ?`,
  )
    .bind(invite.token_hash, docId)
    .first<{ title: string; personalized_r2_key: string | null }>();

  if (!row?.personalized_r2_key) {
    return c.html(
      <Layout title="Contract Unavailable">
        <Alert message="This contract PDF has not been prepared yet. Please go back and confirm your name and Driver ID." />
      </Layout>,
      404,
    );
  }

  const bytes = await unsealFromR2(
    c.env.FILES,
    row.personalized_r2_key,
    `invite-contract/${invite.token_hash}/${docId}`,
    c.env.DATA_KEY,
  );
  if (!bytes) return c.text('Contract file unavailable.', 404);

  let pageTexts: string[] = [];
  try {
    pageTexts = await extractAllPagesLayoutText(bytes);
  } catch {
    pageTexts = [];
  }

  return c.html(
    <Layout
      title={row.title}
      subtitle={`Personalized for ${invite.identity_name} · Driver ID ${invite.identity_code}`}
    >
      <div class="mx-auto max-w-3xl space-y-4">
        <div class="flex flex-wrap items-center gap-2">
          <a
            href={`/onboard/${rawToken}`}
            class="inline-flex h-10 items-center rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700"
          >
            ← Back to Onboarding Form
          </a>
          <a
            href={`/onboard/${rawToken}/contracts/${docId}`}
            target="_blank"
            rel="noopener"
            class="inline-flex h-10 items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            Open Original PDF
          </a>
          <a
            href={`/onboard/${rawToken}/contracts/${docId}?download=1`}
            class="inline-flex h-10 items-center rounded-lg border border-brand-200 bg-brand-50 px-4 text-sm font-semibold text-brand-700 hover:bg-brand-100"
          >
            Download PDF
          </a>
        </div>

        {pageTexts.length > 0 && pageTexts.some((t) => t.trim()) ? (
          pageTexts.map((txt, idx) => (
            <Card title={pageTexts.length > 1 ? `Page ${idx + 1} of ${pageTexts.length}` : undefined}>
              <pre class="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-slate-800">{txt}</pre>
            </Card>
          ))
        ) : (
          <Card>
            <Alert
              tone="warning"
              message="This PDF appears to be scanned as an image rather than text. Use Download PDF above to view it on your device."
            />
          </Card>
        )}
      </div>
    </Layout>,
  );
});

onboardingRoutes.get('/onboard/:token/identity', async (c) => {
  const rawToken = c.req.param('token');
  const invite = await loadValidInvite(c.env.DB, rawToken);
  if (!invite) {
    return c.html(
      <Layout title="Link Expired">
        <Alert message="This onboarding link has expired or has already been used. Please ask Flyvan for a new link." />
      </Layout>,
      410,
    );
  }

  const contracts = await loadInvitedContracts(c.env.DB, invite.token_hash);
  if (!contracts.length) {
    return c.redirect(`/onboard/${rawToken}`);
  }

  return c.html(
    <Layout
      title="Step 1: Confirm Your Legal Name & Driver ID"
      subtitle="We place your confirmed details and today's effective date directly onto the contract PDFs you will review and sign."
    >
      <div class="mx-auto max-w-xl">
        <Card title="Confirm Contract Identity">
          <form method="post" action={`/onboard/${rawToken}/identity`} class="space-y-4" data-loading-text="Preparing your contract PDFs...">
            <Field label="Legal Full Name" required hint="Must match your government ID and the electronic signature you will type.">
              <input
                name="name"
                type="text"
                required
                maxlength={120}
                autocomplete="name"
                value={invite.identity_name || invite.driver_name}
              />
            </Field>
            <Field label="Driver ID" required hint="Enter your assigned Flyvan / Intelcom Driver ID.">
              <input
                name="driver_code"
                type="text"
                required
                maxlength={40}
                autocomplete="off"
                value={invite.identity_code || invite.driver_code || ''}
              />
            </Field>
            <PrimaryButton label="Create My Personalized Contracts" className="w-full" />
          </form>
        </Card>
      </div>
    </Layout>,
  );
});

onboardingRoutes.post('/onboard/:token/identity', async (c) => {
  const rawToken = c.req.param('token');
  const invite = await loadValidInvite(c.env.DB, rawToken);
  if (!invite) {
    return c.html(
      <Layout title="Link Expired">
        <Alert message="This onboarding link has expired or has already been used. Ask Flyvan for a new link." />
      </Layout>,
      410,
    );
  }

  const body = await c.req.parseBody();
  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  const code = String(body.driver_code ?? '').trim();

  const renderErr = (msg: string, status: 400 | 422 = 400) =>
    c.html(
      <Layout title="Step 1: Confirm Your Legal Name & Driver ID">
        <div class="mx-auto max-w-xl">
          <Card title="Confirm Contract Identity">
            <Alert message={msg} />
            <form method="post" action={`/onboard/${rawToken}/identity`} class="space-y-4" data-loading-text="Preparing your contract PDFs...">
              <Field label="Legal Full Name" required>
                <input name="name" type="text" required maxlength={120} value={name} />
              </Field>
              <Field label="Driver ID" required>
                <input name="driver_code" type="text" required maxlength={40} value={code} />
              </Field>
              <PrimaryButton label="Create My Personalized Contracts" className="w-full" />
            </form>
          </Card>
        </div>
      </Layout>,
      status,
    );

  if (!name || name.length > 120 || !code || code.length > 40 || /[\r\n\x00-\x1f]/.test(name + code)) {
    return renderErr('Enter a valid legal name and Driver ID.');
  }

  const docs = (
    await c.env.DB.prepare(
      `SELECT cd.id, cd.r2_key
       FROM invite_contracts ic
       JOIN contract_documents cd ON cd.id = ic.document_id
       WHERE ic.invite_token_hash = ?`,
    )
      .bind(invite.token_hash)
      .all<{ id: number; r2_key: string }>()
  ).results;

  try {
    const updates: D1PreparedStatement[] = [
      c.env.DB.prepare('UPDATE invites SET identity_name = ?, identity_code = ? WHERE token_hash = ?').bind(
        name,
        code,
        invite.token_hash,
      ),
    ];

    for (const doc of docs) {
      const sourceBytes = await unsealFromR2(c.env.FILES, doc.r2_key, `contract/${doc.id}`, c.env.DATA_KEY);
      if (!sourceBytes) throw new Error('Source contract missing from storage.');
      const personalized = await personalizeContractPdf(sourceBytes, name, code);
      const sha = await sha256Hex(personalized);
      const r2Key = `invites/${invite.token_hash}/contract-${doc.id}.pdf`;

      await sealToR2(
        c.env.FILES,
        r2Key,
        personalized,
        `invite-contract/${invite.token_hash}/${doc.id}`,
        c.env.DATA_KEY,
        { sha256: sha },
      );

      updates.push(
        c.env.DB.prepare(
          'UPDATE invite_contracts SET personalized_r2_key = ?, personalized_sha256 = ? WHERE invite_token_hash = ? AND document_id = ?',
        ).bind(r2Key, sha, invite.token_hash, doc.id),
      );
    }

    await c.env.DB.batch(updates);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'The contract PDF could not be prepared.';
    return renderErr(msg, 422);
  }

  return c.redirect(`/onboard/${rawToken}`);
});

interface FormValues {
  name: string;
  driver_code: string;
  street: string;
  unit: string;
  city: string;
  province: string;
  postal: string;
  phone: string;
  email: string;
  vehicle_choice: string;
  van_make: string;
  van_model: string;
  van_year: string;
  plate: string;
  work_declaration: boolean;
  signature_name: string;
  signature_consent: boolean;
  reviewedIds: Set<number>;
}

function renderOnboardingForm(
  rawToken: string,
  invite: InviteRow,
  contracts: InvitedContractRow[],
  values: FormValues,
  errorMsg?: string,
  contractPreviews: Map<number, string[]> = new Map(),
) {
  const generalDocs = contracts.filter((d) => d.kind !== 'rental');
  const rentalDocs = contracts.filter((d) => d.kind === 'rental');
  const hasContracts = contracts.length > 0;

  return (
    <Layout
      title="Welcome to Team Flyvan"
      subtitle="Complete your profile details, vehicle selection, and electronic agreements."
    >
      <div class="mx-auto max-w-3xl space-y-6">
        {errorMsg && <Alert message={errorMsg} tone="error" title="Please check the highlighted details" />}

        {hasContracts && (
          <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-950">
            <div>
              Contracts personalized for <strong>{invite.identity_name}</strong> · Driver ID{' '}
              <strong class="font-mono">{invite.identity_code}</strong>
            </div>
            <a
              href={`/onboard/${rawToken}/identity`}
              class="text-xs font-bold text-brand-700 underline hover:text-brand-900"
            >
              Correct name or ID &amp; regenerate PDFs
            </a>
          </div>
        )}

        <form method="post" action={`/onboard/${rawToken}`} enctype="multipart/form-data" class="space-y-6" data-loading-text="Encrypting & submitting...">
          <Card title="1. Personal & Contact Information">
            <div class="grid gap-4 sm:grid-cols-2">
              <Field label="Legal Full Name" required>
                <input
                  name="name"
                  type="text"
                  required
                  maxlength={120}
                  readonly={hasContracts}
                  value={values.name}
                  class={hasContracts ? 'bg-slate-100 text-slate-600' : ''}
                />
              </Field>
              <Field label="Driver ID" required>
                <input
                  name="driver_code"
                  type="text"
                  required
                  maxlength={40}
                  readonly={hasContracts}
                  value={values.driver_code}
                  class={hasContracts ? 'bg-slate-100 text-slate-600' : ''}
                />
              </Field>
              <Field label="Street Address" required className="sm:col-span-2">
                <input name="street" type="text" required maxlength={120} autocomplete="address-line1" value={values.street} />
              </Field>
              <Field label="Unit / Apt">
                <input name="unit" type="text" maxlength={16} placeholder="Optional" autocomplete="address-line2" value={values.unit} />
              </Field>
              <Field label="City / Municipality" required>
                <input name="city" type="text" required maxlength={60} autocomplete="address-level2" value={values.city} />
              </Field>
              <Field label="Province / Territory" required>
                <select name="province" required>
                  <option value="">Select province or territory</option>
                  {PROVINCES.map((p) => (
                    <option value={p} selected={values.province === p}>
                      {p}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Postal Code" required hint="Canadian format (e.g. K1A 0B1)">
                <input name="postal" type="text" required maxlength={7} placeholder="K1A 0B1" autocomplete="postal-code" value={values.postal} />
              </Field>
              <Field label="Phone" required>
                <input name="phone" type="tel" required maxlength={40} autocomplete="tel" value={values.phone} />
              </Field>
              <Field label="Email" required>
                <input name="email" type="email" required maxlength={160} autocomplete="email" value={values.email} />
              </Field>
              <Field
                label="Social Insurance Number (SIN)"
                hint="Optional — provide only if Flyvan requested it for income reporting. Encrypted immediately with AES-256."
                className="sm:col-span-2"
              >
                <input name="sin" type="password" inputmode="numeric" maxlength={11} autocomplete="off" placeholder="9 digits (optional)" />
              </Field>
            </div>
          </Card>

          <Card
            title="2. Driver's Licence Photos"
            subtitle="Optional unless uploading — if uploading a licence, provide both front and back images together (JPEG, PNG, or HEIC, max 10 MB each)."
          >
            <div class="grid gap-4 sm:grid-cols-2">
              <Field label="Licence Front">
                <input name="front" type="file" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif" class="text-sm" />
              </Field>
              <Field label="Licence Back">
                <input name="back" type="file" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif" class="text-sm" />
              </Field>
            </div>
          </Card>

          <Card title="3. Delivery Vehicle">
            <div class="space-y-4">
              <div class="grid gap-3 sm:grid-cols-2">
                <label class="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 p-3.5 hover:bg-slate-50">
                  <input
                    type="radio"
                    name="vehicle_choice"
                    value="own"
                    required
                    checked={values.vehicle_choice === 'own'}
                  />
                  <div>
                    <div class="text-sm font-bold text-slate-900">I have my own van</div>
                    <div class="text-xs text-slate-500">Provide make, model, year, plate &amp; registration photo</div>
                  </div>
                </label>

                <label
                  class={`flex items-center gap-3 rounded-xl border border-slate-200 p-3.5 ${
                    rentalDocs.length ? 'cursor-pointer hover:bg-slate-50' : 'cursor-not-allowed opacity-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="vehicle_choice"
                    value="rental"
                    required
                    disabled={!rentalDocs.length}
                    checked={values.vehicle_choice === 'rental'}
                  />
                  <div>
                    <div class="text-sm font-bold text-slate-900">I&apos;d like to rent a van from Flyvan</div>
                    <div class="text-xs text-slate-500">
                      {rentalDocs.length
                        ? 'Requires reviewing the Flyvan Vehicle Rental Agreement below'
                        : 'Temporarily unavailable — no active rental agreement attached'}
                    </div>
                  </div>
                </label>
              </div>

              <div id="own-van-fields" class={`grid gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-2 ${values.vehicle_choice === 'own' ? '' : 'hidden'}`}>
                <Field label="Van Make" required>
                  <input name="van_make" type="text" maxlength={60} value={values.van_make} data-own-required="1" />
                </Field>
                <Field label="Van Model" required>
                  <input name="van_model" type="text" maxlength={60} value={values.van_model} data-own-required="1" />
                </Field>
                <Field label="Van Year" required>
                  <input name="van_year" type="text" inputmode="numeric" maxlength={4} value={values.van_year} data-own-required="1" />
                </Field>
                <Field label="Plate Number" required>
                  <input name="plate" type="text" maxlength={15} autocapitalize="characters" value={values.plate} data-own-required="1" />
                </Field>
                <Field label="Vehicle Registration Photo (max 10 MB)" required className="sm:col-span-2">
                  <input
                    name="registration"
                    type="file"
                    accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif"
                    data-own-required="1"
                    class="text-sm"
                  />
                </Field>
              </div>
            </div>
          </Card>

          <Card title="4. Work Authorization Self-Declaration">
            <label class="flex cursor-pointer items-start gap-3 text-sm text-slate-800">
              <input
                type="checkbox"
                name="work_declaration"
                value="accepted"
                required
                checked={values.work_declaration}
                class="mt-1 shrink-0"
              />
              <span>{WORK_DECLARATION_TEXT}</span>
            </label>
          </Card>

          {hasContracts && (
            <Card
              title="5. Review & Sign Your Contracts"
              subtitle="Read each agreement right below (or open/download the PDF), tick each review box, and type your exact legal name to sign electronically. Your signed name and date are stamped onto the bottom of each PDF."
            >
              <div class="space-y-4">
                {generalDocs.map((d) => {
                  const previewPages = contractPreviews.get(d.id) ?? [];
                  return (
                    <div class="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <strong class="text-sm text-slate-900">{d.title}</strong>
                        <div class="flex flex-wrap items-center gap-2">
                          <a
                            href={`/onboard/${rawToken}/contracts/${d.id}/read`}
                            target="_blank"
                            rel="noopener"
                            data-read-contract-modal={String(d.id)}
                            data-contract-title={d.title}
                            data-contract-pdf={`/onboard/${rawToken}/contracts/${d.id}`}
                            data-contract-download={`/onboard/${rawToken}/contracts/${d.id}?download=1`}
                            class="rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700"
                          >
                            Read Agreement
                          </a>
                          <a
                            href={`/onboard/${rawToken}/contracts/${d.id}`}
                            target="_blank"
                            rel="noopener"
                            class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                          >
                            Open PDF
                          </a>
                          <a
                            href={`/onboard/${rawToken}/contracts/${d.id}?download=1`}
                            class="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-brand-700 ring-1 ring-brand-200 hover:bg-brand-50"
                          >
                            Download PDF
                          </a>
                        </div>
                      </div>
                      <template id={`contract-reader-data-${d.id}`}>
                        {previewPages.some((t) => t.trim()) ? (
                          <div class="space-y-4">
                            {previewPages.map((txt, idx) => (
                              <div class="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
                                {previewPages.length > 1 && (
                                  <div class="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                                    Page {idx + 1} of {previewPages.length}
                                  </div>
                                )}
                                <pre class="whitespace-pre-wrap break-words font-sans text-xs sm:text-sm leading-relaxed text-slate-800">{txt}</pre>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div class="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
                            This PDF appears to be scanned as an image rather than selectable text. Use Open PDF or Download PDF above to view it on your device.
                          </div>
                        )}
                      </template>
                      {previewPages.some((t) => t.trim()) && (
                        <details class="mt-3 rounded-lg border border-slate-200 bg-white">
                          <summary class="cursor-pointer px-3 py-2 text-xs font-semibold text-brand-700 hover:bg-slate-50">
                            Preview agreement text here ▾
                          </summary>
                          <div class="max-h-72 overflow-y-auto border-t border-slate-200 p-3 space-y-3">
                            {previewPages.map((txt, idx) => (
                              <div>
                                {previewPages.length > 1 && (
                                  <div class="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                                    Page {idx + 1}
                                  </div>
                                )}
                                <pre class="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-800">{txt}</pre>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                      <label class="mt-3 flex cursor-pointer items-center gap-2.5 text-sm text-slate-700">
                        <input
                          type="checkbox"
                          name={`contract_${d.id}`}
                          value="reviewed"
                          required
                          checked={values.reviewedIds.has(d.id)}
                        />
                        <span>I have reviewed and agree to {d.title}</span>
                      </label>
                    </div>
                  );
                })}

                {rentalDocs.length > 0 && (
                  <div id="rental-contracts" class={`space-y-3 rounded-xl border border-brand-200 bg-brand-50/50 p-4 ${values.vehicle_choice === 'rental' ? '' : 'hidden'}`}>
                    <div>
                      <h3 class="text-sm font-bold text-brand-900">Flyvan Vehicle Rental Agreement</h3>
                      <p class="text-xs text-slate-600">Required when selecting a Flyvan van. Daily rates are listed inside the agreement.</p>
                    </div>
                    {rentalDocs.map((d) => {
                      const previewPages = contractPreviews.get(d.id) ?? [];
                      return (
                        <div class="rounded-lg border border-brand-200 bg-white p-3.5">
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <strong class="text-sm text-slate-900">{d.title}</strong>
                            <div class="flex flex-wrap items-center gap-2">
                              <a
                                href={`/onboard/${rawToken}/contracts/${d.id}/read`}
                                target="_blank"
                                rel="noopener"
                                data-read-contract-modal={String(d.id)}
                                data-contract-title={d.title}
                                data-contract-pdf={`/onboard/${rawToken}/contracts/${d.id}`}
                                data-contract-download={`/onboard/${rawToken}/contracts/${d.id}?download=1`}
                                class="rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700"
                              >
                                Read Agreement
                              </a>
                              <a
                                href={`/onboard/${rawToken}/contracts/${d.id}`}
                                target="_blank"
                                rel="noopener"
                                class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                              >
                                Open PDF
                              </a>
                              <a
                                href={`/onboard/${rawToken}/contracts/${d.id}?download=1`}
                                class="rounded-lg bg-brand-50 px-3 py-1.5 text-xs font-semibold text-brand-700 ring-1 ring-brand-200 hover:bg-brand-100"
                              >
                                Download PDF
                              </a>
                            </div>
                          </div>
                          <template id={`contract-reader-data-${d.id}`}>
                            {previewPages.some((t) => t.trim()) ? (
                              <div class="space-y-4">
                                {previewPages.map((txt, idx) => (
                                  <div class="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
                                    {previewPages.length > 1 && (
                                      <div class="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                                        Page {idx + 1} of {previewPages.length}
                                      </div>
                                    )}
                                    <pre class="whitespace-pre-wrap break-words font-sans text-xs sm:text-sm leading-relaxed text-slate-800">{txt}</pre>
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div class="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
                                This PDF appears to be scanned as an image rather than selectable text. Use Open PDF or Download PDF above to view it on your device.
                              </div>
                            )}
                          </template>
                          {previewPages.some((t) => t.trim()) && (
                            <details class="mt-3 rounded-lg border border-slate-200 bg-slate-50/50">
                              <summary class="cursor-pointer px-3 py-2 text-xs font-semibold text-brand-700 hover:bg-slate-100">
                                Preview agreement text here ▾
                              </summary>
                              <div class="max-h-72 overflow-y-auto border-t border-slate-200 bg-white p-3 space-y-3">
                                {previewPages.map((txt, idx) => (
                                  <div>
                                    {previewPages.length > 1 && (
                                      <div class="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                                        Page {idx + 1}
                                      </div>
                                    )}
                                    <pre class="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-800">{txt}</pre>
                                  </div>
                                ))}
                              </div>
                            </details>
                          )}
                          <label class="mt-3 flex cursor-pointer items-center gap-2.5 text-sm text-slate-700">
                            <input
                              type="checkbox"
                              name={`contract_${d.id}`}
                              value="reviewed"
                              checked={values.reviewedIds.has(d.id)}
                            />
                            <span>I have reviewed and agree to {d.title}</span>
                          </label>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div class="space-y-4 border-t border-slate-200 pt-4">
                  <Field
                    label="Typed Electronic Signature (Exact Legal Name)"
                    hint={`Must match "${values.name}" above.`}
                  >
                    <input
                      name="signature_name"
                      type="text"
                      maxlength={120}
                      autocomplete="name"
                      value={values.signature_name}
                      placeholder={values.name}
                    />
                  </Field>

                  <label class="flex cursor-pointer items-start gap-3 text-sm text-slate-800">
                    <input
                      type="checkbox"
                      name="signature_consent"
                      value="accepted"
                      checked={values.signature_consent}
                      class="mt-1 shrink-0"
                    />
                    <span>{SIGNATURE_CONSENT_TEXT}</span>
                  </label>
                </div>
              </div>
            </Card>
          )}

          <div class="flex justify-end">
            <PrimaryButton label="Submit Onboarding Details" className="w-full sm:w-auto px-6 py-2.5" />
          </div>
        </form>

        {hasContracts && (
          <dialog
            id="contract-reader-dialog"
            class="m-auto w-[calc(100%-1.5rem)] max-w-3xl max-h-[88vh] rounded-2xl border border-slate-200 bg-white p-0 shadow-2xl backdrop:bg-slate-950/65"
          >
            <div class="flex max-h-[88vh] flex-col">
              <div class="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
                <div class="min-w-0">
                  <h2 id="contract-reader-title" class="text-base font-bold text-slate-900">
                    Agreement
                  </h2>
                  <p class="mt-0.5 text-xs text-slate-500">
                    Closing this window keeps all your entered details and attached photos intact.
                  </p>
                </div>
                <button
                  type="button"
                  id="contract-reader-close-top"
                  aria-label="Close agreement reader"
                  class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-100 cursor-pointer"
                >
                  ×
                </button>
              </div>
              <div class="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50/70 px-5 py-2.5">
                <a
                  id="contract-reader-pdf"
                  href="#"
                  target="_blank"
                  rel="noopener"
                  class="inline-flex h-8 items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Open Original PDF
                </a>
                <a
                  id="contract-reader-download"
                  href="#"
                  class="inline-flex h-8 items-center rounded-lg border border-brand-200 bg-brand-50 px-3 text-xs font-semibold text-brand-700 hover:bg-brand-100"
                >
                  Download PDF
                </a>
              </div>
              <div id="contract-reader-body" class="flex-1 overflow-y-auto px-5 py-4" />
              <div class="flex justify-end border-t border-slate-200 bg-slate-50/70 px-5 py-3">
                <button
                  type="button"
                  id="contract-reader-close"
                  class="inline-flex h-10 items-center rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700 cursor-pointer"
                >
                  Close &amp; Return to Form
                </button>
              </div>
            </div>
          </dialog>
        )}
      </div>
    </Layout>
  );
}

async function loadContractPreviews(
  env: Env,
  tokenHash: string,
  contracts: InvitedContractRow[],
): Promise<Map<number, string[]>> {
  const previews = new Map<number, string[]>();
  await Promise.all(
    contracts.map(async (doc) => {
      if (!doc.personalized_r2_key) return;
      try {
        const bytes = await unsealFromR2(
          env.FILES,
          doc.personalized_r2_key,
          `invite-contract/${tokenHash}/${doc.id}`,
          env.DATA_KEY,
        );
        if (!bytes) return;
        previews.set(doc.id, await extractAllPagesLayoutText(bytes));
      } catch {
        // Leave preview empty if extraction fails; Open/Download PDF links remain available
      }
    }),
  );
  return previews;
}

onboardingRoutes.get('/onboard/:token', async (c) => {
  const rawToken = c.req.param('token');
  const invite = await loadValidInvite(c.env.DB, rawToken);
  if (!invite) {
    return c.html(
      <Layout title="Link Expired">
        <Alert message="This onboarding link has expired or has already been used. Ask Flyvan for a new link." />
      </Layout>,
      410,
    );
  }

  const contracts = await loadInvitedContracts(c.env.DB, invite.token_hash);
  if (contracts.length > 0 && !invite.identity_name) {
    return c.redirect(`/onboard/${rawToken}/identity`);
  }

  const previews = await loadContractPreviews(c.env, invite.token_hash, contracts);

  return c.html(
    renderOnboardingForm(
      rawToken,
      invite,
      contracts,
      {
        name: invite.identity_name || invite.driver_name,
        driver_code: invite.identity_code || invite.driver_code || '',
        street: '',
        unit: '',
        city: '',
        province: '',
        postal: '',
        phone: '',
        email: '',
        vehicle_choice: '',
        van_make: '',
        van_model: '',
        van_year: '',
        plate: '',
        work_declaration: false,
        signature_name: '',
        signature_consent: false,
        reviewedIds: new Set(),
      },
      undefined,
      previews,
    ),
  );
});

onboardingRoutes.post('/onboard/:token', async (c) => {
  const rawToken = c.req.param('token');
  const invite = await loadValidInvite(c.env.DB, rawToken);
  if (!invite) {
    return c.html(
      <Layout title="Link Expired">
        <Alert message="This onboarding link has expired or has already been used. Ask Flyvan for a new link." />
      </Layout>,
      410,
    );
  }

  const contracts = await loadInvitedContracts(c.env.DB, invite.token_hash);
  const formData = await c.req.formData();
  const str = (k: string) => {
    const v = formData.get(k);
    return typeof v === 'string' ? v.trim() : '';
  };

  const reviewedIds = new Set<number>();
  for (const doc of contracts) {
    if (str(`contract_${doc.id}`) === 'reviewed') {
      reviewedIds.add(doc.id);
    }
  }

  const values: FormValues = {
    name: str('name'),
    driver_code: str('driver_code'),
    street: str('street'),
    unit: str('unit'),
    city: str('city'),
    province: str('province'),
    postal: str('postal'),
    phone: str('phone'),
    email: str('email'),
    vehicle_choice: str('vehicle_choice'),
    van_make: str('van_make'),
    van_model: str('van_model'),
    van_year: str('van_year'),
    plate: str('plate').toUpperCase(),
    work_declaration: str('work_declaration') === 'accepted',
    signature_name: str('signature_name'),
    signature_consent: str('signature_consent') === 'accepted',
    reviewedIds,
  };

  const fail = async (msg: string, status: 400 | 410 = 400) => {
    const previews = status === 400 ? await loadContractPreviews(c.env, invite.token_hash, contracts) : new Map<number, string[]>();
    return c.html(renderOnboardingForm(rawToken, invite, contracts, values, msg, previews), status);
  };

  const postalResult = canadianPostalSchema.safeParse(values.postal);
  const provResult = provinceSchema.safeParse(values.province);
  const emailResult = emailSchema.safeParse(values.email);
  const rawSin = str('sin');
  const cleanSin = rawSin.replace(/[ -]/g, '');

  if (
    !values.name ||
    values.name.length > 120 ||
    !values.street ||
    values.street.length > 120 ||
    values.unit.length > 16 ||
    !values.city ||
    values.city.length > 60 ||
    !provResult.success ||
    !postalResult.success ||
    !values.phone ||
    values.phone.length > 40 ||
    !emailResult.success ||
    (rawSin && !/^\d{9}$/.test(cleanSin))
  ) {
    return fail('Check your name, Canadian address, phone, email, and optional 9-digit SIN.');
  }

  if (!values.driver_code || values.driver_code.length > 40) {
    return fail('Enter your Driver ID.');
  }

  if (
    contracts.length > 0 &&
    (values.name !== invite.identity_name ||
      values.driver_code !== invite.identity_code ||
      contracts.some((d) => !d.personalized_sha256 || !d.personalized_r2_key))
  ) {
    return fail('Your confirmed contract name or Driver ID changed. Regenerate your contracts before signing.');
  }

  if (!values.work_declaration) {
    return fail('Please acknowledge the work authorization self-declaration.');
  }

  if (!['own', 'rental'].includes(values.vehicle_choice)) {
    return fail('Choose whether you are using your own van or requesting a Flyvan rental.');
  }

  const rentalDocs = contracts.filter((d) => d.kind === 'rental');
  if (values.vehicle_choice === 'rental' && !rentalDocs.length) {
    return fail('Flyvan rental is unavailable on this link. Please ask Flyvan for a new invite.');
  }

  let frontPhoto: ParsedPhoto | null = null;
  let backPhoto: ParsedPhoto | null = null;
  try {
    [frontPhoto, backPhoto] = await Promise.all([
      readValidatedPhoto(formData.get('front')),
      readValidatedPhoto(formData.get('back')),
    ]);
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Upload valid JPEG, PNG, or HEIC licence photos up to 10 MB.');
  }

  if (Boolean(frontPhoto) !== Boolean(backPhoto)) {
    return fail('Please upload both front and back driver’s licence photos together.');
  }

  let registrationPhoto: ParsedPhoto | null = null;
  let validYear: number | null = null;
  if (values.vehicle_choice === 'own') {
    validYear = validYearForVehicle(values.van_year);
    if (
      !values.van_make ||
      values.van_make.length > 60 ||
      !values.van_model ||
      values.van_model.length > 60 ||
      validYear === null ||
      !values.plate ||
      values.plate.length > 15
    ) {
      return fail('Enter your van make, model, 4-digit year, and plate number.');
    }
    try {
      registrationPhoto = await readValidatedPhoto(formData.get('registration'));
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'Upload a valid registration photo up to 10 MB.');
    }
    if (!registrationPhoto) {
      return fail('Upload a registration photo for your van.');
    }
  }

  const applicableContracts = contracts.filter((d) => d.kind !== 'rental' || values.vehicle_choice === 'rental');
  if (applicableContracts.length > 0) {
    const unreviewed = applicableContracts.filter((d) => !values.reviewedIds.has(d.id));
    if (unreviewed.length > 0) {
      return fail(`Tick the review checkbox for: ${unreviewed.map((d) => d.title).join(', ')}.`);
    }
    if (!values.signature_consent) {
      return fail('Tick the electronic signature consent box before submitting.');
    }
    if (!values.signature_name || normalizePersonName(values.signature_name) !== normalizePersonName(values.name)) {
      return fail(`Electronic signature name must match your legal name ("${values.name}").`);
    }
  }

  // Atomically claim the single-use invite token
  const claim = await c.env.DB.prepare(
    'UPDATE invites SET used = 1 WHERE token_hash = ? AND used = 0 AND expires_at > ?',
  )
    .bind(invite.token_hash, Date.now())
    .run();

  if (claim.meta.changes !== 1) {
    return fail('This onboarding link has already been used or expired.', 410);
  }

  try {
    const now = new Date().toISOString();
    const formattedAddress = formatCanadianAddress(
      values.street,
      values.unit,
      values.city,
      provResult.data,
      postalResult.data,
    );
    const sealedSin = cleanSin ? await sealText(cleanSin, String(invite.driver_id), c.env.DATA_KEY) : null;
    const ipDigest = await hashIp(getClientIp(c), c.env.DATA_KEY);

    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare('DELETE FROM submissions WHERE driver_id = ?').bind(invite.driver_id),
      c.env.DB.prepare("DELETE FROM licence_photos WHERE driver_id = ? AND stage = 'pending'").bind(invite.driver_id),
      c.env.DB.prepare("DELETE FROM driver_vehicles WHERE driver_id = ? AND stage = 'pending'").bind(invite.driver_id),
      c.env.DB.prepare(
        `INSERT INTO submissions (driver_id, invite_token_hash, name, driver_code, address, phone, email, sin_encrypted, work_declaration_at, work_declaration_text, submitted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        invite.driver_id,
        invite.token_hash,
        values.name,
        values.driver_code,
        formattedAddress,
        values.phone,
        emailResult.data,
        sealedSin,
        now,
        WORK_DECLARATION_TEXT,
        now,
      ),
    ];

    for (const doc of applicableContracts) {
      let signedKey = doc.personalized_r2_key!;
      let signedSha = doc.personalized_sha256!;
      const unsignedBytes = await unsealFromR2(
        c.env.FILES,
        doc.personalized_r2_key!,
        `invite-contract/${invite.token_hash}/${doc.id}`,
        c.env.DATA_KEY,
      );
      if (unsignedBytes) {
        const stamped = await stampSignatureOnContractPdf(unsignedBytes, values.signature_name, now);
        signedSha = await sha256Hex(stamped);
        signedKey = `invites/${invite.token_hash}/signed-${doc.id}.pdf`;
        await sealToR2(
          c.env.FILES,
          signedKey,
          stamped,
          `invite-contract/${invite.token_hash}/${doc.id}`,
          c.env.DATA_KEY,
          { sha256: signedSha, signer: values.signature_name, signed_at: now },
        );
      }

      statements.push(
        c.env.DB.prepare(
          `INSERT INTO contract_signatures (driver_id, document_id, invite_token_hash, document_sha256, personalized_r2_key, signer_name, signed_at, consent_text, ip_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          invite.driver_id,
          doc.id,
          invite.token_hash,
          signedSha,
          signedKey,
          values.signature_name,
          now,
          SIGNATURE_CONSENT_TEXT,
          ipDigest,
        ),
      );
    }

    if (frontPhoto && backPhoto) {
      for (const [side, file] of [
        ['front', frontPhoto],
        ['back', backPhoto],
      ] as const) {
        const key = `drivers/${invite.driver_id}/licence/pending/${side}-${Date.now()}.${file.format}`;
        await sealToR2(
          c.env.FILES,
          key,
          file.bytes,
          `${invite.driver_id}/licence/${side}`,
          c.env.DATA_KEY,
        );
        statements.push(
          c.env.DB.prepare(
            "INSERT INTO licence_photos (driver_id, stage, side, format, r2_key) VALUES (?, 'pending', ?, ?, ?)",
          ).bind(invite.driver_id, side, file.format, key),
        );
      }
    }

    let regKey: string | null = null;
    if (registrationPhoto) {
      regKey = `drivers/${invite.driver_id}/registration/pending-${Date.now()}.${registrationPhoto.format}`;
      await sealToR2(
        c.env.FILES,
        regKey,
        registrationPhoto.bytes,
        `${invite.driver_id}/registration`,
        c.env.DATA_KEY,
      );
    }

    statements.push(
      c.env.DB.prepare(
        "INSERT INTO driver_vehicles (driver_id, stage, choice, make, model, year, plate, format, r2_key) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
      ).bind(
        invite.driver_id,
        values.vehicle_choice,
        registrationPhoto ? values.van_make : null,
        registrationPhoto ? values.van_model : null,
        registrationPhoto ? validYear : null,
        registrationPhoto ? values.plate : null,
        registrationPhoto?.format ?? null,
        regKey,
      ),
    );

    await c.env.DB.batch(statements);

    await recordAudit({
      db: c.env.DB,
      actorUsername: `driver:${invite.driver_id}`,
      action: 'onboarding_submitted',
      targetType: 'driver',
      targetId: invite.driver_id,
      station: invite.station,
      details: {
        driver_code: values.driver_code,
        vehicle_choice: values.vehicle_choice,
        contracts_signed: applicableContracts.length,
        has_sin: Boolean(cleanSin),
        has_licence_photos: Boolean(frontPhoto),
      },
      ip: getClientIp(c),
      dataKey: c.env.DATA_KEY,
    });
  } catch (err) {
    // Release invite lock on failure before completion
    await c.env.DB.prepare('UPDATE invites SET used = 0 WHERE token_hash = ?').bind(invite.token_hash).run();
    throw err;
  }

  return c.redirect('/submitted');
});
