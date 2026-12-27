import { Hono } from 'hono';
import {
  CONTRACT_OUTCOMES,
  DRIVER_STATUSES,
  INSURANCE_CHOICES,
  INVITE_TTL_MS,
  STATIONS,
  formatTorontoTimestamp,
  type Station,
} from '../lib/constants';
import { randomToken, sealToR2, sha256Hex, unsealFromR2, unsealText } from '../lib/crypto';
import { emailSchema } from '../lib/validation';
import { checkRateLimit, getClientIp, stationAllowed, verifyUserPassword, type AppVariables, type AuthUser } from '../services/auth';
import { recordAudit } from '../services/audit';
import { sendOnboardingInviteEmail, sendSignedContractsEmail } from '../services/email';
import { syncDriverOwnVanName } from '../services/own-vans';
import { extractAllPagesLayoutText, needsPdfCompatRewrite, rewritePdfClassicXref, stampCompanyApprovalOnContractPdf } from '../services/pdf';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, DataTable, Field, PrimaryButton, SecondaryButton } from '../views/ui';

export const driverRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface DriverRow {
  id: number;
  name: string;
  driver_code: string;
  station: Station;
  status: string;
  address: string;
  phone: string;
  email: string;
  contract: string;
  insurance: string;
  sin_encrypted: string | null;
  work_declaration_at: string | null;
  work_declaration_text: string | null;
  contracts_emailed_at: string | null;
}

interface SubmissionRow {
  id: number;
  driver_id: number;
  invite_token_hash: string;
  name: string;
  driver_code: string;
  address: string;
  phone: string;
  email: string;
  sin_encrypted: string | null;
  work_declaration_at: string;
  work_declaration_text: string;
  submitted_at: string;
}

interface VehicleRow {
  driver_id: number;
  stage: string;
  choice: 'own' | 'rental';
  make: string | null;
  model: string | null;
  year: number | null;
  plate: string | null;
  format: string | null;
  r2_key: string | null;
  van_name: string | null;
}

interface LicenceRow {
  driver_id: number;
  stage: string;
  side: 'front' | 'back';
  format: string;
  r2_key: string;
}

interface SignatureRow {
  id: number;
  driver_id: number;
  document_id: number;
  invite_token_hash: string;
  document_sha256: string;
  personalized_r2_key: string;
  signer_name: string;
  signed_at: string;
  consent_text: string;
  title: string;
}

interface ActiveContractRow {
  id: number;
  title: string;
  kind: 'general' | 'rental';
  uploaded_at?: string;
}

interface DriverDetailsBundle {
  submission: SubmissionRow | null;
  approvedVehicle: VehicleRow | null;
  pendingVehicle: VehicleRow | null;
  approvedPhotos: LicenceRow[];
  pendingPhotos: LicenceRow[];
  signatures: SignatureRow[];
}

async function loadDriverBundles(
  db: D1Database,
  user: AuthUser,
  driverIds: number[],
): Promise<Map<number, DriverDetailsBundle>> {
  const result = new Map<number, DriverDetailsBundle>();
  if (driverIds.length === 0) return result;

  const [submissionsRes, vehiclesRes, photosRes, signaturesRes] = await db.batch([
    user.isAdmin
      ? db.prepare('SELECT * FROM submissions')
      : db.prepare('SELECT s.* FROM submissions s JOIN drivers d ON d.id = s.driver_id WHERE d.station = ?').bind(user.station),
    user.isAdmin
      ? db.prepare('SELECT * FROM driver_vehicles')
      : db.prepare('SELECT dv.* FROM driver_vehicles dv JOIN drivers d ON d.id = dv.driver_id WHERE d.station = ?').bind(user.station),
    user.isAdmin
      ? db.prepare('SELECT * FROM licence_photos ORDER BY side DESC')
      : db.prepare('SELECT lp.* FROM licence_photos lp JOIN drivers d ON d.id = lp.driver_id WHERE d.station = ? ORDER BY lp.side DESC').bind(user.station),
    user.isAdmin
      ? db.prepare(
          `SELECT cs.*, cd.title
           FROM contract_signatures cs
           JOIN contract_documents cd ON cd.id = cs.document_id
           ORDER BY cs.signed_at DESC, cs.id DESC`,
        )
      : db.prepare(
          `SELECT cs.*, cd.title
           FROM contract_signatures cs
           JOIN contract_documents cd ON cd.id = cs.document_id
           JOIN drivers d ON d.id = cs.driver_id
           WHERE d.station = ?
           ORDER BY cs.signed_at DESC, cs.id DESC`,
        ).bind(user.station),
  ]);

  const submissionRows = submissionsRes.results as SubmissionRow[];
  const vehicleRows = vehiclesRes.results as VehicleRow[];
  const photoRows = photosRes.results as LicenceRow[];
  const signatureRows = signaturesRes.results as SignatureRow[];

  const wanted = new Set(driverIds);
  for (const id of driverIds) {
    result.set(id, {
      submission: null,
      approvedVehicle: null,
      pendingVehicle: null,
      approvedPhotos: [],
      pendingPhotos: [],
      signatures: [],
    });
  }

  for (const s of submissionRows) {
    if (!wanted.has(s.driver_id)) continue;
    result.get(s.driver_id)!.submission = s;
  }
  for (const v of vehicleRows) {
    if (!wanted.has(v.driver_id)) continue;
    const bundle = result.get(v.driver_id)!;
    if (v.stage === 'approved') bundle.approvedVehicle = v;
    else if (v.stage === 'pending') bundle.pendingVehicle = v;
  }
  for (const p of photoRows) {
    if (!wanted.has(p.driver_id)) continue;
    const bundle = result.get(p.driver_id)!;
    if (p.stage === 'approved') bundle.approvedPhotos.push(p);
    else if (p.stage === 'pending') bundle.pendingPhotos.push(p);
  }
  for (const sig of signatureRows) {
    if (!wanted.has(sig.driver_id)) continue;
    result.get(sig.driver_id)!.signatures.push(sig);
  }

  return result;
}

function computeMissingFields(d: DriverRow, bundle: DriverDetailsBundle): string[] {
  const missing: string[] = [];
  if (!d.driver_code) missing.push('Driver ID');
  if (!d.address) missing.push('Address');
  if (!d.email) missing.push('Email');
  if (!d.phone) missing.push('Phone');
  if (!d.sin_encrypted) missing.push('SIN');
  if (!d.work_declaration_at) missing.push('Work declaration');
  if (d.contract !== 'Yes') missing.push('Signed contract');
  if (d.insurance !== 'Added') missing.push('Insurance');
  for (const side of ['front', 'back'] as const) {
    if (!bundle.approvedPhotos.some((p) => p.side === side)) {
      missing.push(`Licence ${side}`);
    }
  }
  if (!bundle.approvedVehicle) {
    missing.push('Vehicle choice');
  } else if (bundle.approvedVehicle.choice === 'own' && !bundle.approvedVehicle.r2_key) {
    missing.push('Registration');
  }
  return missing;
}

function DriverExpandedPanel({
  d,
  bundle,
  user,
  generalContracts,
  rentalContract,
  inlineError,
  inlineSuccess,
  contractsOpen = false,
}: {
  d: DriverRow;
  bundle: DriverDetailsBundle;
  user: AuthUser;
  generalContracts: ActiveContractRow[];
  rentalContract: ActiveContractRow | null;
  inlineError?: string;
  inlineSuccess?: string;
  contractsOpen?: boolean;
}) {
  const prefix = `/drivers/${d.id}`;
  const pending = bundle.submission;
  const showTopInline = !contractsOpen || bundle.signatures.length === 0;

  return (
    <div class="space-y-5 border-t border-slate-200 bg-slate-50/60 p-4 sm:p-5">
      {showTopInline && inlineError && <Alert message={inlineError} tone="error" />}
      {showTopInline && inlineSuccess && <Alert message={inlineSuccess} tone="success" />}
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2 text-sm">
          <Badge text={d.station} tone="purple" />
          <Badge text={d.status} tone={d.status === 'Active' ? 'green' : d.status === 'Quit' ? 'red' : 'amber'} />
          <span class="text-slate-700">
            SIN:{' '}
            <strong>
              {d.sin_encrypted
                ? 'received and encrypted'
                : pending?.sin_encrypted
                  ? 'submitted, awaiting review'
                  : 'not on file'}
            </strong>
          </span>
        </div>
        {d.sin_encrypted && user.isAdmin && (
          <a
            href={`${prefix}/sin`}
            class="rounded-lg border border-brand-300 bg-white px-3 py-1.5 text-xs font-semibold text-brand-700 hover:bg-brand-50"
          >
            View SIN with Password
          </a>
        )}
      </div>

      {bundle.approvedPhotos.length > 0 ? (
        <div>
          <h4 class="mb-2 text-xs font-bold uppercase tracking-wider text-slate-600">Approved Licence Photos</h4>
          <div class="grid gap-3 sm:grid-cols-2 md:max-w-lg">
            {bundle.approvedPhotos.map((p) => (
              <div class="rounded-xl border border-slate-200 bg-white p-3">
                <div class="text-xs font-bold uppercase text-slate-700">Licence {p.side}</div>
                {p.format === 'heic' ? (
                  <>
                    <a href={`${prefix}/licence/approved/${p.side}?preview=1`} target="_blank" rel="noopener" data-heic-open="1" class="block">
                      <img
                        loading="lazy"
                        decoding="async"
                        data-heic-preview
                        alt={`Driver licence ${p.side}`}
                        src={`${prefix}/licence/approved/${p.side}?preview=1`}
                        class="mt-2 h-36 w-full rounded-lg bg-slate-100 object-contain"
                      />
                    </a>
                    <p data-heic-fallback class="hidden mt-2 text-xs text-slate-500">
                      Converting HEIC preview to JPEG...
                    </p>
                  </>
                ) : (
                  <img
                    loading="lazy"
                    decoding="async"
                    alt={`Driver licence ${p.side}`}
                    src={`${prefix}/licence/approved/${p.side}?preview=1`}
                    class="mt-2 h-36 w-full rounded-lg bg-slate-100 object-contain"
                  />
                )}
                <a
                  href={`${prefix}/licence/approved/${p.side}`}
                  class="mt-2 inline-block text-xs font-semibold text-brand-700 hover:underline"
                >
                  Download photo
                </a>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <p class="text-xs text-slate-500">Driver licence photos: not on file.</p>
      )}

      {bundle.approvedVehicle ? (
        <div class="rounded-xl border border-slate-200 bg-white p-3 text-sm">
          {bundle.approvedVehicle.choice === 'rental' ? (
            <div class="flex flex-wrap items-center justify-between gap-2">
              <strong>Approved Vehicle Preference: Flyvan rental requested</strong>
              {d.status !== 'Quit' && (
                <a
                  href={`/fleet#add-driver-van-${d.id}`}
                  class="inline-flex items-center rounded-lg border border-brand-200 bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-700 hover:bg-brand-100"
                >
                  + Add Driver Van on Fleet →
                </a>
              )}
            </div>
          ) : (
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="flex flex-wrap items-center gap-1.5">
                <strong>Driver&apos;s Own Van:</strong>
                {bundle.approvedVehicle.van_name && (
                  <Badge text={bundle.approvedVehicle.van_name} tone="purple" />
                )}
                <span>
                  {[bundle.approvedVehicle.year, bundle.approvedVehicle.make, bundle.approvedVehicle.model]
                    .filter(Boolean)
                    .join(' ')}{' '}
                  · Plate <span class="font-mono font-semibold">{bundle.approvedVehicle.plate}</span>
                </span>
              </span>
              {d.status !== 'Quit' && (
                <a
                  href={`/fleet#owned-${d.id}`}
                  class="inline-flex items-center rounded-lg border border-brand-200 bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-700 hover:bg-brand-100"
                >
                  View in Fleet →
                </a>
              )}
              {bundle.approvedVehicle.r2_key && (
                <div class="mt-3 flex flex-wrap items-center gap-3">
                  {bundle.approvedVehicle.format === 'heic' ? (
                    <>
                      <img
                        loading="lazy"
                        decoding="async"
                        data-heic-preview
                        alt={`${d.name} vehicle registration`}
                        src={`${prefix}/registration/approved?preview=1`}
                        class="max-h-56 w-auto rounded-lg border border-slate-200 bg-slate-100 object-contain"
                      />
                      <span data-heic-fallback class="hidden text-xs text-slate-500">
                        Converting HEIC preview to JPEG...
                      </span>
                    </>
                  ) : (
                    <img
                      loading="lazy"
                      decoding="async"
                      alt={`${d.name} vehicle registration`}
                      src={`${prefix}/registration/approved?preview=1`}
                      class="max-h-56 w-auto rounded-lg border border-slate-200 bg-slate-100 object-contain"
                    />
                  )}
                  <div class="flex flex-wrap gap-2">
                    <a
                      href={`${prefix}/registration/approved?preview=1`}
                      target="_blank"
                      rel="noopener"
                      data-heic-open={bundle.approvedVehicle.format === 'heic' ? '1' : undefined}
                      class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Open Image
                    </a>
                    <a
                      href={`${prefix}/registration/approved`}
                      class="rounded-lg border border-brand-200 bg-brand-50 px-3 py-1.5 text-xs font-semibold text-brand-700 hover:bg-brand-100"
                    >
                      Download Registration Photo
                    </a>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        d.status !== 'Quit' && (
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3 text-sm">
            <span class="text-xs text-slate-500">No personal vehicle on file.</span>
            <a
              href={`/fleet#add-driver-van-${d.id}`}
              class="inline-flex items-center rounded-lg border border-brand-200 bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-700 hover:bg-brand-100"
            >
              + Add Driver Van on Fleet →
            </a>
          </div>
        )
      )}

      <div class="rounded-xl border border-slate-200 bg-white p-3 text-sm">
        {d.work_declaration_at ? (
          <div>
            <strong>Work authorization self-declaration acknowledged</strong> · {formatTorontoTimestamp(d.work_declaration_at)}
            <p class="mt-1 text-xs text-slate-600">{d.work_declaration_text}</p>
          </div>
        ) : (
          <span class="text-slate-500">Work authorization self-declaration: not on file.</span>
        )}
      </div>

      {bundle.signatures.length > 0 ? (
        <details open={contractsOpen} class="rounded-xl border border-slate-200 bg-white p-3">
          <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-sm font-bold text-slate-900">
            <span>Signed Documents ({bundle.signatures.length})</span>
            {d.contracts_emailed_at ? (
              <Badge text={`Emailed ${formatTorontoTimestamp(d.contracts_emailed_at)}`} tone="green" />
            ) : (
              <Badge text="Not emailed yet" tone="amber" />
            )}
          </summary>
          <div class="mt-3 space-y-2">
            {contractsOpen && inlineError && <Alert message={inlineError} tone="error" />}
            {contractsOpen && inlineSuccess && <Alert message={inlineSuccess} tone="success" />}
            {bundle.signatures.map((s) => (
              <div class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 text-xs">
                <div>
                  <strong class="text-slate-900">{s.title}</strong> · Signed by {s.signer_name} ·{' '}
                  {formatTorontoTimestamp(s.signed_at)}
                </div>
                <a href={`${prefix}/contracts/${s.id}`} class="font-semibold text-brand-700 hover:underline">
                  View Signing Record &amp; PDF
                </a>
              </div>
            ))}
            {d.email && (
              <div class="border-t border-slate-100 pt-3">
                <form method="post" action={`${prefix}/contracts/email`}>
                  <button
                    type="submit"
                    class="inline-flex h-8 items-center rounded-lg border border-brand-200 bg-brand-50 px-3 text-xs font-semibold text-brand-700 hover:bg-brand-100 cursor-pointer"
                  >
                    Email Signed Contracts to {d.email}
                  </button>
                </form>
              </div>
            )}
          </div>
        </details>
      ) : (
        <p class="text-xs text-slate-500">Signed documents: none</p>
      )}

      {pending ? (
        <div class="space-y-4 rounded-xl border-2 border-amber-300 bg-amber-50/70 p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-base font-bold text-amber-950">Pending Onboarding Submission</h3>
            <Badge text="Awaiting Review" tone="amber" />
          </div>

          <DataTable
            headers={['Name', 'Driver ID', 'Address', 'Phone', 'Email', 'SIN']}
            rows={[
              [
                pending.name || d.name,
                pending.driver_code || '—',
                pending.address,
                pending.phone,
                pending.email,
                pending.sin_encrypted ? 'Received · encrypted' : 'No SIN submitted',
              ],
            ]}
          />

          <div class="text-xs text-slate-700">
            <strong>Work declaration acknowledged:</strong> {formatTorontoTimestamp(pending.work_declaration_at)}
          </div>

          {bundle.pendingVehicle && (
            <div class="rounded-lg border border-amber-200 bg-white p-3 text-sm">
              {bundle.pendingVehicle.choice === 'rental' ? (
                <strong>Requested Vehicle: Flyvan rental</strong>
              ) : (
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <strong>Own Van Submitted:</strong>{' '}
                    {[bundle.pendingVehicle.year, bundle.pendingVehicle.make, bundle.pendingVehicle.model]
                      .filter(Boolean)
                      .join(' ')}{' '}
                    · Plate {bundle.pendingVehicle.plate}
                  </span>
                  {bundle.pendingVehicle.r2_key && (
                    <div class="mt-3 flex flex-wrap items-center gap-3">
                      {bundle.pendingVehicle.format === 'heic' ? (
                        <>
                          <img
                            loading="lazy"
                            decoding="async"
                            data-heic-preview
                            alt={`${d.name} pending vehicle registration`}
                            src={`${prefix}/registration/pending?preview=1`}
                            class="max-h-48 w-auto rounded-lg border border-amber-200 bg-slate-100 object-contain"
                          />
                          <span data-heic-fallback class="hidden text-xs text-slate-500">
                            Converting HEIC preview to JPEG...
                          </span>
                        </>
                      ) : (
                        <img
                          loading="lazy"
                          decoding="async"
                          alt={`${d.name} pending vehicle registration`}
                          src={`${prefix}/registration/pending?preview=1`}
                          class="max-h-48 w-auto rounded-lg border border-amber-200 bg-slate-100 object-contain"
                        />
                      )}
                      <div class="flex flex-wrap gap-2">
                        <a
                          href={`${prefix}/registration/pending?preview=1`}
                          target="_blank"
                          rel="noopener"
                          data-heic-open={bundle.pendingVehicle.format === 'heic' ? '1' : undefined}
                          class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          Open Image
                        </a>
                        <a
                          href={`${prefix}/registration/pending`}
                          class="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
                        >
                          Download Pending Registration
                        </a>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {bundle.pendingPhotos.length > 0 && (
            <div class="grid gap-3 sm:grid-cols-2 md:max-w-lg">
              {bundle.pendingPhotos.map((p) => (
                <div class="rounded-lg border border-amber-200 bg-white p-3">
                  <div class="text-xs font-bold uppercase text-slate-700">Pending Licence {p.side}</div>
                  {p.format === 'heic' ? (
                    <>
                      <a href={`${prefix}/licence/pending/${p.side}?preview=1`} target="_blank" rel="noopener" data-heic-open="1" class="block">
                        <img
                          loading="lazy"
                          decoding="async"
                          data-heic-preview
                          alt={`Pending licence ${p.side}`}
                          src={`${prefix}/licence/pending/${p.side}?preview=1`}
                          class="mt-2 h-32 w-full rounded bg-slate-100 object-contain"
                        />
                      </a>
                      <p data-heic-fallback class="hidden mt-2 text-xs text-slate-500">
                        Converting HEIC preview to JPEG...
                      </p>
                    </>
                  ) : (
                    <img
                      loading="lazy"
                      decoding="async"
                      alt={`Pending licence ${p.side}`}
                      src={`${prefix}/licence/pending/${p.side}?preview=1`}
                      class="mt-2 h-32 w-full rounded bg-slate-100 object-contain"
                    />
                  )}
                  <a
                    href={`${prefix}/licence/pending/${p.side}`}
                    class="mt-2 inline-block text-xs font-semibold text-brand-700 hover:underline"
                  >
                    Download Pending {p.side}
                  </a>
                </div>
              ))}
            </div>
          )}

          <div class="flex flex-wrap gap-3">
            <form method="post" action={`${prefix}/approve`}>
              <PrimaryButton label="Approve & Apply Update" />
            </form>
            <form method="post" action={`${prefix}/reject`}>
              <button
                type="submit"
                class="rounded-lg border border-rose-300 bg-white px-4 py-2 text-sm font-semibold text-rose-700 hover:bg-rose-50 cursor-pointer"
              >
                Reject Submission
              </button>
            </form>
          </div>
        </div>
      ) : (
        <div class="rounded-xl border border-brand-200 bg-white p-4">
          <h3 class="text-sm font-bold text-slate-900">Send Onboarding &amp; Contracts Link (Valid 24 Hours)</h3>
          <p class="mt-1 text-xs text-slate-600">
            Select driver contracts to sign.{' '}
            {rentalContract
              ? `Vehicle rental agreement ("${rentalContract.title}") is attached automatically and shown only if the driver chooses a Flyvan van.`
              : 'No active vehicle rental agreement uploaded; drivers cannot choose a Flyvan van until an admin uploads one.'}
          </p>
          <form method="post" action={`${prefix}/invite`} class="mt-3 space-y-3">
            {generalContracts.length > 0 ? (
              <div class="flex flex-wrap gap-3">
                {generalContracts.map((cDoc) => (
                  <label class="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50">
                    <input type="checkbox" name={`contract_${cDoc.id}`} value="yes" />
                    <span>
                      {cDoc.title}
                      {cDoc.uploaded_at && (
                        <span class="ml-1.5 text-xs text-slate-500">· {formatTorontoTimestamp(cDoc.uploaded_at)}</span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            ) : (
              <p class="text-xs text-amber-700">
                No active driver contracts uploaded yet.{' '}
                {user.isAdmin ? (
                  <a href="/contracts" class="font-semibold underline">
                    Upload contracts
                  </a>
                ) : (
                  'Ask an admin to upload approved contracts.'
                )}
              </p>
            )}
            <PrimaryButton label="Generate Driver Link" />
          </form>
        </div>
      )}

      <details class="rounded-xl border border-slate-200 bg-white p-4">
        <summary class="cursor-pointer text-sm font-bold text-slate-900">Edit Driver</summary>
        <form method="post" action={prefix} class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Name" required>
            <input name="name" type="text" required maxlength={120} value={d.name} />
          </Field>
          <Field label="Driver ID">
            <input name="driver_code" type="text" maxlength={40} value={d.driver_code} />
          </Field>
          <Field label="Station">
            <select name="station">
              {(user.isAdmin ? STATIONS : [user.station!]).map((s) => (
                <option value={s} selected={d.station === s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Status">
            <select name="status">
              {DRIVER_STATUSES.map((s) => (
                <option value={s} selected={d.status === s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Phone">
            <input name="phone" type="text" maxlength={40} value={d.phone} />
          </Field>
          <Field label="Email">
            <input name="email" type="email" maxlength={160} value={d.email} />
          </Field>
          <Field label="Contract">
            <select name="contract">
              {CONTRACT_OUTCOMES.map((o) => (
                <option value={o} selected={d.contract === o}>
                  {o}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Insurance">
            <select name="insurance">
              {INSURANCE_CHOICES.map((ins) => (
                <option value={ins} selected={d.insurance === ins}>
                  {ins}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Address" className="sm:col-span-2 lg:col-span-4">
            <textarea name="address" rows={2} maxlength={240}>
              {d.address}
            </textarea>
          </Field>
          <div class="sm:col-span-2 lg:col-span-4">
            <PrimaryButton label="Save Driver" />
          </div>
        </form>

        {user.isAdmin && (
          <div class="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-rose-200 pt-4">
            <div class="text-xs text-slate-600">
              <strong class="text-rose-700">Delete Driver:</strong> Permanently removes drivers who never worked routes or received invoices (and purges their uploaded documents &amp; SIN).
            </div>
            <form
              method="post"
              action={`${prefix}/delete`}
              data-confirm-title={`Delete ${d.name}?`}
              data-confirm-body={`Are you sure you want to permanently delete "${d.name}"${d.driver_code ? ` (${d.driver_code})` : ''}? This removes their profile, onboarding submissions, licence and registration photos, SIN, and signed contracts. Drivers with route or invoice history cannot be deleted — mark them Quit or Inactive instead.`}
              data-confirm-label="Yes, Delete Driver"
            >
              <button
                type="submit"
                class="inline-flex h-9 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-rose-300 bg-rose-50 px-3.5 text-xs font-semibold text-rose-700 transition hover:bg-rose-100 cursor-pointer"
              >
                Delete Driver
              </button>
            </form>
          </div>
        )}
      </details>
    </div>
  );
}

driverRoutes.get('/api/onboarding-count', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ error: 'Unauthorized' }, 401);

  const row = user.isAdmin
    ? await c.env.DB.prepare(
        'SELECT COUNT(*) AS count, MAX(id) AS max_id, MAX(submitted_at) AS submitted FROM submissions',
      ).first<{ count: number; max_id: number | null; submitted: string | null }>()
    : await c.env.DB.prepare(
        `SELECT COUNT(*) AS count, MAX(s.id) AS max_id, MAX(s.submitted_at) AS submitted
         FROM submissions s
         JOIN drivers d ON d.id = s.driver_id
         WHERE d.station = ?`,
      )
        .bind(user.station)
        .first<{ count: number; max_id: number | null; submitted: string | null }>();

  const count = Number(row?.count ?? 0);
  const key = row?.max_id ? `${row.max_id}-${row.submitted ?? ''}` : '';
  return c.json({ count, key });
});

driverRoutes.get('/drivers', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const stationParam = c.req.query('station') ?? '';
  const stationFilter =
    user.isAdmin && STATIONS.includes(stationParam as Station)
      ? stationParam
      : user.isAdmin
        ? 'All'
        : user.station!;
  const statusParam = c.req.query('status') ?? '';
  const statusFilter = DRIVER_STATUSES.includes(statusParam as (typeof DRIVER_STATUSES)[number])
    ? statusParam
    : 'All';
  const search = (c.req.query('q') ?? '').trim().slice(0, 80).toLowerCase();

  const [
    allDriversRes,
    generalContractsRes,
    rentalDocRes,
    submissionsRes,
    vehiclesRes,
    photosRes,
    signaturesRes,
  ] = await c.env.DB.batch([
    user.isAdmin
      ? c.env.DB.prepare('SELECT * FROM drivers ORDER BY station, name')
      : c.env.DB.prepare('SELECT * FROM drivers WHERE station = ? ORDER BY name').bind(user.station),
    c.env.DB.prepare("SELECT id, title, kind, uploaded_at FROM contract_documents WHERE active = 1 AND kind = 'general' ORDER BY id DESC"),
    c.env.DB.prepare("SELECT id, title, kind, uploaded_at FROM contract_documents WHERE active = 1 AND kind = 'rental' ORDER BY id DESC LIMIT 1"),
    user.isAdmin
      ? c.env.DB.prepare('SELECT * FROM submissions')
      : c.env.DB.prepare('SELECT s.* FROM submissions s JOIN drivers d ON d.id = s.driver_id WHERE d.station = ?').bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare('SELECT * FROM driver_vehicles')
      : c.env.DB.prepare('SELECT dv.* FROM driver_vehicles dv JOIN drivers d ON d.id = dv.driver_id WHERE d.station = ?').bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare('SELECT * FROM licence_photos ORDER BY side DESC')
      : c.env.DB.prepare('SELECT lp.* FROM licence_photos lp JOIN drivers d ON d.id = lp.driver_id WHERE d.station = ? ORDER BY lp.side DESC').bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT cs.*, cd.title
           FROM contract_signatures cs
           JOIN contract_documents cd ON cd.id = cs.document_id
           ORDER BY cs.signed_at DESC, cs.id DESC`,
        )
      : c.env.DB.prepare(
          `SELECT cs.*, cd.title
           FROM contract_signatures cs
           JOIN contract_documents cd ON cd.id = cs.document_id
           JOIN drivers d ON d.id = cs.driver_id
           WHERE d.station = ?
           ORDER BY cs.signed_at DESC, cs.id DESC`,
        ).bind(user.station),
  ]);

  const allDrivers = allDriversRes.results as DriverRow[];
  const generalContracts = generalContractsRes.results as ActiveContractRow[];
  const rentalDoc = (rentalDocRes.results[0] as ActiveContractRow | undefined) ?? null;
  const submissionRows = submissionsRes.results as SubmissionRow[];
  const vehicleRows = vehiclesRes.results as VehicleRow[];
  const photoRows = photosRes.results as LicenceRow[];
  const signatureRows = signaturesRes.results as SignatureRow[];

  const filtered = allDrivers.filter(
    (d) =>
      (stationFilter === 'All' || d.station === stationFilter) &&
      (statusFilter === 'All' || d.status === statusFilter) &&
      (!search ||
        [d.name, d.driver_code, d.address, d.email, d.phone].some((v) =>
          String(v ?? '').toLowerCase().includes(search),
        )),
  );

  const subByDriver = new Map<number, SubmissionRow>();
  for (const s of submissionRows) subByDriver.set(s.driver_id, s);

  const approvedVehicleByDriver = new Map<number, VehicleRow>();
  const pendingVehicleByDriver = new Map<number, VehicleRow>();
  for (const v of vehicleRows) {
    if (v.stage === 'approved') approvedVehicleByDriver.set(v.driver_id, v);
    else if (v.stage === 'pending') pendingVehicleByDriver.set(v.driver_id, v);
  }

  const approvedPhotosByDriver = new Map<number, LicenceRow[]>();
  const pendingPhotosByDriver = new Map<number, LicenceRow[]>();
  for (const p of photoRows) {
    const map = p.stage === 'approved' ? approvedPhotosByDriver : pendingPhotosByDriver;
    let list = map.get(p.driver_id);
    if (!list) {
      list = [];
      map.set(p.driver_id, list);
    }
    list.push(p);
  }

  const sigsByDriver = new Map<number, SignatureRow[]>();
  for (const sig of signatureRows) {
    let list = sigsByDriver.get(sig.driver_id);
    if (!list) {
      list = [];
      sigsByDriver.set(sig.driver_id, list);
    }
    list.push(sig);
  }

  const bundles: DriverDetailsBundle[] = filtered.map((d) => ({
    submission: subByDriver.get(d.id) ?? null,
    approvedVehicle: approvedVehicleByDriver.get(d.id) ?? null,
    pendingVehicle: pendingVehicleByDriver.get(d.id) ?? null,
    approvedPhotos: approvedPhotosByDriver.get(d.id) ?? [],
    pendingPhotos: pendingPhotosByDriver.get(d.id) ?? [],
    signatures: sigsByDriver.get(d.id) ?? [],
  }));
  const error = c.req.query('error');
  const success = c.req.query('success');
  const focusedDriverId = Number(c.req.query('driver')) || 0;
  const openContracts = c.req.query('contracts') === '1';

  return c.html(
    <Layout
      title="Driver Directory"
      subtitle="Search drivers, expand profiles to review documents, and send onboarding invites."
      user={user}
      activePath="/drivers"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <Card>
        <form method="get" action="/drivers" class="flex flex-wrap items-end gap-3">
          <Field label="Search Drivers" className="min-w-[220px] flex-1">
            <input
              name="q"
              type="search"
              value={search}
              data-driver-search
              placeholder="Name, Driver ID, phone, or email (filters instantly)"
            />
          </Field>
          {user.isAdmin && (
            <Field label="Station" className="w-full sm:w-36">
              <select name="station">
                <option value="All" selected={stationFilter === 'All'}>All</option>
                {STATIONS.map((s) => (
                  <option value={s} selected={stationFilter === s}>{s}</option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Status" className="w-full sm:w-36">
            <select name="status">
              <option value="All" selected={statusFilter === 'All'}>All</option>
              {DRIVER_STATUSES.map((s) => (
                <option value={s} selected={statusFilter === s}>{s}</option>
              ))}
            </select>
          </Field>
          <PrimaryButton label="Search" />
          <SecondaryButton label="Add Driver" href="/onboarding" />
        </form>
        <div class="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick driver filters">
          {[
            ['all', 'All'],
            ['pending', 'Pending Review'],
            ['missing', 'Missing Docs'],
            ['active', 'Active'],
            ['onboarding', 'Onboarding'],
          ].map(([key, label]) => (
            <button
              type="button"
              data-driver-chip={key}
              aria-pressed={key === 'all' ? 'true' : 'false'}
              class={`rounded-full border px-3 py-1 text-xs font-semibold transition cursor-pointer ${
                key === 'all'
                  ? 'border-brand-300 bg-brand-50 text-brand-700'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <p class="mt-3 text-xs text-slate-500">
          Showing <span data-driver-count>{filtered.length}</span> driver{filtered.length === 1 ? '' : 's'}. Click any row to expand documents, onboarding links, and edit controls.
        </p>
      </Card>

      <div class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        <div class="hidden gap-3 bg-brand-600 px-4 py-3 text-xs font-bold uppercase tracking-wider text-white xl:grid xl:grid-cols-[minmax(72px,0.65fr)_minmax(160px,1.4fr)_minmax(160px,1.55fr)_116px_348px] xl:items-center">
          <button type="button" data-driver-sort="id" class="inline-flex items-center gap-1 text-left uppercase tracking-wider hover:text-brand-100 cursor-pointer">
            <span>ID</span>
            <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-75">⇅</span>
          </button>
          <button type="button" data-driver-sort="name" class="inline-flex items-center gap-1 text-left uppercase tracking-wider hover:text-brand-100 cursor-pointer">
            <span>Name</span>
            <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-75">⇅</span>
          </button>
          <button type="button" data-driver-sort="address" class="inline-flex items-center gap-1 text-left uppercase tracking-wider hover:text-brand-100 cursor-pointer">
            <span>Address</span>
            <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-75">⇅</span>
          </button>
          <button type="button" data-driver-sort="contract" class="inline-flex items-center gap-1 text-left uppercase tracking-wider hover:text-brand-100 cursor-pointer">
            <span>Contract</span>
            <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-75">⇅</span>
          </button>
          <div class="grid grid-cols-[122px_116px_94px] items-center gap-2">
            <button type="button" data-driver-sort="status" class="inline-flex items-center gap-1 text-left uppercase tracking-wider hover:text-brand-100 cursor-pointer">
              <span>Status</span>
              <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-75">⇅</span>
            </button>
            <button type="button" data-driver-sort="insurance" class="inline-flex items-center gap-1 text-left uppercase tracking-wider hover:text-brand-100 cursor-pointer">
              <span>Insurance</span>
              <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-75">⇅</span>
            </button>
            <span class="text-right">Details</span>
          </div>
        </div>

        <div data-driver-list>
          {filtered.length === 0 ? (
            <div class="p-6 text-center text-sm text-slate-500">No drivers match your filters.</div>
          ) : (
            filtered.map((d, idx) => {
              const bundle = bundles[idx];
              const missing = computeMissingFields(d, bundle);
              const hasPending = Boolean(bundle.submission);
              const contractLabel = d.contract === 'Yes' ? 'Yes' : 'No';
              const searchBlob = [d.name, d.driver_code, d.address, d.email, d.phone, d.station, d.status]
                .map((v) => String(v ?? '').toLowerCase())
                .join(' ');
              const borderTone = hasPending
                ? 'border-l-4 border-l-amber-500 bg-amber-50/40'
                : missing.length
                  ? 'border-l-4 border-l-rose-400 bg-rose-50/25'
                  : 'border-l-4 border-l-emerald-500 bg-emerald-50/25';

              const statusNote = hasPending
                ? `Submitted · awaiting review · SIN ${bundle.submission?.sin_encrypted || d.sin_encrypted ? 'received (masked)' : 'not submitted'}`
                : missing.length
                  ? `Missing: ${missing.join(', ')}`
                  : 'Profile complete';

              const statusToneClass =
                d.status === 'Active'
                  ? 'pill-select-green'
                  : d.status === 'Onboarding'
                    ? 'pill-select-amber'
                    : d.status === 'Quit'
                      ? 'pill-select-red'
                      : 'pill-select-slate';

              const isFocused = focusedDriverId === d.id;

              return (
                <div
                  data-driver-row
                  data-search={searchBlob}
                  data-status={d.status.toLowerCase()}
                  data-pending={hasPending ? '1' : '0'}
                  data-missing={missing.length > 0 ? '1' : '0'}
                  data-sort-id={(d.driver_code || '').toLowerCase()}
                  data-sort-name={d.name.toLowerCase()}
                  data-sort-address={(d.address || '').toLowerCase()}
                  data-sort-contract={contractLabel.toLowerCase()}
                  data-sort-status={d.status.toLowerCase()}
                  data-sort-insurance={d.insurance.toLowerCase()}
                  class={`border-b border-slate-200 last:border-b-0 ${borderTone}`}
                >
                  <div class="grid grid-cols-1 gap-x-3 gap-y-2.5 px-4 py-3 text-sm sm:grid-cols-2 xl:grid-cols-[minmax(72px,0.65fr)_minmax(160px,1.4fr)_minmax(160px,1.55fr)_116px_348px] xl:items-center">
                    <div
                      data-driver-toggle={String(d.id)}
                      role="button"
                      tabindex={0}
                      class="font-mono font-bold text-brand-700 cursor-pointer xl:truncate"
                    >
                      <span class="mr-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500 xl:hidden">ID</span>
                      {d.driver_code || '—'}
                    </div>
                    <div
                      data-driver-toggle={String(d.id)}
                      role="button"
                      tabindex={0}
                      class="min-w-0 cursor-pointer"
                    >
                      <div class="font-bold text-slate-900 truncate">{d.name}</div>
                      <div
                        title={statusNote}
                        class={`mt-0.5 truncate text-[11px] ${
                          hasPending
                            ? 'font-semibold text-amber-800'
                            : missing.length
                              ? 'text-rose-700'
                              : 'font-medium text-emerald-700'
                        }`}
                      >
                        {statusNote}
                      </div>
                    </div>
                    <div
                      data-driver-toggle={String(d.id)}
                      role="button"
                      tabindex={0}
                      class="min-w-0 text-xs text-slate-600 cursor-pointer"
                    >
                      {d.address || 'Address missing'}
                    </div>
                    <div
                      data-driver-toggle={String(d.id)}
                      role="button"
                      tabindex={0}
                      class="flex items-center cursor-pointer"
                    >
                      <Badge
                        text={`Contract ${contractLabel}`}
                        tone={contractLabel === 'Yes' ? 'green' : 'red'}
                      />
                    </div>

                    <form
                      method="post"
                      action={`/drivers/${d.id}/quick`}
                      data-driver-quick-form
                      class="grid grid-cols-2 items-end gap-2 sm:col-span-2 xl:col-span-1 xl:grid-cols-[122px_116px_94px] xl:items-center"
                    >
                      <label class="flex flex-col gap-1">
                        <span class="text-[10px] font-semibold uppercase tracking-wide text-slate-600 xl:sr-only">Status</span>
                        <select name="status" aria-label={`Status for ${d.name}`} class={`control-sm ${statusToneClass}`}>
                          {DRIVER_STATUSES.map((s) => (
                            <option value={s} selected={d.status === s}>{s}</option>
                          ))}
                        </select>
                      </label>
                      <label class="flex flex-col gap-1">
                        <span class="text-[10px] font-semibold uppercase tracking-wide text-slate-600 xl:sr-only">Insurance</span>
                        <select
                          name="insurance"
                          aria-label={`Insurance for ${d.name}`}
                          class={`control-sm ${d.insurance === 'Added' ? 'pill-select-green' : 'pill-select-red'}`}
                        >
                          {INSURANCE_CHOICES.map((ins) => (
                            <option value={ins} selected={d.insurance === ins}>{ins}</option>
                          ))}
                        </select>
                      </label>
                      <div class="col-span-2 flex items-center justify-end gap-1.5 xl:col-span-1">
                        <button
                          type="submit"
                          data-quick-save-btn
                          class="inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-lg bg-slate-800 px-2.5 text-xs font-semibold text-white transition hover:bg-slate-900 cursor-pointer"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          data-driver-toggle={String(d.id)}
                          aria-expanded={isFocused ? 'true' : 'false'}
                          aria-label={`Toggle details for ${d.name}`}
                          title="Expand driver profile"
                          class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                        >
                          {isFocused ? '▴' : '▾'}
                        </button>
                      </div>
                    </form>
                  </div>

                  <details id={`driver-${d.id}`} open={isFocused} class="group">
                    <summary class="sr-only">Expand {d.name}</summary>
                    <DriverExpandedPanel
                      d={d}
                      bundle={bundle}
                      user={user}
                      generalContracts={generalContracts}
                      rentalContract={rentalDoc}
                      inlineError={isFocused ? error : undefined}
                      inlineSuccess={isFocused ? success : undefined}
                      contractsOpen={isFocused && openContracts}
                    />
                  </details>
                </div>
              );
            })
          )}
        </div>
      </div>
    </Layout>,
  );
});

driverRoutes.get('/onboarding', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const pendingOnly = c.req.query('pending') === '1';
  const [driversRes, generalContractsRes, rentalDocRes] = await c.env.DB.batch([
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT d.*
           FROM drivers d
           LEFT JOIN submissions s ON s.driver_id = d.id
           ${pendingOnly ? 'WHERE s.id IS NOT NULL' : ''}
           ORDER BY (s.id IS NULL), s.id DESC, d.name`,
        )
      : c.env.DB.prepare(
          `SELECT d.*
           FROM drivers d
           LEFT JOIN submissions s ON s.driver_id = d.id
           WHERE d.station = ? ${pendingOnly ? 'AND s.id IS NOT NULL' : ''}
           ORDER BY (s.id IS NULL), s.id DESC, d.name`,
        ).bind(user.station),
    c.env.DB.prepare("SELECT id, title, kind, uploaded_at FROM contract_documents WHERE active = 1 AND kind = 'general' ORDER BY id DESC"),
    c.env.DB.prepare("SELECT id, title, kind, uploaded_at FROM contract_documents WHERE active = 1 AND kind = 'rental' ORDER BY id DESC LIMIT 1"),
  ]);

  const drivers = driversRes.results as DriverRow[];
  const generalContracts = generalContractsRes.results as ActiveContractRow[];
  const rentalDoc = (rentalDocRes.results[0] as ActiveContractRow | undefined) ?? null;
  const loadedBundles = await loadDriverBundles(
    c.env.DB,
    user,
    drivers.map((d) => d.id),
  );
  const bundles = drivers.map((d) => loadedBundles.get(d.id)!);
  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title={pendingOnly ? 'Pending Onboarding Review' : 'Driver Onboarding'}
      subtitle="Add new drivers, issue 24-hour onboarding links, and approve incoming submissions."
      user={user}
      activePath="/onboarding"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      {pendingOnly ? (
        <Card
          title={`Awaiting Review (${drivers.length})`}
          actions={<SecondaryButton label="Show All Profiles" href="/onboarding" />}
        >
          <p class="text-sm text-slate-600">
            Review submitted profile details, driver&apos;s licence images, and vehicle choices below before approving.
          </p>
        </Card>
      ) : (
        <Card
          title="Add New Driver"
          actions={<SecondaryButton label="Open Driver Directory" href="/drivers" />}
        >
          <form method="post" action="/drivers" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 items-end">
            <Field label="Driver Full Name" required className="sm:col-span-2">
              <input name="name" type="text" required maxlength={120} placeholder="e.g. Jordan Taylor" />
            </Field>
            <Field label="Driver ID (optional)">
              <input name="driver_code" type="text" maxlength={40} placeholder="e.g. T1001" />
            </Field>
            <Field label="Station" required>
              <select name="station">
                {(user.isAdmin ? STATIONS : [user.station!]).map((s) => (
                  <option value={s}>{s}</option>
                ))}
              </select>
            </Field>
            <Field label="Initial Status" required>
              <select name="status">
                <option value="Onboarding">Onboarding</option>
                {DRIVER_STATUSES.filter((s) => s !== 'Onboarding').map((s) => (
                  <option value={s}>{s}</option>
                ))}
              </select>
            </Field>
            <div class="flex items-end sm:col-span-1 lg:col-span-3 lg:justify-end">
              <PrimaryButton label="Create Driver Profile" className="w-full sm:w-auto" />
            </div>
          </form>
        </Card>
      )}

      {drivers.length === 0 ? (
        <Card>
          <p class="text-sm text-slate-500">
            {pendingOnly ? 'No onboarding submissions are currently awaiting review.' : 'No drivers created yet.'}
          </p>
        </Card>
      ) : (
        <>
          <Card>
            <div class="flex flex-wrap items-end gap-3">
              <Field label="Find Driver" className="min-w-[220px] flex-1">
                <input
                  type="search"
                  data-filter-search="onboard"
                  placeholder="Name, Driver ID, email, or phone..."
                />
              </Field>
              {user.isAdmin && (
                <div class="flex flex-col gap-1.5">
                  <span class="block text-xs font-semibold uppercase tracking-wide leading-4 text-slate-700">Station</span>
                  <div class="flex h-10 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1">
                    {(['All', ...STATIONS] as const).map((st) => (
                      <button
                        type="button"
                        data-filter-station="onboard"
                        data-station-val={st.toLowerCase()}
                        aria-pressed={st === 'All' ? 'true' : 'false'}
                        class={`inline-flex h-8 items-center rounded-md px-3 text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                          st === 'All'
                            ? 'bg-brand-600 text-white shadow-xs'
                            : 'text-slate-600 hover:bg-white hover:text-slate-900'
                        }`}
                      >
                        {st === 'All' ? 'All Stations' : st}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Onboarding quick filters">
                {[
                  ['all', 'All'],
                  ['pending', 'Pending Review'],
                  ['missing', 'Missing Docs'],
                  ['complete', 'Complete'],
                ].map(([key, label]) => (
                  <button
                    type="button"
                    data-filter-chip="onboard"
                    data-chip-val={key}
                    aria-pressed={key === 'all' ? 'true' : 'false'}
                    class={`rounded-full border px-3 py-1 text-xs font-semibold transition cursor-pointer ${
                      key === 'all'
                        ? 'border-brand-300 bg-brand-50 text-brand-700'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span class="text-xs text-slate-500">
                Showing <strong data-filter-count="onboard">{drivers.length}</strong> driver{drivers.length === 1 ? '' : 's'}
              </span>
            </div>
          </Card>

          <div class="space-y-4">
            {drivers.map((d, idx) => {
              const bundle = bundles[idx];
              const hasPending = Boolean(bundle.submission);
              const missing = computeMissingFields(d, bundle);
              const startOpen = hasPending || pendingOnly;
              const tags = [
                'all',
                hasPending ? 'pending' : '',
                !hasPending && missing.length ? 'missing' : '',
                !hasPending && !missing.length ? 'complete' : '',
              ]
                .filter(Boolean)
                .join(' ');
              const searchBlob = [d.name, d.driver_code, d.station, d.email, d.phone, d.status]
                .map((v) => String(v ?? '').toLowerCase())
                .join(' ');

              return (
                <section
                  data-filter-item="onboard"
                  data-search={searchBlob}
                  data-station={d.station.toLowerCase()}
                  data-tags={tags}
                  class="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xs"
                >
                  <details open={startOpen} class="group">
                    <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-3 px-5 py-4 hover:bg-slate-50/70">
                      <div>
                        <div class="flex flex-wrap items-center gap-2">
                          <strong class="text-base font-bold text-slate-900">{d.name}</strong>
                          <Badge text={d.station} tone="purple" />
                          <Badge text={d.status} tone={d.status === 'Active' ? 'green' : d.status === 'Quit' ? 'red' : 'amber'} />
                        </div>
                        <p class="mt-0.5 text-xs text-slate-500">
                          Driver ID: {d.driver_code || 'Pending'} ·{' '}
                          {hasPending
                            ? 'Submission awaiting review'
                            : missing.length
                              ? `Missing: ${missing.join(', ')}`
                              : 'Profile complete'}
                        </p>
                      </div>
                      <div class="flex items-center gap-2">
                        {hasPending ? (
                          <Badge text="Awaiting Review" tone="amber" />
                        ) : missing.length ? (
                          <Badge text={`${missing.length} missing`} tone="red" />
                        ) : (
                          <Badge text="Complete" tone="green" />
                        )}
                        <span class="text-xs font-semibold text-brand-700 group-open:hidden">Expand ▾</span>
                        <span class="hidden text-xs font-semibold text-slate-500 group-open:inline">Collapse ▴</span>
                      </div>
                    </summary>
                    <DriverExpandedPanel
                      d={d}
                      bundle={bundle}
                      user={user}
                      generalContracts={generalContracts}
                      rentalContract={rentalDoc}
                    />
                  </details>
                </section>
              );
            })}
          </div>
        </>
      )}
    </Layout>,
  );
});

driverRoutes.post('/drivers', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const name = String(body.name ?? '').trim();
  const driverCode = String(body.driver_code ?? '').trim();
  const station = String(body.station ?? '') as Station;
  const status = String(body.status ?? 'Onboarding');

  if (
    !name ||
    name.length > 120 ||
    driverCode.length > 40 ||
    !STATIONS.includes(station) ||
    !stationAllowed(user, station) ||
    !DRIVER_STATUSES.includes(status as (typeof DRIVER_STATUSES)[number])
  ) {
    return c.redirect('/onboarding?error=' + encodeURIComponent('Check driver name, station, and status.'));
  }

  const now = new Date().toISOString();
  const res = await c.env.DB.prepare(
    "INSERT INTO drivers (name, driver_code, station, status, contract, created_at, updated_at) VALUES (?, ?, ?, ?, 'No', ?, ?)",
  )
    .bind(name, driverCode, station, status, now, now)
    .run();

  const id = Number(res.meta.last_row_id);
  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'driver_created',
    targetType: 'driver',
    targetId: id,
    station,
    details: { name, driverCode, status },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(`/drivers#driver-${id}`);
});

driverRoutes.post('/drivers/:id', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT * FROM drivers WHERE id = ?').bind(id).first<DriverRow>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Driver unavailable.', 404);
  }

  const body = await c.req.parseBody();
  const name = String(body.name ?? '').trim();
  const driverCode = String(body.driver_code ?? driver.driver_code ?? '').trim();
  const station = String(body.station ?? driver.station) as Station;
  const status = String(body.status ?? '');
  const address = String(body.address ?? '').trim();
  const phone = String(body.phone ?? '').trim();
  const email = String(body.email ?? '').trim();
  const contract = String(body.contract ?? '');
  const insurance = String(body.insurance ?? '');

  if (
    !name ||
    name.length > 120 ||
    driverCode.length > 40 ||
    !STATIONS.includes(station) ||
    !stationAllowed(user, station) ||
    !DRIVER_STATUSES.includes(status as (typeof DRIVER_STATUSES)[number]) ||
    address.length > 240 ||
    phone.length > 40 ||
    (email && !emailSchema.safeParse(email).success) ||
    !CONTRACT_OUTCOMES.includes(contract as (typeof CONTRACT_OUTCOMES)[number]) ||
    !INSURANCE_CHOICES.includes(insurance as (typeof INSURANCE_CHOICES)[number])
  ) {
    return c.redirect(`/drivers?error=${encodeURIComponent('Check driver details and try again.')}#driver-${id}`);
  }

  await c.env.DB.prepare(
    `UPDATE drivers
     SET name = ?, driver_code = ?, station = ?, status = ?, address = ?, phone = ?, email = ?, contract = ?, insurance = ?, updated_at = ?
     WHERE id = ?`,
  )
    .bind(name, driverCode, station, status, address, phone, email, contract, insurance, new Date().toISOString(), id)
    .run();

  await syncDriverOwnVanName(c.env.DB, id, name, status);

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'driver_updated',
    targetType: 'driver',
    targetId: id,
    station,
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/drivers?success=' + encodeURIComponent('Driver updated.'));
});

driverRoutes.post('/drivers/:id/quick', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT name, station FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ name: string; station: Station }>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Driver unavailable.', 404);
  }

  const body = await c.req.parseBody();
  const status = String(body.status ?? '');
  const insurance = String(body.insurance ?? '');

  const wantsJson = c.req.header('x-requested-with') === 'fetch';

  if (
    !DRIVER_STATUSES.includes(status as (typeof DRIVER_STATUSES)[number]) ||
    !INSURANCE_CHOICES.includes(insurance as (typeof INSURANCE_CHOICES)[number])
  ) {
    if (wantsJson) return c.json({ ok: false, error: 'Choose a valid driver status and insurance value.' }, 400);
    return c.redirect('/drivers?error=' + encodeURIComponent('Choose a valid driver status and insurance value.'));
  }

  await c.env.DB.prepare('UPDATE drivers SET status = ?, insurance = ?, updated_at = ? WHERE id = ?')
    .bind(status, insurance, new Date().toISOString(), id)
    .run();

  await syncDriverOwnVanName(c.env.DB, id, driver.name, status);

  if (wantsJson) return c.json({ ok: true, id, status, insurance });
  return c.redirect('/drivers?success=' + encodeURIComponent('Driver status updated.'));
});

driverRoutes.post('/drivers/:id/delete', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT id, name, driver_code, station FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ id: number; name: string; driver_code: string; station: Station }>();
  if (!driver) return c.redirect('/drivers?error=' + encodeURIComponent('Driver not found.'));

  const [
    routesCountRes,
    eventsCountRes,
    invoicesCountRes,
    licenceKeysRes,
    vehicleKeysRes,
    sigKeysRes,
    inviteContractKeysRes,
  ] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM routes WHERE driver_id = ?').bind(id),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM route_events WHERE source_driver_id = ? OR recipient_id = ?').bind(id, id),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM invoice_checks WHERE driver_id = ?').bind(id),
    c.env.DB.prepare('SELECT r2_key FROM licence_photos WHERE driver_id = ?').bind(id),
    c.env.DB.prepare('SELECT r2_key FROM driver_vehicles WHERE driver_id = ? AND r2_key IS NOT NULL').bind(id),
    c.env.DB.prepare('SELECT personalized_r2_key AS r2_key FROM contract_signatures WHERE driver_id = ?').bind(id),
    c.env.DB.prepare(
      `SELECT ic.personalized_r2_key AS r2_key
       FROM invite_contracts ic
       JOIN invites i ON i.token_hash = ic.invite_token_hash
       WHERE i.driver_id = ? AND ic.personalized_r2_key IS NOT NULL`,
    ).bind(id),
  ]);

  const routeCount = Number((routesCountRes.results[0] as { n: number } | undefined)?.n ?? 0);
  const eventCount = Number((eventsCountRes.results[0] as { n: number } | undefined)?.n ?? 0);
  const invoiceCount = Number((invoicesCountRes.results[0] as { n: number } | undefined)?.n ?? 0);

  if (routeCount > 0 || eventCount > 0 || invoiceCount > 0) {
    return c.redirect(
      `/drivers?error=${encodeURIComponent(
        `Cannot delete "${driver.name}" because they have history on file (${routeCount} route${routeCount === 1 ? '' : 's'}, ${eventCount} event${eventCount === 1 ? '' : 's'}, ${invoiceCount} invoice${invoiceCount === 1 ? '' : 's'}). Set their status to Quit or Inactive instead.`,
      )}#driver-${id}`,
    );
  }

  const r2Keys = [
    ...new Set(
      [
        ...(licenceKeysRes.results as { r2_key: string }[]),
        ...(vehicleKeysRes.results as { r2_key: string }[]),
        ...(sigKeysRes.results as { r2_key: string }[]),
        ...(inviteContractKeysRes.results as { r2_key: string }[]),
      ]
        .map((r) => r.r2_key)
        .filter(Boolean),
    ),
  ];

  // Delete driver row (ON DELETE CASCADE removes invites, submissions, vehicles, photos, signatures, availability)
  await c.env.DB.prepare('DELETE FROM drivers WHERE id = ?').bind(id).run();

  if (r2Keys.length > 0) {
    await Promise.all(r2Keys.map((k) => c.env.FILES.delete(k).catch(() => {})));
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'driver_deleted',
    targetType: 'driver',
    targetId: id,
    station: driver.station,
    details: { name: driver.name, driverCode: driver.driver_code, purgedFiles: r2Keys.length },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/drivers?success=' + encodeURIComponent(`Deleted driver "${driver.name}".`));
});

driverRoutes.post('/drivers/:id/invite', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT * FROM drivers WHERE id = ?').bind(id).first<DriverRow>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Driver unavailable.', 404);
  }

  const pendingSub = await c.env.DB.prepare('SELECT id FROM submissions WHERE driver_id = ?').bind(id).first();
  if (pendingSub) {
    return c.redirect(
      `/drivers?error=${encodeURIComponent('Review the pending onboarding submission before issuing a new link.')}#driver-${id}`,
    );
  }

  const body = await c.req.parseBody();
  const available = (
    await c.env.DB.prepare("SELECT id, title, kind FROM contract_documents WHERE active = 1 AND kind = 'general' ORDER BY id").all<ActiveContractRow>()
  ).results;
  const rental = await c.env.DB.prepare(
    "SELECT id, title, kind FROM contract_documents WHERE active = 1 AND kind = 'rental' ORDER BY id DESC LIMIT 1",
  ).first<ActiveContractRow>();

  const selected = available.filter((doc) => body[`contract_${doc.id}`] === 'yes');
  if (Object.keys(body).some((k) => k.startsWith('contract_') && !available.some((doc) => `contract_${doc.id}` === k))) {
    return c.redirect(`/drivers?error=${encodeURIComponent('A selected contract is no longer active. Refresh and retry.')}#driver-${id}`);
  }

  const rawToken = randomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();

  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare('UPDATE invites SET expires_at = 0 WHERE driver_id = ? AND used = 0').bind(id),
    c.env.DB.prepare(
      'INSERT INTO invites (token_hash, driver_id, expires_at, used, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).bind(tokenHash, id, now + INVITE_TTL_MS, user.id, new Date(now).toISOString()),
  ];

  for (const doc of [...selected, ...(rental ? [rental] : [])]) {
    statements.push(
      c.env.DB.prepare('INSERT INTO invite_contracts (invite_token_hash, document_id) VALUES (?, ?)').bind(
        tokenHash,
        doc.id,
      ),
    );
  }

  await c.env.DB.batch(statements);

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'invite_issued',
    targetType: 'driver',
    targetId: id,
    station: driver.station,
    details: { general_contracts: selected.map((s) => s.id), rental_contract: rental?.id ?? null },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  const shareUrl = `${new URL(c.req.url).origin}/onboard/${rawToken}`;

  return c.html(
    <Layout
      title="Driver Onboarding Link Ready"
      user={user}
      activePath="/drivers"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card
        title={`Invite Link for ${driver.name}`}
        subtitle="Expires in 24 hours and accepts one submission. Any earlier unused link for this driver has been deactivated."
      >
        <div class="space-y-4">
          <div class="text-sm text-slate-700">
            <p>
              <strong>Driver contracts:</strong>{' '}
              {selected.length ? selected.map((s) => s.title).join(', ') : 'None selected'}
            </p>
            <p>
              <strong>Vehicle rental agreement:</strong>{' '}
              {rental ? `${rental.title} (shown only if driver chooses a Flyvan rental)` : 'Not configured'}
            </p>
          </div>
          <textarea id="invite-link-box" readonly rows={2} class="font-mono text-xs">
            {shareUrl}
          </textarea>
          <div class="flex flex-wrap items-center gap-3">
            <SecondaryButton label="Copy Onboarding Link" dataCopy="invite-link-box" />
            {driver.email && (
              <form method="post" action={`/drivers/${id}/invite/email`}>
                <input type="hidden" name="invite_url" value={shareUrl} />
                <PrimaryButton label={`Email Link to ${driver.email}`} className="!px-3.5" />
              </form>
            )}
            <span data-copy-status role="status" class="text-xs font-semibold text-emerald-700" />
            <a href={shareUrl} target="_blank" rel="noopener" class="text-xs font-semibold text-brand-700 hover:underline">
              Open link for testing
            </a>
            <a href={`/drivers#driver-${id}`} class="text-xs font-semibold text-slate-600 hover:underline">
              Back to driver
            </a>
          </div>
        </div>
      </Card>
    </Layout>,
  );
});

driverRoutes.post('/drivers/:id/invite/email', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT id, name, email, station FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ id: number; name: string; email: string; station: Station }>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Driver unavailable.', 404);
  }

  const body = await c.req.parseBody();
  const inviteUrl = String(body.invite_url ?? '').trim();
  const origin = new URL(c.req.url).origin;
  if (!inviteUrl.startsWith(`${origin}/onboard/`) || inviteUrl.length > 260) {
    return c.redirect('/drivers?error=' + encodeURIComponent('Invalid onboarding invite URL.'));
  }

  const result = await sendOnboardingInviteEmail({
    env: c.env,
    to: driver.email,
    driverName: driver.name,
    inviteUrl,
  });

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: result.sent ? 'invite_emailed' : 'invite_email_skipped',
    targetType: 'driver',
    targetId: id,
    station: driver.station,
    details: { to: driver.email, reason: result.reason ?? null },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  if (result.sent) {
    return c.redirect(
      `/drivers?driver=${id}&success=${encodeURIComponent(`Emailed onboarding link to ${driver.email}.`)}#driver-${id}`,
    );
  }
  return c.redirect(
    `/drivers?driver=${id}&error=${encodeURIComponent(result.reason || 'Could not send invite email.')}#driver-${id}`,
  );
});

async function deliverSignedContractsEmail(params: {
  env: Env;
  driverId: number;
  driverName: string;
  driverCode: string;
  toEmail: string;
  station: Station;
  actor: AuthUser;
  ip: string;
}): Promise<{ sent: boolean; count: number; reason?: string }> {
  const sigRows = (
    await params.env.DB.prepare(
      `SELECT cs.id, cs.document_id, cs.invite_token_hash, cs.document_sha256, cs.personalized_r2_key, cs.signer_name, cd.title
       FROM contract_signatures cs
       JOIN contract_documents cd ON cd.id = cs.document_id
       WHERE cs.driver_id = ?
       ORDER BY cs.signed_at DESC, cs.id DESC`,
    )
      .bind(params.driverId)
      .all<{
        id: number;
        document_id: number;
        invite_token_hash: string;
        document_sha256: string;
        personalized_r2_key: string;
        signer_name: string;
        title: string;
      }>()
  ).results;

  // Deduplicate to latest signature per document_id so driver gets the latest executed copy of each contract
  const latestByDoc = new Map<number, (typeof sigRows)[number]>();
  for (const s of sigRows) {
    if (!latestByDoc.has(s.document_id)) latestByDoc.set(s.document_id, s);
  }
  const toSend = [...latestByDoc.values()];
  if (toSend.length === 0) {
    return { sent: false, count: 0, reason: 'No signed contracts on file.' };
  }

  const attachments: Array<{ filename: string; bytes: Uint8Array }> = [];
  const usedNames = new Set<string>();
  for (const s of toSend) {
    const bytes = await unsealFromR2(
      params.env.FILES,
      s.personalized_r2_key,
      `invite-contract/${s.invite_token_hash}/${s.document_id}`,
      params.env.DATA_KEY,
    );
    if (!bytes) continue;
    if ((await sha256Hex(bytes)) !== s.document_sha256) continue;
    const compatBytes = needsPdfCompatRewrite(bytes) ? await rewritePdfClassicXref(bytes) : bytes;
    const cleanTitle = s.title.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || `Contract-${s.id}`;
    let filename = `Flyvan-${cleanTitle}.pdf`;
    if (usedNames.has(filename.toLowerCase())) {
      filename = `Flyvan-${cleanTitle}-${s.id}.pdf`;
    }
    usedNames.add(filename.toLowerCase());
    attachments.push({ filename, bytes: compatBytes });
  }

  const result = await sendSignedContractsEmail({
    env: params.env,
    to: params.toEmail,
    driverName: params.driverName,
    driverCode: params.driverCode,
    attachments,
  });

  if (result.sent) {
    await params.env.DB.prepare('UPDATE drivers SET contracts_emailed_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), params.driverId)
      .run();
  }

  await recordAudit({
    db: params.env.DB,
    actorUserId: params.actor.id,
    actorUsername: params.actor.username,
    action: result.sent ? 'contracts_emailed' : 'contracts_email_skipped',
    targetType: 'driver',
    targetId: params.driverId,
    station: params.station,
    details: { to: params.toEmail, count: attachments.length, reason: result.reason ?? null, resendId: result.id ?? null },
    ip: params.ip,
    dataKey: params.env.DATA_KEY,
  });

  return { sent: result.sent, count: attachments.length, reason: result.reason };
}

driverRoutes.post('/drivers/:id/contracts/email', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT id, name, driver_code, email, station FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ id: number; name: string; driver_code: string; email: string; station: Station }>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Driver unavailable.', 404);
  }

  const emailRes = await deliverSignedContractsEmail({
    env: c.env,
    driverId: driver.id,
    driverName: driver.name,
    driverCode: driver.driver_code,
    toEmail: driver.email,
    station: driver.station,
    actor: user,
    ip: getClientIp(c),
  });

  if (emailRes.sent) {
    return c.redirect(
      `/drivers?driver=${id}&contracts=1&success=${encodeURIComponent(`Emailed ${emailRes.count} signed contract${emailRes.count === 1 ? '' : 's'} to ${driver.email}.`)}#driver-${id}`,
    );
  }
  return c.redirect(
    `/drivers?driver=${id}&contracts=1&error=${encodeURIComponent(emailRes.reason || 'Could not send signed contracts email.')}#driver-${id}`,
  );
});

driverRoutes.post('/drivers/:id/approve', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT * FROM drivers WHERE id = ?').bind(id).first<DriverRow>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Driver unavailable.', 404);
  }

  const update = await c.env.DB.prepare('SELECT * FROM submissions WHERE driver_id = ?')
    .bind(id)
    .first<SubmissionRow>();
  if (!update) return c.redirect(`/drivers#driver-${id}`);

  const [pendingPhotosRes, pendingVehicleRes, approvedPhotosRes, approvedVehicleRes] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT r2_key FROM licence_photos WHERE driver_id = ? AND stage = 'pending'").bind(id),
    c.env.DB.prepare("SELECT choice FROM driver_vehicles WHERE driver_id = ? AND stage = 'pending'").bind(id),
    c.env.DB.prepare("SELECT r2_key FROM licence_photos WHERE driver_id = ? AND stage = 'approved'").bind(id),
    c.env.DB.prepare("SELECT r2_key FROM driver_vehicles WHERE driver_id = ? AND stage = 'approved'").bind(id),
  ]);
  const pendingPhotos = pendingPhotosRes.results as { r2_key: string }[];
  const pendingVehicle = pendingVehicleRes.results[0] as { choice: string } | undefined;
  const approvedPhotos = approvedPhotosRes.results as { r2_key: string }[];
  const approvedVehicle = approvedVehicleRes.results[0] as { r2_key: string | null } | undefined;

  let setContractYes = false;
  if (update.invite_token_hash) {
    const reqDocs = (
      await c.env.DB.prepare(
        `SELECT ic.document_id, cd.kind
         FROM invite_contracts ic
         JOIN contract_documents cd ON cd.id = ic.document_id
         WHERE ic.invite_token_hash = ?`,
      )
        .bind(update.invite_token_hash)
        .all<{ document_id: number; kind: 'general' | 'rental' }>()
    ).results.filter((doc) => doc.kind !== 'rental' || pendingVehicle?.choice === 'rental');

    const approvedAtIso = new Date().toISOString();
    const adminSignatory = user.fullName?.trim() || user.username;

    if (reqDocs.length > 0) {
      const signedDocs = (
        await c.env.DB.prepare(
          `SELECT cs.id, cs.document_id, cs.document_sha256, cs.personalized_r2_key, cs.signer_name, cd.kind
           FROM contract_signatures cs
           JOIN contract_documents cd ON cd.id = cs.document_id
           WHERE cs.invite_token_hash = ?`,
        )
          .bind(update.invite_token_hash)
          .all<{
            id: number;
            document_id: number;
            document_sha256: string;
            personalized_r2_key: string;
            signer_name: string;
            kind: 'general' | 'rental';
          }>()
      ).results;
      const signedSet = new Set(signedDocs.map((s) => s.document_id));
      setContractYes = reqDocs.every((doc) => signedSet.has(doc.document_id));

      for (const cs of signedDocs) {
        if (cs.kind !== 'general' || !cs.personalized_r2_key) continue;
        const signedBytes = await unsealFromR2(
          c.env.FILES,
          cs.personalized_r2_key,
          `invite-contract/${update.invite_token_hash}/${cs.document_id}`,
          c.env.DATA_KEY,
        );
        if (!signedBytes) continue;
        if ((await sha256Hex(signedBytes)) !== cs.document_sha256) continue;
        const { bytes: counterSigned, stamped } = await stampCompanyApprovalOnContractPdf(
          signedBytes,
          adminSignatory,
          approvedAtIso,
        );
        if (stamped) {
          const newSha = await sha256Hex(counterSigned);
          await sealToR2(
            c.env.FILES,
            cs.personalized_r2_key,
            counterSigned,
            `invite-contract/${update.invite_token_hash}/${cs.document_id}`,
            c.env.DATA_KEY,
            { sha256: newSha, signer: cs.signer_name, approved_by: adminSignatory, approved_at: approvedAtIso },
          );
          await c.env.DB.prepare('UPDATE contract_signatures SET document_sha256 = ? WHERE id = ?')
            .bind(newSha, cs.id)
            .run();
        }
      }
    }
  }

  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE drivers
       SET name = COALESCE(?, name),
           address = ?,
           phone = ?,
           email = ?,
           sin_encrypted = COALESCE(?, sin_encrypted),
           driver_code = COALESCE(?, driver_code),
           work_declaration_at = COALESCE(?, work_declaration_at),
           work_declaration_text = COALESCE(?, work_declaration_text),
           contract = CASE WHEN ? = 1 THEN 'Yes' ELSE contract END,
           updated_at = ?
       WHERE id = ?`,
    ).bind(
      update.name,
      update.address,
      update.phone,
      update.email,
      update.sin_encrypted,
      update.driver_code,
      update.work_declaration_at,
      update.work_declaration_text,
      setContractYes ? 1 : 0,
      new Date().toISOString(),
      id,
    ),
  ];

  const keysToDelete: string[] = [];
  if (pendingPhotos.length > 0) {
    for (const old of approvedPhotos) keysToDelete.push(old.r2_key);
    statements.push(c.env.DB.prepare("DELETE FROM licence_photos WHERE driver_id = ? AND stage = 'approved'").bind(id));
    statements.push(c.env.DB.prepare("UPDATE licence_photos SET stage = 'approved' WHERE driver_id = ? AND stage = 'pending'").bind(id));
  }

  if (pendingVehicle) {
    if (approvedVehicle?.r2_key) keysToDelete.push(approvedVehicle.r2_key);
    statements.push(c.env.DB.prepare("DELETE FROM driver_vehicles WHERE driver_id = ? AND stage = 'approved'").bind(id));
    statements.push(c.env.DB.prepare("UPDATE driver_vehicles SET stage = 'approved' WHERE driver_id = ? AND stage = 'pending'").bind(id));
  }

  statements.push(c.env.DB.prepare('DELETE FROM submissions WHERE driver_id = ?').bind(id));
  await c.env.DB.batch(statements);

  await syncDriverOwnVanName(c.env.DB, id, update.name, driver.status);

  if (keysToDelete.length > 0) {
    await Promise.all(keysToDelete.map((k) => c.env.FILES.delete(k).catch(() => {})));
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'onboarding_approved',
    targetType: 'driver',
    targetId: id,
    station: driver.station,
    details: { contract_yes: setContractYes },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  let emailNote = '';
  if (update.email) {
    const emailRes = await deliverSignedContractsEmail({
      env: c.env,
      driverId: id,
      driverName: update.name,
      driverCode: update.driver_code,
      toEmail: update.email,
      station: driver.station,
      actor: user,
      ip: getClientIp(c),
    });
    if (emailRes.sent) {
      emailNote = ` Emailed ${emailRes.count} signed contract${emailRes.count === 1 ? '' : 's'} to ${update.email}.`;
    } else if (emailRes.reason && emailRes.reason !== 'No signed contracts on file.') {
      emailNote = ` (Email not sent: ${emailRes.reason})`;
    }
  }

  return c.redirect(
    `/drivers?driver=${id}&success=${encodeURIComponent(`Approved onboarding for ${update.name}.${emailNote}`)}#driver-${id}`,
  );
});

driverRoutes.post('/drivers/:id/reject', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT station FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ station: Station }>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Driver unavailable.', 404);
  }

  const [pendingPhotosRes, pendingVehicleRes] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT r2_key FROM licence_photos WHERE driver_id = ? AND stage = 'pending'").bind(id),
    c.env.DB.prepare("SELECT r2_key FROM driver_vehicles WHERE driver_id = ? AND stage = 'pending'").bind(id),
  ]);
  const pendingPhotos = pendingPhotosRes.results as { r2_key: string }[];
  const pendingVehicle = pendingVehicleRes.results[0] as { r2_key: string | null } | undefined;

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM licence_photos WHERE driver_id = ? AND stage = 'pending'").bind(id),
    c.env.DB.prepare("DELETE FROM driver_vehicles WHERE driver_id = ? AND stage = 'pending'").bind(id),
    c.env.DB.prepare('DELETE FROM submissions WHERE driver_id = ?').bind(id),
  ]);

  const toDelete = [
    ...pendingPhotos.map((p) => p.r2_key),
    ...(pendingVehicle?.r2_key ? [pendingVehicle.r2_key] : []),
  ];
  if (toDelete.length > 0) {
    await Promise.all(toDelete.map((k) => c.env.FILES.delete(k).catch(() => {})));
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'onboarding_rejected',
    targetType: 'driver',
    targetId: id,
    station: driver.station,
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(
    `/drivers?driver=${id}&success=${encodeURIComponent('Pending submission rejected and purged.')}#driver-${id}`,
  );
});

driverRoutes.get('/drivers/:id/sin', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required for SIN.', 403);

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT id, name, sin_encrypted FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ id: number; name: string; sin_encrypted: string | null }>();
  if (!driver?.sin_encrypted) return c.text('No SIN on file.', 404);

  return c.html(
    <Layout title="Confirm Password to Reveal SIN" user={user} activePath="/drivers">
      <div class="mx-auto max-w-md">
        <Card title={`Reveal SIN for ${driver.name}`} subtitle="This access is recorded in the security audit log.">
          <form method="post" action={`/drivers/${id}/sin`} class="space-y-4">
            <Field label="Confirm Your Admin Password" required>
              <input name="password" type="password" required autocomplete="current-password" />
            </Field>
            <div class="flex items-center gap-3">
              <PrimaryButton label="Reveal SIN" />
              <SecondaryButton label="Cancel" href={`/drivers#driver-${id}`} />
            </div>
          </form>
        </Card>
      </div>
    </Layout>,
  );
});

driverRoutes.post('/drivers/:id/sin', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required for SIN.', 403);

  const ip = getClientIp(c);
  const limit = await checkRateLimit(c.env, 'sin', `${user.id}:${ip}`, 10, 60_000);
  if (!limit.allowed) {
    return c.text('Too many SIN reveal attempts. Wait a minute and try again.', 429);
  }

  const id = Number(c.req.param('id'));
  const driver = await c.env.DB.prepare('SELECT id, name, station, sin_encrypted FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ id: number; name: string; station: Station; sin_encrypted: string | null }>();
  if (!driver?.sin_encrypted) return c.text('No SIN on file.', 404);

  const body = await c.req.parseBody();
  const password = String(body.password ?? '');
  if (!(await verifyUserPassword(c.env.DB, user.id, password))) {
    await recordAudit({
      db: c.env.DB,
      actorUserId: user.id,
      actorUsername: user.username,
      action: 'sin_reveal_denied',
      targetType: 'driver',
      targetId: id,
      station: driver.station,
      ip,
      dataKey: c.env.DATA_KEY,
    });
    return c.html(
      <Layout title="Confirm Password to Reveal SIN" user={user} activePath="/drivers">
        <div class="mx-auto max-w-md">
          <Card title={`Reveal SIN for ${driver.name}`}>
            <Alert message="Incorrect password." />
            <form method="post" action={`/drivers/${id}/sin`} class="space-y-4">
              <Field label="Confirm Your Admin Password" required>
                <input name="password" type="password" required autocomplete="current-password" />
              </Field>
              <PrimaryButton label="Reveal SIN" />
            </form>
          </Card>
        </div>
      </Layout>,
      401,
    );
  }

  const plaintextSin = await unsealText(driver.sin_encrypted, String(id), c.env.DATA_KEY);
  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'sin_revealed',
    targetType: 'driver',
    targetId: id,
    station: driver.station,
    ip,
    dataKey: c.env.DATA_KEY,
  });

  return c.html(
    <Layout title="Driver SIN" user={user} activePath="/drivers">
      <div class="mx-auto max-w-md">
        <Card title={`SIN · ${driver.name}`} subtitle="This reveal has been logged.">
          <div class="rounded-xl border border-brand-200 bg-brand-50 p-4 text-center font-mono text-2xl font-extrabold tracking-widest text-brand-900">
            {plaintextSin}
          </div>
          <div class="mt-4">
            <SecondaryButton label="Hide SIN & Return" href={`/drivers#driver-${id}`} />
          </div>
        </Card>
      </div>
    </Layout>,
  );
});

driverRoutes.get('/drivers/:id/licence/:stage/:side', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const stage = c.req.param('stage');
  const side = c.req.param('side');
  if (!['pending', 'approved'].includes(stage) || !['front', 'back'].includes(side)) {
    return c.text('Invalid request.', 400);
  }

  const driver = await c.env.DB.prepare('SELECT station FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ station: Station }>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Access restricted to your station.', 403);
  }

  const photo = await c.env.DB.prepare(
    'SELECT format, r2_key FROM licence_photos WHERE driver_id = ? AND stage = ? AND side = ?',
  )
    .bind(id, stage, side)
    .first<{ format: string; r2_key: string }>();
  if (!photo) return c.text('Photo unavailable.', 404);

  const bytes = await unsealFromR2(c.env.FILES, photo.r2_key, `${id}/licence/${side}`, c.env.DATA_KEY);
  if (!bytes) return c.text('Stored photo unavailable.', 404);

  const preview = c.req.query('preview') === '1' && ['jpg', 'png', 'heic'].includes(photo.format);
  const previewMime =
    photo.format === 'jpg' ? 'image/jpeg' : photo.format === 'png' ? 'image/png' : 'image/heic';
  return new Response(bytes, {
    headers: {
      'Content-Type': preview ? previewMime : 'application/octet-stream',
      'Content-Disposition': `${preview ? 'inline' : 'attachment'}; filename="licence-${side}.${photo.format}"`,
      'Content-Length': String(bytes.byteLength),
      ...(preview ? { 'Cache-Control': 'private, max-age=120' } : {}),
    },
  });
});

driverRoutes.get('/drivers/:id/registration/:stage', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const stage = c.req.param('stage');
  if (!['pending', 'approved'].includes(stage)) return c.text('Invalid request.', 400);

  const driver = await c.env.DB.prepare('SELECT station FROM drivers WHERE id = ?')
    .bind(id)
    .first<{ station: Station }>();
  if (!driver || !stationAllowed(user, driver.station)) {
    return c.text('Access restricted to your station.', 403);
  }

  const vehicle = await c.env.DB.prepare(
    'SELECT format, r2_key FROM driver_vehicles WHERE driver_id = ? AND stage = ?',
  )
    .bind(id, stage)
    .first<{ format: string | null; r2_key: string | null }>();
  if (!vehicle?.r2_key || !vehicle.format) return c.text('Registration photo unavailable.', 404);

  const bytes = await unsealFromR2(c.env.FILES, vehicle.r2_key, `${id}/registration`, c.env.DATA_KEY);
  if (!bytes) return c.text('Stored registration unavailable.', 404);

  const preview = c.req.query('preview') === '1' && ['jpg', 'png', 'heic'].includes(vehicle.format);
  const previewMime =
    vehicle.format === 'jpg' ? 'image/jpeg' : vehicle.format === 'png' ? 'image/png' : 'image/heic';
  return new Response(bytes, {
    headers: {
      'Content-Type': preview ? previewMime : 'application/octet-stream',
      'Content-Disposition': `${preview ? 'inline' : 'attachment'}; filename="vehicle-registration.${vehicle.format}"`,
      'Content-Length': String(bytes.byteLength),
      ...(preview ? { 'Cache-Control': 'private, max-age=120' } : {}),
    },
  });
});

driverRoutes.get('/drivers/:id/contracts/:sigId/pdf', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const driverId = Number(c.req.param('id'));
  const sigId = Number(c.req.param('sigId'));

  const s = await c.env.DB.prepare(
    `SELECT cs.*, d.station
     FROM contract_signatures cs
     JOIN drivers d ON d.id = cs.driver_id
     WHERE cs.id = ? AND cs.driver_id = ?`,
  )
    .bind(sigId, driverId)
    .first<SignatureRow & { station: Station }>();

  if (!s || !stationAllowed(user, s.station)) return c.text('Signed contract unavailable.', 404);

  const bytes = await unsealFromR2(
    c.env.FILES,
    s.personalized_r2_key,
    `invite-contract/${s.invite_token_hash}/${s.document_id}`,
    c.env.DATA_KEY,
  );
  if (!bytes) return c.text('Signed PDF missing from storage.', 404);

  if ((await sha256Hex(bytes)) !== s.document_sha256) {
    return c.text('Signed document integrity check failed.', 500);
  }

  const cleanSigner =
    String(s.signer_name || 'Driver')
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N} -]/gu, ' ')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 80) || 'Driver';

  const isPreview = c.req.query('preview') === '1';
  const outBytes = needsPdfCompatRewrite(bytes) ? await rewritePdfClassicXref(bytes) : bytes;
  if (!outBytes || outBytes.byteLength === 0) {
    return c.text('Signed PDF data is empty.', 500);
  }

  const downloadName = `Flyvan - ${cleanSigner} - Signed Contract - ${s.id}.pdf`;
  const encoded = encodeURIComponent(downloadName).replace(/['()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  // Use a simple inline filename for Safari PDFKit compatibility; include UTF-8 filename* on attachments.
  const disposition = isPreview
    ? `inline; filename="Flyvan-Signed-Contract-${s.id}.pdf"`
    : `attachment; filename="Flyvan-Signed-Contract-${s.id}.pdf"; filename*=UTF-8''${encoded}`;

  return new Response(new Uint8Array(outBytes), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': disposition,
      'Content-Length': String(outBytes.byteLength),
      'Accept-Ranges': 'none',
      ...(isPreview ? { 'Cache-Control': 'private, must-revalidate', 'Content-Security-Policy': "frame-ancestors 'none'" } : {}),
    },
  });
});

driverRoutes.get('/drivers/:id/contracts/:sigId', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const driverId = Number(c.req.param('id'));
  const sigId = Number(c.req.param('sigId'));

  const s = await c.env.DB.prepare(
    `SELECT cs.*, cd.title, d.station
     FROM contract_signatures cs
     JOIN contract_documents cd ON cd.id = cs.document_id
     JOIN drivers d ON d.id = cs.driver_id
     WHERE cs.id = ? AND cs.driver_id = ?`,
  )
    .bind(sigId, driverId)
    .first<SignatureRow & { station: Station }>();

  if (!s || !stationAllowed(user, s.station)) return c.text('Signing record unavailable.', 404);

  let pdfStatus: {
    ok: boolean;
    sizeKb: string;
    pageCount: number | null;
    header: string;
    hasObjStm: boolean;
    hasEofNewline: boolean;
    note?: string;
    pages: string[];
  } = {
    ok: false,
    sizeKb: '0 KB',
    pageCount: null,
    header: 'missing',
    hasObjStm: false,
    hasEofNewline: false,
    note: 'PDF file could not be loaded from storage.',
    pages: [],
  };

  try {
    const bytes = await unsealFromR2(
      c.env.FILES,
      s.personalized_r2_key,
      `invite-contract/${s.invite_token_hash}/${s.document_id}`,
      c.env.DATA_KEY,
    );
    if (bytes) {
      const digest = await sha256Hex(bytes);
      const rawStr = Buffer.from(bytes).toString('latin1');
      const header = rawStr.slice(0, 8).replace(/[^\x20-\x7e]/g, '');
      const hasObjStm = needsPdfCompatRewrite(bytes);
      const hasEofNewline = rawStr.endsWith('%%EOF\n');
      let pages: string[] = [];
      let parseErr: string | undefined;
      try {
        pages = await extractAllPagesLayoutText(bytes);
      } catch (err) {
        parseErr = err instanceof Error ? err.message : 'PDF text extraction failed.';
      }
      pdfStatus = {
        ok: digest === s.document_sha256 && bytes.byteLength > 0,
        sizeKb: `${(bytes.byteLength / 1024).toFixed(1)} KB`,
        pageCount: pages.length > 0 ? pages.length : null,
        header: header || 'invalid',
        hasObjStm,
        hasEofNewline,
        note:
          digest !== s.document_sha256
            ? 'Integrity mismatch: stored bytes do not match recorded SHA-256.'
            : parseErr,
        pages,
      };
    }
  } catch (err) {
    pdfStatus.note = err instanceof Error ? err.message : 'Failed to inspect stored PDF.';
  }

  return c.html(
    <Layout
      title="Contract Signing Record"
      user={user}
      activePath="/drivers"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card title={s.title} subtitle="Electronic signature audit evidence">
        <dl class="grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt class="text-xs font-semibold uppercase text-slate-500">Signed By</dt>
            <dd class="mt-0.5 font-semibold text-slate-900">{s.signer_name}</dd>
          </div>
          <div>
            <dt class="text-xs font-semibold uppercase text-slate-500">Signed At</dt>
            <dd class="mt-0.5 text-slate-900">{formatTorontoTimestamp(s.signed_at)}</dd>
          </div>
          <div>
            <dt class="text-xs font-semibold uppercase text-slate-500">Stored PDF File</dt>
            <dd class="mt-0.5 text-slate-900">
              {pdfStatus.sizeKb}
              {pdfStatus.pageCount !== null ? ` · ${pdfStatus.pageCount} page${pdfStatus.pageCount === 1 ? '' : 's'}` : ''}
              {` · ${pdfStatus.header}`}
              {pdfStatus.hasObjStm ? ' · xref/compat (auto-repaired on serve)' : ''}
              {!pdfStatus.hasEofNewline && pdfStatus.ok ? ' · EOF newline added on serve' : ''}
            </dd>
          </div>
          <div>
            <dt class="text-xs font-semibold uppercase text-slate-500">Integrity Check</dt>
            <dd class="mt-0.5">
              <Badge
                text={pdfStatus.ok ? 'SHA-256 Verified' : 'Check Failed'}
                tone={pdfStatus.ok ? 'green' : 'red'}
              />
            </dd>
          </div>
          <div class="sm:col-span-2">
            <dt class="text-xs font-semibold uppercase text-slate-500">Personalized PDF SHA-256</dt>
            <dd class="mt-0.5 break-all font-mono text-xs text-slate-700">{s.document_sha256}</dd>
          </div>
          <div class="sm:col-span-2">
            <dt class="text-xs font-semibold uppercase text-slate-500">Electronic Consent Text</dt>
            <dd class="mt-0.5 rounded-lg bg-slate-50 p-3 text-xs text-slate-700">{s.consent_text}</dd>
          </div>
        </dl>

        {pdfStatus.note && (
          <div class="mt-4">
            <Alert tone="warning" message={pdfStatus.note} />
          </div>
        )}

        <div class="mt-5 flex flex-wrap items-center gap-3">
          <a
            href={`/drivers/${driverId}/contracts/${s.id}/pdf?preview=1`}
            target="_blank"
            rel="noopener"
            class="inline-flex h-10 items-center rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700"
          >
            Open PDF
          </a>
          <a
            href={`/drivers/${driverId}/contracts/${s.id}/pdf`}
            class="inline-flex h-10 items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            Download Signed Contract PDF
          </a>
          <SecondaryButton label="Back to Driver" href={`/drivers#driver-${driverId}`} />
        </div>

        {pdfStatus.pages.some((t) => t.trim()) && (
          <details class="mt-5 rounded-xl border border-slate-200 bg-slate-50/70" open>
            <summary class="cursor-pointer px-4 py-3 text-xs font-semibold text-brand-700 hover:bg-slate-100/70">
              Signed Contract Text Preview (verify content &amp; signature stamp)
            </summary>
            <div class="max-h-96 space-y-3 overflow-y-auto border-t border-slate-200 bg-white p-4">
              {pdfStatus.pages.map((txt, idx) => (
                <div>
                  {pdfStatus.pages.length > 1 && (
                    <div class="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      Page {idx + 1} of {pdfStatus.pages.length}
                    </div>
                  )}
                  <pre class="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-800">{txt}</pre>
                </div>
              ))}
            </div>
          </details>
        )}
      </Card>
    </Layout>,
  );
});
