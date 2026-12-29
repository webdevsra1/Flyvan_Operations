import { Hono } from 'hono';
import {
  DEFAULT_COMMISSION_BPS,
  MAX_BATCH_PDF_COUNT,
  MAX_BATCH_UPLOAD_BYTES,
  STATIONS,
  centsToDollars,
  dayNow,
  formatMoney,
  formatRatePercent,
  formatTorontoTimestamp,
  normalizedDriverCode,
  offsetDay,
  parseCents,
  parsePercentBps,
  routeDisplayNumber,
  shortDayLabel,
  validDay,
  weekStart,
  weekdayIndex,
  weekdayLabel,
  type Station,
} from '../lib/constants';
import { sealToR2, sha256Hex, unsealFromR2 } from '../lib/crypto';
import { csvEscapeCell, readValidatedPdf } from '../lib/validation';
import { getClientIp, type AppVariables, type AuthUser } from '../services/auth';
import { recordAudit } from '../services/audit';
import { sendInvoicePdfEmail } from '../services/email';
import {
  assignedVanDays,
  commissionForStation,
  crossStationVanDays,
  invoiceMath,
  invoicePresentation,
  loanedVanCreditsForWeek,
  loanedVanDatesForDriverWeek,
  type InvoiceRow,
} from '../services/invoices';
import {
  generateFlyvanInvoicePdf,
  generateFlyvanOperationsReportPdf,
  parseIntelcomInvoicePdf,
  type ReportPdfTableSection,
} from '../services/pdf';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, DataTable, Field, PrimaryButton, SecondaryButton, StatCard } from '../views/ui';

export const financeRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

function sumInvoiceMetrics(rows: InvoiceRow[]) {
  return rows.reduce(
    (acc, r) => {
      const m = invoiceMath(r);
      acc.intelcom += r.intelcom_cents;
      acc.commission += m.flyvan;
      acc.vans += m.vans;
      acc.wsib += m.wsib;
      acc.deductions += r.other_deductions_cents;
      acc.additions += r.additions_cents;
      acc.vanRentalCredit += m.vanRentalCredit;
      acc.net += m.payable;
      return acc;
    },
    { intelcom: 0, commission: 0, vans: 0, wsib: 0, deductions: 0, additions: 0, vanRentalCredit: 0, net: 0 },
  );
}

financeRoutes.get('/commission', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const commissionRowsRes = await c.env.DB.prepare('SELECT station, basis_points FROM station_commission').all<{
    station: Station;
    basis_points: number;
  }>();
  const rateMap = new Map(commissionRowsRes.results.map((r) => [r.station, r.basis_points]));
  const rates = STATIONS.map((s) => rateMap.get(s) ?? DEFAULT_COMMISSION_BPS[s]);
  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title="Station Commission Defaults"
      subtitle="Default rates apply to newly imported or created weekly invoices. Existing invoices keep their stored rate snapshot."
      user={user}
      activePath="/commission"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <div class="grid gap-6 sm:grid-cols-2">
        {STATIONS.map((station, idx) => (
          <Card title={station} subtitle={`Current default: ${formatRatePercent(rates[idx])}`}>
            <form method="post" action="/commission" class="space-y-4">
              <input type="hidden" name="station" value={station} />
              <Field label="Commission Percent (%)" required>
                <input
                  name="commission_percent"
                  type="number"
                  min={0}
                  max={100}
                  step="0.01"
                  required
                  value={(rates[idx] / 100).toFixed(2)}
                />
              </Field>
              <PrimaryButton label={`Save ${station} Rate`} />
            </form>
          </Card>
        ))}
      </div>
    </Layout>,
  );
});

financeRoutes.post('/commission', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const body = await c.req.parseBody();
  const station = String(body.station ?? '') as Station;
  const bps = parsePercentBps(String(body.commission_percent ?? ''));

  if (!STATIONS.includes(station) || bps === null) {
    return c.redirect('/commission?error=' + encodeURIComponent('Choose a valid station and commission between 0 and 100%.'));
  }

  await c.env.DB.prepare(
    'INSERT INTO station_commission (station, basis_points) VALUES (?, ?) ON CONFLICT(station) DO UPDATE SET basis_points = excluded.basis_points',
  )
    .bind(station, bps)
    .run();

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'commission_updated',
    targetType: 'station_commission',
    targetId: station,
    station,
    details: { basis_points: bps },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/commission?success=' + encodeURIComponent(`Updated ${station} default rate to ${formatRatePercent(bps)}.`));
});

financeRoutes.post('/invoices/import', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const formData = await c.req.formData();
  const rawFiles = formData.getAll('invoice');
  const files = rawFiles.filter((f): f is File => typeof f !== 'string' && f.size > 0);

  if (!files.length || files.length > MAX_BATCH_PDF_COUNT) {
    return c.redirect('/invoices?error=' + encodeURIComponent(`Choose 1 to ${MAX_BATCH_PDF_COUNT} Intelcom PDF invoices.`));
  }

  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  if (totalSize > MAX_BATCH_UPLOAD_BYTES) {
    return c.redirect('/invoices?error=' + encodeURIComponent('Total batch upload must be 30 MB or smaller.'));
  }

  const results: Array<[string, string, string, string, string, string]> = [];
  const allDrivers = (
    await c.env.DB.prepare("SELECT id, name, station, driver_code FROM drivers WHERE TRIM(driver_code) != ''").all<{
      id: number;
      name: string;
      station: Station;
      driver_code: string;
    }>()
  ).results;

  for (const file of files) {
    const filename = String(file.name || 'invoice.pdf').slice(0, 100);
    try {
      const pdfBytes = await readValidatedPdf(file);
      const source = await parseIntelcomInvoicePdf(pdfBytes);
      const matches = allDrivers.filter(
        (d) => d.station === source.station && normalizedDriverCode(d.driver_code) === normalizedDriverCode(source.code),
      );

      if (matches.length !== 1) {
        results.push([
          filename,
          source.week,
          source.station,
          source.code,
          formatMoney(source.amount),
          matches.length > 1 ? 'Duplicate driver IDs — review' : 'No matching driver ID — review',
        ]);
        continue;
      }

      const driver = matches[0];
      const existing = await c.env.DB.prepare(
        'SELECT id FROM invoice_checks WHERE driver_id = ? AND station = ? AND week_start = ?',
      )
        .bind(driver.id, source.station, source.week)
        .first();

      if (existing) {
        results.push([
          filename,
          source.week,
          source.station,
          `${driver.name} (${source.code})`,
          formatMoney(source.amount),
          'Already entered — kept existing',
        ]);
        continue;
      }

      const [days, bps, pdfSha, loanedCredits] = await Promise.all([
        assignedVanDays(c.env.DB, driver.id, source.station, source.week),
        commissionForStation(c.env.DB, source.station),
        sha256Hex(pdfBytes),
        loanedVanCreditsForWeek(c.env.DB, source.week),
      ]);
      const vanRentalCreditCents = loanedCredits.get(driver.id)?.creditCents ?? 0;

      const sourceR2Key = `invoices/source/${source.station}/${source.week}/${driver.id}-${pdfSha.slice(0, 12)}.pdf`;
      await sealToR2(
        c.env.FILES,
        sourceR2Key,
        pdfBytes,
        `invoice-source/${driver.id}/${source.week}`,
        c.env.DATA_KEY,
      );

      const res = await c.env.DB.prepare(
        `INSERT OR IGNORE INTO invoice_checks (
          driver_id, station, week_start, intelcom_cents, mini_days, cargo_days, electric_days,
          van_rental_credit_cents, source_reference, source_driver_code, source_pdf_r2_key, notes, recorded_at, commission_bps, parcel_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          driver.id,
          source.station,
          source.week,
          source.amount,
          days.mini_days,
          days.cargo_days,
          days.electric_days,
          vanRentalCreditCents,
          source.reference,
          source.code,
          sourceR2Key,
          source.note,
          new Date().toISOString(),
          bps,
          source.parcelCount,
        )
        .run();

      results.push([
        filename,
        source.week,
        source.station,
        `${driver.name} (${source.code})`,
        formatMoney(source.amount),
        res.meta.changes ? `Imported & archived${source.note ? ' · outside-week date flagged' : ''}` : 'Already entered — kept existing',
      ]);
    } catch {
      results.push([filename, '—', '—', '—', '—', 'Could not parse PDF — enter manually']);
    }
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'invoices_bulk_imported',
    targetType: 'invoice_checks',
    targetId: files.length,
    details: { files: files.length },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.html(
    <Layout
      title="Bulk Invoice Import Results"
      user={user}
      activePath="/invoices"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card
        title="Intelcom PDF Extraction Summary"
        subtitle="Matched PDFs have been saved and archived in R2. Unmatched or unreadable files were skipped."
        actions={<SecondaryButton label="Review Weekly Invoices" href="/invoices" />}
      >
        <DataTable
          headers={['File', 'Week', 'Station', 'Driver Match', 'Intelcom Total', 'Result']}
          rows={results}
        />
      </Card>
    </Layout>,
  );
});

financeRoutes.get('/invoices', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const requestedWeek = validDay(c.req.query('week')) ? c.req.query('week')! : dayNow();
  const week = weekStart(requestedWeek);

  const drivers = (
    await c.env.DB.prepare('SELECT id, name, driver_code, station, email FROM drivers ORDER BY station, name').all<{
      id: number;
      name: string;
      driver_code: string;
      station: Station;
      email: string;
    }>()
  ).results;

  const stationParam = c.req.query('station') ?? '';
  const stationFilter: 'All' | Station = STATIONS.includes(stationParam as Station)
    ? (stationParam as Station)
    : 'All';
  const filteredDrivers = stationFilter === 'All' ? drivers : drivers.filter((d) => d.station === stationFilter);
  const selectedId = Number(c.req.query('driver')) || filteredDrivers[0]?.id;
  const selectedDriver = filteredDrivers.find((d) => d.id === selectedId) ?? drivers.find((d) => d.id === selectedId) ?? null;

  const [existingRes, commissionRes, weekInvoicesRes] = await c.env.DB.batch([
    selectedDriver
      ? c.env.DB.prepare('SELECT * FROM invoice_checks WHERE driver_id = ? AND station = ? AND week_start = ?').bind(
          selectedDriver.id,
          selectedDriver.station,
          week,
        )
      : c.env.DB.prepare('SELECT NULL WHERE 0'),
    selectedDriver
      ? c.env.DB.prepare('SELECT basis_points FROM station_commission WHERE station = ?').bind(selectedDriver.station)
      : c.env.DB.prepare('SELECT NULL WHERE 0'),
    c.env.DB.prepare(
      `SELECT ic.*, d.name, d.driver_code, d.address
       FROM invoice_checks ic
       JOIN drivers d ON d.id = ic.driver_id
       WHERE ic.week_start = ?
       ORDER BY ic.station, d.name`,
    ).bind(week),
  ]);
  const existing = (existingRes.results[0] as InvoiceRow | undefined) ?? null;
  const defaultCommission = selectedDriver
    ? Number((commissionRes.results[0] as { basis_points: number } | undefined)?.basis_points ?? DEFAULT_COMMISSION_BPS[selectedDriver.station])
    : 1500;
  const [suggested, otherStationDays, loanedCredits] = await Promise.all([
    selectedDriver
      ? assignedVanDays(c.env.DB, selectedDriver.id, selectedDriver.station, week)
      : Promise.resolve({ mini_days: 0, cargo_days: 0, electric_days: 0 }),
    selectedDriver
      ? crossStationVanDays(c.env.DB, selectedDriver.id, selectedDriver.station, week)
      : Promise.resolve([]),
    loanedVanCreditsForWeek(c.env.DB, week),
  ]);
  const selectedLoaned = selectedDriver ? (loanedCredits.get(selectedDriver.id) ?? null) : null;

  const rows = weekInvoicesRes.results as InvoiceRow[];
  const unenteredLoaned = Array.from(loanedCredits.values()).filter(
    (l) =>
      (stationFilter === 'All' || l.station === stationFilter) &&
      !rows.some((r) => r.driver_id === l.driverId && r.station === l.station),
  );
  const totals = sumInvoiceMetrics(rows);
  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title="Weekly Intelcom Invoices"
      subtitle="Bulk import Intelcom PDFs, verify vehicle charges & adjustments, and generate Flyvan driver invoices."
      user={user}
      activePath="/invoices"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <div class="grid gap-6 lg:grid-cols-2">
        <Card
          title="Bulk Upload Intelcom PDFs"
          subtitle="Up to 20 PDFs (30 MB total). Matched by exact station + normalized Driver ID and archived securely."
        >
          <form
            method="post"
            action="/invoices/import"
            enctype="multipart/form-data"
            class="space-y-4"
            data-loading-text="Parsing & archiving Intelcom PDFs..."
          >
            <Field label="Intelcom PDF Invoices" required>
              <div
                data-dropzone
                class="rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/70 p-4 transition"
              >
                <input name="invoice" type="file" accept="application/pdf,.pdf" multiple required class="text-sm" />
                <p data-file-summary class="mt-2 text-xs text-slate-500">
                  Drag &amp; drop up to 20 PDF files here (max 5 MB each, 30 MB total), or click to browse.
                </p>
              </div>
            </Field>
            <PrimaryButton label="Upload & Match Invoices" />
          </form>
        </Card>

        <Card title="Select Driver & Week to Review" subtitle={`Selected week: ${week} to ${offsetDay(week, 6)}`}>
          <form method="get" action="/invoices" class="space-y-4">
            <div class="grid gap-3 sm:grid-cols-2">
              <Field label="Week Date (Monday auto-selected)" required>
                <input name="week" type="date" required value={week} />
              </Field>
              <Field label="Station Filter">
                <select name="station">
                  <option value="All" selected={stationFilter === 'All'}>All Stations</option>
                  {STATIONS.map((s) => (
                    <option value={s} selected={stationFilter === s}>{s}</option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="Driver" required>
              <select name="driver">
                {filteredDrivers.map((d) => {
                  const loaned = loanedCredits.get(d.id);
                  return (
                    <option value={String(d.id)} selected={d.id === selectedDriver?.id}>
                      {d.station} · {d.name} ({d.driver_code || 'ID missing'})
                      {loaned ? ` · Loaned Van +${formatMoney(loaned.creditCents)}` : ''}
                    </option>
                  );
                })}
              </select>
            </Field>
            <PrimaryButton label="Load Driver Calculation" />
          </form>
        </Card>
      </div>

      {selectedDriver && (
        <Card
          title={`${selectedDriver.name} · ${selectedDriver.station}`}
          subtitle={`Station default commission: ${formatRatePercent(defaultCommission)} · Mini $60, Cargo $75, Electric $90/day · WSIB 2%`}
          actions={
            <div class="flex flex-wrap gap-2">
              {existing?.source_pdf_r2_key && (
                <SecondaryButton label="Source Intelcom PDF" href={`/invoices/${existing.id}/source.pdf`} />
              )}
              {existing?.checked === 1 && (
                <>
                  <SecondaryButton label="View Flyvan Invoice" href={`/invoices/${existing.id}`} />
                  <a
                    href={`/invoices/${existing.id}.pdf`}
                    class="inline-flex h-10 items-center rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white hover:bg-brand-700"
                  >
                    Download Flyvan PDF
                  </a>
                  {selectedDriver.email && (
                    <form method="post" action={`/invoices/${existing.id}/email`}>
                      <button
                        type="submit"
                        class="inline-flex h-10 items-center rounded-lg border border-brand-200 bg-brand-50 px-3.5 text-xs font-semibold text-brand-700 hover:bg-brand-100 cursor-pointer"
                      >
                        Email PDF
                      </button>
                    </form>
                  )}
                </>
              )}
            </div>
          }
        >
          {otherStationDays.length > 0 && (
            <Alert
              tone="warning"
              title="Cross-station van usage detected this week"
              message={`${selectedDriver.name} also used a company/rental/loaned van at another station (${otherStationDays
                .map((d) => `${d.day} · ${d.station} ${d.vehicle_type}`)
                .join(', ')}). Confirm whether those van days belong here or on a separate station invoice.`}
            />
          )}

          {selectedLoaned && (
            <Alert
              tone="success"
              title="Post-WSIB Loaned Van Rental Earnings Detected"
              message={`${selectedLoaned.summary}: ${formatMoney(selectedLoaned.creditCents)} pre-filled below (added after WSIB so the rental amount goes directly to ${selectedDriver.name}).`}
            />
          )}

          {existing ? (
            <div class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm">
              <span>
                Current calculated net pay: <strong class="text-base text-brand-700">{formatMoney(invoiceMath(existing).payable)}</strong>
              </span>
              <Badge text={existing.checked ? 'Ready to pay' : 'Needs review'} tone={existing.checked ? 'green' : 'amber'} />
            </div>
          ) : (
            <Alert
              tone="info"
              message={
                selectedLoaned
                  ? 'No Intelcom invoice imported for this driver/week. Intelcom Total is pre-filled at $0.00 so you can pay out their loaned van earnings.'
                  : 'No entry saved for this driver/week yet. Pre-filled van days come from dispatch routes and splits.'
              }
            />
          )}

          <form method="post" action="/invoices" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <input type="hidden" name="driver_id" value={String(selectedDriver.id)} />
            <Field label="Week Starting (Monday)" required>
              <input name="week_start" type="date" required value={week} />
            </Field>
            <Field label="Intelcom Driver ID">
              <input
                name="source_driver_code"
                type="text"
                maxlength={40}
                value={existing?.source_driver_code ?? selectedDriver.driver_code ?? ''}
              />
            </Field>
            <Field label="Intelcom Total ($)" required>
              <input
                name="intelcom_dollars"
                type="number"
                min={0}
                step="0.01"
                required
                value={existing ? centsToDollars(existing.intelcom_cents) : selectedLoaned ? '0.00' : ''}
              />
            </Field>
            <Field label="Commission (%)" required>
              <input
                name="commission_percent"
                type="number"
                min={0}
                max={100}
                step="0.01"
                required
                value={((existing?.commission_bps ?? defaultCommission) / 100).toFixed(2)}
              />
            </Field>
            <Field label="Parcel Count">
              <input
                name="parcel_count"
                type="number"
                min={0}
                max={100000}
                value={existing?.parcel_count !== null && existing?.parcel_count !== undefined ? String(existing.parcel_count) : ''}
              />
            </Field>
            <Field label="Mini Days" required>
              <input name="mini_days" type="number" min={0} max={7} required value={String(existing?.mini_days ?? suggested.mini_days)} />
            </Field>
            <Field label="Cargo Days" required>
              <input name="cargo_days" type="number" min={0} max={7} required value={String(existing?.cargo_days ?? suggested.cargo_days)} />
            </Field>
            <Field label="Electric Days" required>
              <input name="electric_days" type="number" min={0} max={7} required value={String(existing?.electric_days ?? suggested.electric_days)} />
            </Field>
            <Field label="Mini Daily Rate ($)" required>
              <input name="mini_rate" type="number" min={0} max={1000} step="0.01" required value={existing ? centsToDollars(existing.mini_rate_cents) : '60.00'} />
            </Field>
            <Field label="Cargo Daily Rate ($)" required>
              <input name="cargo_rate" type="number" min={0} max={1000} step="0.01" required value={existing ? centsToDollars(existing.cargo_rate_cents) : '75.00'} />
            </Field>
            <Field label="Electric Daily Rate ($)" required>
              <input name="electric_rate" type="number" min={0} max={1000} step="0.01" required value={existing ? centsToDollars(existing.electric_rate_cents) : '90.00'} />
            </Field>
            <Field label="Other Deductions ($)" required hint="e.g. gas advances">
              <input name="other_deductions" type="number" min={0} step="0.01" required value={existing ? centsToDollars(existing.other_deductions_cents) : '0.00'} />
            </Field>
            <Field label="Additions ($)" required hint="e.g. bonuses">
              <input name="additions" type="number" min={0} step="0.01" required value={existing ? centsToDollars(existing.additions_cents) : '0.00'} />
            </Field>
            <Field
              label="Loaned Van (Post-WSIB $)"
              required
              hint={selectedLoaned ? selectedLoaned.summary : 'Paid to owner after WSIB'}
            >
              <input
                name="van_rental_credit"
                type="number"
                min={0}
                step="0.01"
                required
                value={centsToDollars(existing ? (existing.van_rental_credit_cents ?? 0) : (selectedLoaned?.creditCents ?? 0))}
              />
            </Field>
            <Field label="Intelcom Reference">
              <input name="source_reference" type="text" maxlength={100} value={existing?.source_reference ?? ''} />
            </Field>
            <Field label="Review Status" required>
              <select name="review_status">
                <option value="no" selected={!existing?.checked}>Needs review</option>
                <option value="yes" selected={existing?.checked === 1}>Ready to pay</option>
              </select>
            </Field>
            <Field label="Notes" className="sm:col-span-2 lg:col-span-4">
              <input name="notes" type="text" maxlength={500} value={existing?.notes ?? ''} />
            </Field>
            <div class="sm:col-span-2 lg:col-span-4">
              <PrimaryButton label="Save Weekly Calculation" />
            </div>
          </form>
        </Card>
      )}

      <Card
        title={`Week Overview · ${week} to ${offsetDay(week, 6)}`}
        actions={<SecondaryButton label="Open Payment Report" href={`/payments?week=${week}`} />}
      >
        <div class="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
          <StatCard label="Intelcom" value={formatMoney(totals.intelcom)} />
          <StatCard label="Commission" value={formatMoney(totals.commission)} tone="brand" />
          <StatCard label="Vehicles" value={formatMoney(totals.vans)} />
          <StatCard label="WSIB" value={formatMoney(totals.wsib)} />
          <StatCard label="Deductions" value={formatMoney(totals.deductions)} />
          <StatCard label="Additions" value={formatMoney(totals.additions)} />
          <StatCard label="Loaned Van" value={formatMoney(totals.vanRentalCredit)} />
          <StatCard label="Driver Net" value={formatMoney(totals.net)} tone="success" />
        </div>

        {rows.length === 0 && unenteredLoaned.length === 0 ? (
          <p class="text-sm text-slate-500">No invoices entered for this week yet.</p>
        ) : (
          <div class="space-y-3">
            <div class="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200 pb-3">
              <Field label="Find Invoice" className="min-w-[200px] flex-1">
                <input
                  type="search"
                  data-filter-search="invoices"
                  placeholder="Driver name, ID, or station..."
                />
              </Field>
              <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Invoice status filters">
                {(['All', ...STATIONS] as const).map((st) => (
                  <button
                    type="button"
                    data-filter-station="invoices"
                    data-station-val={st.toLowerCase()}
                    aria-pressed={st === 'All' ? 'true' : 'false'}
                    class={`rounded-md border px-2.5 py-1 text-xs font-semibold transition cursor-pointer ${
                      st === 'All'
                        ? 'border-brand-600 bg-brand-600 text-white'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {st === 'All' ? 'All Stations' : st}
                  </button>
                ))}
                {[
                  ['all', 'All'],
                  ['review', 'To Review'],
                  ['ready', 'Ready to Pay'],
                ].map(([key, label]) => (
                  <button
                    type="button"
                    data-filter-chip="invoices"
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
                <span class="ml-1 text-xs text-slate-500">
                  <strong data-filter-count="invoices">{rows.length + unenteredLoaned.length}</strong> shown
                </span>
              </div>
            </div>

            <div data-table-wrap class="overflow-x-auto rounded-xl border border-slate-200">
              <table data-sort-table="1" class="min-w-full divide-y divide-slate-200 text-left text-sm">
                <thead class="bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-600">
                  <tr>
                    {['Station', 'Driver', 'ID', 'Intelcom', 'Flyvan', 'Vehicles', 'Ded.', 'Add.', 'WSIB', 'Loaned Van', 'Net Pay', 'Status', 'PDF'].map((h, colIdx) => (
                      <th scope="col" class="whitespace-nowrap px-3.5 py-2.5">
                        {h === 'PDF' ? (
                          h
                        ) : (
                          <button
                            type="button"
                            data-sort-th={String(colIdx)}
                            class="inline-flex items-center gap-1 font-semibold uppercase tracking-wider text-inherit hover:text-brand-700 cursor-pointer"
                          >
                            <span>{h}</span>
                            <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-60">⇅</span>
                          </button>
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 bg-white">
                  {rows.map((r) => {
                    const m = invoiceMath(r);
                    const idDiff =
                      r.source_driver_code &&
                      normalizedDriverCode(r.source_driver_code) !== normalizedDriverCode(r.driver_code);
                    const tags = `all ${r.checked ? 'ready' : 'review'}`;
                    const searchBlob = `${r.station} ${r.name} ${r.driver_code} ${r.source_driver_code}`.toLowerCase();
                    return (
                      <tr
                        data-filter-item="invoices"
                        data-station={r.station.toLowerCase()}
                        data-tags={tags}
                        data-search={searchBlob}
                        class="hover:bg-slate-50/70"
                      >
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{r.station}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top">
                          <a href={`/invoices?week=${week}&driver=${r.driver_id}`} class="font-semibold text-brand-700 hover:underline">
                            {r.name}
                          </a>
                        </td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">
                          {`${r.driver_code || '—'}${idDiff ? ` (Intelcom: ${r.source_driver_code})` : ''}`}
                        </td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{formatMoney(r.intelcom_cents)}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{formatMoney(m.flyvan)}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{formatMoney(m.vans)}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{formatMoney(r.other_deductions_cents)}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{formatMoney(r.additions_cents)}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{formatMoney(m.wsib)}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{formatMoney(m.vanRentalCredit)}</td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-900">
                          <strong>{formatMoney(m.payable)}</strong>
                        </td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top">
                          <Badge text={r.checked ? 'Ready to pay' : 'Review'} tone={r.checked ? 'green' : 'amber'} />
                        </td>
                        <td class="whitespace-nowrap px-3.5 py-2.5 align-top">
                          {r.checked ? (
                            <a href={`/invoices/${r.id}.pdf`} class="text-xs font-semibold text-brand-700 hover:underline">
                              PDF
                            </a>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {unenteredLoaned.map((l) => (
                    <tr
                      data-filter-item="invoices"
                      data-station={l.station.toLowerCase()}
                      data-tags="all review"
                      data-search={`${l.station} ${l.driverName} ${l.driverCode} ${l.vanName} loaned`.toLowerCase()}
                      class="bg-emerald-50/40 hover:bg-emerald-50/70"
                    >
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{l.station}</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top">
                        <a href={`/invoices?week=${week}&driver=${l.driverId}`} class="font-semibold text-brand-700 hover:underline">
                          {l.driverName}
                        </a>
                        <div class="text-xs text-emerald-700">{l.summary}</div>
                      </td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-800">{l.driverCode || '—'}</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-500">$0.00</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-500">$0.00</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-500">$0.00</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-500">$0.00</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-500">$0.00</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-500">$0.00</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top font-semibold text-emerald-700">
                        {formatMoney(l.creditCents)}
                      </td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top text-slate-900">
                        <strong>{formatMoney(l.creditCents)}</strong>
                      </td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top">
                        <Badge text="Loaned van pending" tone="amber" />
                      </td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 align-top">
                        <a href={`/invoices?week=${week}&driver=${l.driverId}`} class="text-xs font-semibold text-brand-700 hover:underline">
                          Review &amp; Save →
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Card>
    </Layout>,
  );
});

financeRoutes.post('/invoices', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const body = await c.req.parseBody();
  const driverId = Number(body.driver_id);
  const driver = await c.env.DB.prepare('SELECT id, name, driver_code, station, address FROM drivers WHERE id = ?')
    .bind(driverId)
    .first<{ id: number; name: string; driver_code: string; station: Station; address: string }>();

  const week = String(body.week_start ?? '');
  const intelcomCents = parseCents(String(body.intelcom_dollars ?? ''));
  const bps = parsePercentBps(String(body.commission_percent ?? ''));
  const parcelStr = String(body.parcel_count ?? '').trim();
  const parcels = parcelStr ? Number(parcelStr) : null;
  const miniDays = Number(body.mini_days);
  const cargoDays = Number(body.cargo_days);
  const electricDays = Number(body.electric_days);
  const miniRate = parseCents(String(body.mini_rate ?? ''));
  const cargoRate = parseCents(String(body.cargo_rate ?? ''));
  const electricRate = parseCents(String(body.electric_rate ?? ''));
  const otherDed = parseCents(String(body.other_deductions ?? ''));
  const additions = parseCents(String(body.additions ?? ''));
  const vanRentalCredit = parseCents(String(body.van_rental_credit ?? '0'));
  const sourceRef = String(body.source_reference ?? '').trim();
  const sourceCode = String(body.source_driver_code ?? '').trim();
  const notes = String(body.notes ?? '').trim();
  const reviewStatus = String(body.review_status ?? 'no');

  const dayCounts = [miniDays, cargoDays, electricDays];
  const rates = [miniRate, cargoRate, electricRate];

  if (
    !driver ||
    !validDay(week) ||
    weekStart(week) !== week ||
    intelcomCents === null ||
    bps === null ||
    otherDed === null ||
    additions === null ||
    vanRentalCredit === null ||
    (parcels !== null && (!Number.isInteger(parcels) || parcels < 0 || parcels > 100000)) ||
    dayCounts.some((n) => !Number.isInteger(n) || n < 0 || n > 7) ||
    rates.some((r) => r === null || r > 100000) ||
    sourceRef.length > 100 ||
    sourceCode.length > 40 ||
    notes.length > 500 ||
    !['yes', 'no'].includes(reviewStatus)
  ) {
    return c.redirect(`/invoices?week=${encodeURIComponent(week || dayNow())}&driver=${driverId}&error=${encodeURIComponent('Check Monday week start, commission, dollar amounts, van days, and notes.')}`);
  }

  const calc = invoiceMath({
    intelcom_cents: intelcomCents,
    commission_bps: bps,
    mini_days: miniDays,
    cargo_days: cargoDays,
    electric_days: electricDays,
    mini_rate_cents: miniRate!,
    cargo_rate_cents: cargoRate!,
    electric_rate_cents: electricRate!,
    other_deductions_cents: otherDed,
    additions_cents: additions,
    van_rental_credit_cents: vanRentalCredit,
  });

  if (reviewStatus === 'yes' && calc.payable < 0) {
    return c.redirect(`/invoices?week=${week}&driver=${driverId}&error=${encodeURIComponent('Cannot mark Ready to pay when calculated net pay is negative.')}`);
  }

  if (
    reviewStatus === 'yes' &&
    sourceCode &&
    normalizedDriverCode(sourceCode) !== normalizedDriverCode(driver.driver_code) &&
    !notes
  ) {
    return c.redirect(`/invoices?week=${week}&driver=${driverId}&error=${encodeURIComponent('Explain the Driver ID difference in Notes before marking Ready to pay.')}`);
  }

  const previous = await c.env.DB.prepare(
    'SELECT id, finalized_at FROM invoice_checks WHERE driver_id = ? AND station = ? AND week_start = ?',
  )
    .bind(driverId, driver.station, week)
    .first<{ id: number; finalized_at: string | null }>();

  const now = new Date().toISOString();
  const checked = reviewStatus === 'yes' ? 1 : 0;
  const finalizedAt = checked ? previous?.finalized_at || now : null;

  await c.env.DB.prepare(
    `INSERT INTO invoice_checks (
      driver_id, station, week_start, intelcom_cents, mini_days, cargo_days, electric_days,
      mini_rate_cents, cargo_rate_cents, electric_rate_cents, other_deductions_cents, additions_cents,
      van_rental_credit_cents, source_reference, notes, source_driver_code, checked, recorded_at, commission_bps, parcel_count, finalized_at, reviewed_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(driver_id, station, week_start) DO UPDATE SET
       intelcom_cents = excluded.intelcom_cents, mini_days = excluded.mini_days, cargo_days = excluded.cargo_days,
       electric_days = excluded.electric_days, mini_rate_cents = excluded.mini_rate_cents,
       cargo_rate_cents = excluded.cargo_rate_cents, electric_rate_cents = excluded.electric_rate_cents,
       other_deductions_cents = excluded.other_deductions_cents, additions_cents = excluded.additions_cents,
       van_rental_credit_cents = excluded.van_rental_credit_cents,
       source_reference = excluded.source_reference, notes = excluded.notes,
       source_driver_code = excluded.source_driver_code, checked = excluded.checked,
       recorded_at = excluded.recorded_at, commission_bps = excluded.commission_bps,
       parcel_count = excluded.parcel_count, finalized_at = excluded.finalized_at, reviewed_by = excluded.reviewed_by`,
  )
    .bind(
      driverId,
      driver.station,
      week,
      intelcomCents,
      miniDays,
      cargoDays,
      electricDays,
      miniRate,
      cargoRate,
      electricRate,
      otherDed,
      additions,
      vanRentalCredit,
      sourceRef,
      notes,
      sourceCode,
      checked,
      now,
      bps,
      parcels,
      finalizedAt,
      user.id,
    )
    .run();

  const saved = await c.env.DB.prepare(
    `SELECT ic.*, d.name, d.driver_code, d.address
     FROM invoice_checks ic
     JOIN drivers d ON d.id = ic.driver_id
     WHERE ic.driver_id = ? AND ic.station = ? AND ic.week_start = ?`,
  )
    .bind(driverId, driver.station, week)
    .first<InvoiceRow>();

  if (saved && checked === 1) {
    if ((saved.van_rental_credit_cents ?? 0) > 0) {
      saved.loaned_van_dates = await loanedVanDatesForDriverWeek(c.env.DB, driverId, week);
    }
    const pdfBytes = await generateFlyvanInvoicePdf(saved, c.env.BILL_TO_ADDRESS ?? '');
    const genKey = `invoices/generated/${saved.id}-${Date.now()}.pdf`;
    await sealToR2(c.env.FILES, genKey, pdfBytes, `invoice-generated/${saved.id}`, c.env.DATA_KEY);
    await c.env.DB.prepare('UPDATE invoice_checks SET generated_pdf_r2_key = ? WHERE id = ?')
      .bind(genKey, saved.id)
      .run();
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: checked ? 'invoice_marked_ready' : 'invoice_saved',
    targetType: 'invoice_check',
    targetId: saved?.id ?? `${driverId}:${week}`,
    station: driver.station,
    details: { week, payable_cents: calc.payable, checked: checked === 1 },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(`/invoices?week=${week}&driver=${driverId}&success=${encodeURIComponent('Weekly calculation saved.')}`);
});

financeRoutes.post('/invoices/:id/email', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare(
    `SELECT ic.*, d.name, d.driver_code, d.address, d.email
     FROM invoice_checks ic
     JOIN drivers d ON d.id = ic.driver_id
     WHERE ic.id = ? AND ic.checked = 1`,
  )
    .bind(id)
    .first<InvoiceRow & { email: string }>();

  if (!row) {
    return c.redirect('/invoices?error=' + encodeURIComponent('Only Ready-to-pay invoices can be emailed.'));
  }

  let pdfBytes: Uint8Array | null = null;
  if (row.generated_pdf_r2_key) {
    pdfBytes = await unsealFromR2(c.env.FILES, row.generated_pdf_r2_key, `invoice-generated/${row.id}`, c.env.DATA_KEY);
  }
  if (!pdfBytes) {
    if ((row.van_rental_credit_cents ?? 0) > 0) {
      row.loaned_van_dates = await loanedVanDatesForDriverWeek(c.env.DB, row.driver_id, row.week_start);
    }
    pdfBytes = await generateFlyvanInvoicePdf(row, c.env.BILL_TO_ADDRESS ?? '');
  }

  const m = invoiceMath(row);
  const weekEnd = offsetDay(row.week_start, 6);
  const result = await sendInvoicePdfEmail({
    env: c.env,
    to: row.email,
    driverName: row.name,
    weekStart: row.week_start,
    weekEnd,
    netPay: formatMoney(m.payable),
    attachment: {
      filename: `Flyvan-Invoice-${row.week_start}-${row.driver_code || row.driver_id}.pdf`,
      bytes: pdfBytes,
    },
  });

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: result.sent ? 'invoice_emailed' : 'invoice_email_skipped',
    targetType: 'invoice_check',
    targetId: id,
    station: row.station,
    details: { to: row.email, reason: result.reason ?? null },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  if (result.sent) {
    return c.redirect(
      `/invoices?week=${row.week_start}&driver=${row.driver_id}&success=${encodeURIComponent(`Emailed statement PDF to ${row.email}.`)}`,
    );
  }
  return c.redirect(
    `/invoices?week=${row.week_start}&driver=${row.driver_id}&error=${encodeURIComponent(result.reason || 'Could not email invoice.')}`,
  );
});

financeRoutes.get('/invoices/:id/source.pdf', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT driver_id, week_start, source_pdf_r2_key FROM invoice_checks WHERE id = ?')
    .bind(id)
    .first<{ driver_id: number; week_start: string; source_pdf_r2_key: string | null }>();
  if (!row?.source_pdf_r2_key) return c.text('Source PDF not archived for this entry.', 404);

  const bytes = await unsealFromR2(
    c.env.FILES,
    row.source_pdf_r2_key,
    `invoice-source/${row.driver_id}/${row.week_start}`,
    c.env.DATA_KEY,
  );
  if (!bytes) return c.text('Stored source PDF unavailable.', 404);

  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="intelcom-source-${row.week_start}-${id}.pdf"`,
      'Content-Length': String(bytes.byteLength),
    },
  });
});

financeRoutes.get('/invoices/:idParam', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const rawParam = c.req.param('idParam');
  const match = rawParam.match(/^(\d+)(\.pdf)?$/);
  if (!match) return c.text('Invoice not found.', 404);

  const id = Number(match[1]);
  const isPdf = Boolean(match[2]);

  const row = await c.env.DB.prepare(
    `SELECT ic.*, d.name, d.driver_code, d.address
     FROM invoice_checks ic
     JOIN drivers d ON d.id = ic.driver_id
     WHERE ic.id = ?`,
  )
    .bind(id)
    .first<InvoiceRow>();

  if (!row) return c.text('Invoice not found.', 404);
  if (!row.checked) return c.text('Review and mark this invoice Ready to pay before generating it.', 403);

  if ((row.van_rental_credit_cents ?? 0) > 0) {
    row.loaned_van_dates = await loanedVanDatesForDriverWeek(c.env.DB, row.driver_id, row.week_start);
  }

  if (isPdf) {
    let bytes: Uint8Array | null = null;
    if (row.generated_pdf_r2_key) {
      bytes = await unsealFromR2(
        c.env.FILES,
        row.generated_pdf_r2_key,
        `invoice-generated/${row.id}`,
        c.env.DATA_KEY,
      );
    }
    if (!bytes) {
      bytes = await generateFlyvanInvoicePdf(row, c.env.BILL_TO_ADDRESS ?? '');
    }

    return new Response(bytes, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="flyvan-invoice-${row.week_start}-${row.id}.pdf"`,
        'Content-Length': String(bytes.byteLength),
      },
    });
  }

  const p = invoicePresentation(row);
  const tableRows = [
    [row.station, p.quantity, formatMoney(p.afterCommission)],
    ...p.charges.map(([label, count, amount]) => [
      label,
      count === '' ? '—' : String(count),
      `${amount < 0 ? '- ' : ''}${formatMoney(Math.abs(amount))}`,
    ]),
    [<strong>TOTAL AMOUNT</strong>, '', <strong>{formatMoney(p.m.payable)}</strong>],
  ];

  return c.html(
    <Layout
      title={`Flyvan Driver Invoice · ${p.reference}`}
      user={user}
      activePath="/invoices"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <div class="flex flex-wrap gap-3 no-print">
        <a
          href={`/invoices/${row.id}.pdf`}
          class="inline-flex items-center rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700"
        >
          Download PDF
        </a>
        <SecondaryButton label="Print Page" dataPrint />
        <SecondaryButton label="Back to Review" href={`/invoices?week=${row.week_start}&driver=${row.driver_id}`} />
      </div>

      <Card title={`INVOICE · ${p.reference}`}>
        <div class="mb-4 grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <div class="font-bold text-slate-900">
              {row.driver_code || 'Driver ID pending'} · {row.name}
            </div>
            <div class="whitespace-pre-line text-slate-600">{row.address || 'Address not on file'}</div>
          </div>
          <div class="sm:text-right">
            <div class="font-bold text-slate-900">Bill To: Flyvan Express</div>
            {c.env.BILL_TO_ADDRESS && <div class="text-slate-600">{c.env.BILL_TO_ADDRESS}</div>}
            <div class="mt-2 text-xs text-slate-500">
              Week {p.weekNumber}: {row.week_start} to {p.end} · Date: {p.date}
            </div>
          </div>
        </div>

        <p class="mb-4 text-xs text-slate-600">
          Intelcom total {formatMoney(row.intelcom_cents)} − Flyvan commission {formatRatePercent(row.commission_bps)} (
          {formatMoney(p.m.flyvan)}) = <strong>{formatMoney(p.afterCommission)}</strong>
        </p>

        <DataTable headers={['Station / Item', 'Quantity', 'Amount']} rows={tableRows} />

        <div class="mt-4 space-y-1 text-xs text-slate-500">
          <p>All amounts in CAD. Confirm tax/HST treatment before issuing.</p>
          <p>Intelcom reference: {row.source_reference || 'not recorded'}</p>
        </div>
      </Card>
    </Layout>,
  );
});

financeRoutes.get('/accounts', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const today = dayNow();
  const periodParam = c.req.query('period') ?? 'weekly';
  const period = ['weekly', 'monthly', 'yearly'].includes(periodParam) ? periodParam : 'weekly';
  const week = weekStart(validDay(c.req.query('week')) ? c.req.query('week')! : today);
  const monthParam = c.req.query('month') ?? '';
  const month = /^\d{4}-(?:0[1-9]|1[0-2])$/.test(monthParam) ? monthParam : today.slice(0, 7);
  const yearParam = c.req.query('year') ?? '';
  const year = /^20\d{2}$/.test(yearParam) ? yearParam : today.slice(0, 4);

  const from = period === 'weekly' ? week : period === 'monthly' ? `${month}-01` : `${year}-01-01`;
  const to =
    period === 'weekly'
      ? week
      : period === 'monthly'
        ? new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10)
        : `${year}-12-31`;

  const invoices = (
    await c.env.DB.prepare(
      `SELECT ic.*, d.name, d.driver_code, d.address
       FROM invoice_checks ic
       JOIN drivers d ON d.id = ic.driver_id
       WHERE ic.week_start BETWEEN ? AND ?
       ORDER BY ic.week_start, ic.station, d.name`,
    )
      .bind(from, to)
      .all<InvoiceRow>()
  ).results;

  const overall = sumInvoiceMetrics(invoices);

  return c.html(
    <Layout
      title="Accounts Report"
      subtitle="Aggregated Intelcom receipts, commissions, vehicle charges, WSIB, and driver net payables."
      user={user}
      activePath="/accounts"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card title="Select Period" className="no-print">
        <div class="grid gap-4 md:grid-cols-3">
          <form method="get" action="/accounts" class="flex items-end gap-2">
            <input type="hidden" name="period" value="weekly" />
            <Field label="Weekly (Monday)" className="flex-1">
              <input name="week" type="date" required value={week} />
            </Field>
            <PrimaryButton label="Weekly" />
          </form>
          <form method="get" action="/accounts" class="flex items-end gap-2">
            <input type="hidden" name="period" value="monthly" />
            <Field label="Monthly" className="flex-1">
              <input name="month" type="month" required value={month} />
            </Field>
            <PrimaryButton label="Monthly" />
          </form>
          <form method="get" action="/accounts" class="flex items-end gap-2">
            <input type="hidden" name="period" value="yearly" />
            <Field label="Yearly" className="flex-1">
              <input name="year" type="number" min={2000} max={2099} required value={year} />
            </Field>
            <PrimaryButton label="Yearly" />
          </form>
        </div>
      </Card>

      <Card
        title={`${from} to ${period === 'weekly' ? offsetDay(week, 6) : to}`}
        subtitle={`${invoices.length} driver invoices. Weeks spanning months are grouped by Monday start date.`}
        actions={<SecondaryButton label="Print / Save PDF" dataPrint />}
      >
        <div class="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
          <StatCard label="Intelcom" value={formatMoney(overall.intelcom)} />
          <StatCard label="Commission" value={formatMoney(overall.commission)} tone="brand" />
          <StatCard label="Vehicles" value={formatMoney(overall.vans)} />
          <StatCard label="WSIB" value={formatMoney(overall.wsib)} />
          <StatCard label="Deductions" value={formatMoney(overall.deductions)} />
          <StatCard label="Additions" value={formatMoney(overall.additions)} />
          <StatCard label="Loaned Van" value={formatMoney(overall.vanRentalCredit)} />
          <StatCard label="Driver Net" value={formatMoney(overall.net)} tone="success" />
        </div>
      </Card>

      <div class="grid gap-6 lg:grid-cols-2">
        {STATIONS.map((st) => {
          const stMetrics = sumInvoiceMetrics(invoices.filter((r) => r.station === st));
          return (
            <Card title={st}>
              <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <StatCard label="Intelcom" value={formatMoney(stMetrics.intelcom)} />
                <StatCard label="Commission" value={formatMoney(stMetrics.commission)} tone="brand" />
                <StatCard label="Vehicles" value={formatMoney(stMetrics.vans)} />
                <StatCard label="WSIB" value={formatMoney(stMetrics.wsib)} />
                <StatCard label="Loaned Van" value={formatMoney(stMetrics.vanRentalCredit)} />
                <StatCard label="Driver Net" value={formatMoney(stMetrics.net)} tone="success" />
              </div>
            </Card>
          );
        })}
      </div>

      <Card title="Driver Detail">
        {invoices.length === 0 ? (
          <p class="text-sm text-slate-500">No invoices entered for this period.</p>
        ) : (
          <DataTable
            headers={['Week', 'Station', 'Driver', 'ID', 'Intelcom', 'Comm.', 'Vehicles', 'Ded.', 'Add.', 'WSIB', 'Loaned Van', 'Net Pay', 'Status']}
            rows={invoices.map((r) => {
              const m = invoiceMath(r);
              return [
                r.week_start,
                r.station,
                r.name,
                r.driver_code || '—',
                formatMoney(r.intelcom_cents),
                formatMoney(m.flyvan),
                formatMoney(m.vans),
                formatMoney(r.other_deductions_cents),
                formatMoney(r.additions_cents),
                formatMoney(m.wsib),
                formatMoney(m.vanRentalCredit),
                <strong>{formatMoney(m.payable)}</strong>,
                <Badge text={r.checked ? 'Ready' : 'Review'} tone={r.checked ? 'green' : 'amber'} />,
              ];
            })}
          />
        )}
      </Card>
    </Layout>,
  );
});

financeRoutes.get('/payments.csv', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const week = weekStart(validDay(c.req.query('week')) ? c.req.query('week')! : dayNow());
  const approved = (
    await c.env.DB.prepare(
      `SELECT ic.*, d.name, d.driver_code, d.address
       FROM invoice_checks ic
       JOIN drivers d ON d.id = ic.driver_id
       WHERE ic.week_start = ? AND ic.checked = 1
       ORDER BY ic.station, d.name`,
    )
      .bind(week)
      .all<InvoiceRow>()
  ).results;

  const lines: Array<Array<string | number>> = [
    ['Station', 'Driver', 'Driver ID', 'Intelcom total', 'Flyvan commission', 'Vehicle charge', 'Other deductions', 'Additions', 'WSIB', 'Net pay', 'Loaned van earnings'],
    ...approved.map((r) => {
      const m = invoiceMath(r);
      return [
        r.station,
        r.name,
        r.driver_code ?? '',
        centsToDollars(r.intelcom_cents),
        centsToDollars(m.flyvan),
        centsToDollars(m.vans),
        centsToDollars(r.other_deductions_cents),
        centsToDollars(r.additions_cents),
        centsToDollars(m.wsib),
        centsToDollars(m.payable),
        centsToDollars(m.vanRentalCredit),
      ];
    }),
  ];

  const csv = `\uFEFF${lines.map((row) => row.map(csvEscapeCell).join(',')).join('\r\n')}\r\n`;
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="flyvan-payments-${week}.csv"`,
    },
  });
});

financeRoutes.get('/payments', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const week = weekStart(validDay(c.req.query('week')) ? c.req.query('week')! : dayNow());
  const invoices = (
    await c.env.DB.prepare(
      `SELECT ic.*, d.name, d.driver_code, d.address
       FROM invoice_checks ic
       JOIN drivers d ON d.id = ic.driver_id
       WHERE ic.week_start = ?
       ORDER BY ic.station, d.name`,
    )
      .bind(week)
      .all<InvoiceRow>()
  ).results;

  const approved = invoices.filter((r) => r.checked === 1);
  const pending = invoices.filter((r) => r.checked !== 1);
  const totalNet = approved.reduce((sum, r) => sum + invoiceMath(r).payable, 0);

  return c.html(
    <Layout
      title="Weekly Driver Payment Report"
      subtitle={`Monday–Sunday payout week: ${week} to ${offsetDay(week, 6)}`}
      user={user}
      activePath="/payments"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card
        className="no-print"
        actions={
          <div class="flex flex-wrap gap-2">
            <SecondaryButton label="Review Invoices" href={`/invoices?week=${week}`} />
            <SecondaryButton label="Export Ready CSV" href={`/payments.csv?week=${week}`} />
            <SecondaryButton label="Print / Save PDF" dataPrint />
          </div>
        }
      >
        <form method="get" action="/payments" class="flex flex-wrap items-end gap-3">
          <Field label="Payment Week" required>
            <input name="week" type="date" required value={week} />
          </Field>
          <PrimaryButton label="View Payment Week" />
        </form>
      </Card>

      <Card
        title={`Ready to Pay (${approved.length}) · Net Total ${formatMoney(totalNet)}`}
        subtitle={`${pending.length} unreviewed invoice${pending.length === 1 ? '' : 's'} excluded from ready payments.`}
      >
        {approved.length === 0 ? (
          <p class="text-sm text-slate-500">No reviewed invoices ready to pay for this week.</p>
        ) : (
          <DataTable
            headers={['Station', 'Driver', 'Driver ID', 'Intelcom', 'Flyvan', 'Vehicles', 'Ded.', 'Add.', 'WSIB', 'Loaned Van', 'Net to Pay']}
            rows={approved.map((r) => {
              const m = invoiceMath(r);
              return [
                r.station,
                r.name,
                r.driver_code || '—',
                formatMoney(r.intelcom_cents),
                formatMoney(m.flyvan),
                formatMoney(m.vans),
                formatMoney(r.other_deductions_cents),
                formatMoney(r.additions_cents),
                formatMoney(m.wsib),
                formatMoney(m.vanRentalCredit),
                <strong>{formatMoney(m.payable)}</strong>,
              ];
            })}
          />
        )}
      </Card>

      {pending.length > 0 && (
        <Card title={`Needs Review (${pending.length})`}>
          <DataTable
            headers={['Station', 'Driver', 'Driver ID', 'Intelcom Total', 'Review']}
            rows={pending.map((r) => [
              r.station,
              r.name,
              r.driver_code || '—',
              formatMoney(r.intelcom_cents),
              <a href={`/invoices?week=${week}&driver=${r.driver_id}`} class="text-xs font-semibold text-brand-700 hover:underline">
                Open Invoice
              </a>,
            ])}
          />
        </Card>
      )}
    </Layout>,
  );
});

async function loadOperationsReportData(
  db: D1Database,
  user: AuthUser,
  params: { viewParam?: string; dayParam?: string; weekParam?: string; monthParam?: string; yearParam?: string },
) {
  const today = dayNow();
  const view = ['daily', 'weekly', 'monthly', 'yearly'].includes(params.viewParam ?? '')
    ? (params.viewParam as 'daily' | 'weekly' | 'monthly' | 'yearly')
    : 'daily';
  const reportStations = user.isAdmin ? [...STATIONS] : [user.station!];

  const day = validDay(params.dayParam) ? params.dayParam! : today;
  const start = weekStart(validDay(params.weekParam) ? params.weekParam! : day);
  const end = offsetDay(start, 6);
  const monthRaw = params.monthParam ?? '';
  const month = /^\d{4}-(?:0[1-9]|1[0-2])$/.test(monthRaw) ? monthRaw : day.slice(0, 7);
  const yearRaw = params.yearParam ?? '';
  const year = /^20\d{2}$/.test(yearRaw) ? yearRaw : day.slice(0, 4);

  const from = view === 'daily' ? day : view === 'weekly' ? start : view === 'monthly' ? `${month}-01` : `${year}-01-01`;
  const to =
    view === 'daily'
      ? day
      : view === 'weekly'
        ? end
        : view === 'monthly'
          ? new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10)
          : `${year}-12-31`;

  const stationWhereRoutes = user.isAdmin ? '' : ' AND r.station = ?';
  const stationWhereEvents = user.isAdmin ? '' : ' AND e.station = ?';
  const stationWhereReviews = user.isAdmin ? '' : ' AND station = ?';
  const routesBind = user.isAdmin ? [from, to] : [from, to, user.station!];
  const eventsBind = user.isAdmin ? [from, to] : [from, to, user.station!];
  const reviewsBind = user.isAdmin ? [from, to] : [from, to, user.station!];

  const [routesRes, eventsRes, reviewsRes, invoicesRes] = await Promise.all([
    db
      .prepare(
        `SELECT r.day, r.station, r.route, r.driver_id, r.parcels, d.name AS driver_name, d.driver_code,
                d.station AS home_station,
                f.name AS van_name, f.ownership, dv.van_name AS own_van_name, rp.wave, rp.duration
         FROM routes r
         JOIN drivers d ON d.id = r.driver_id
         LEFT JOIN fleet f ON f.id = r.van_id
         LEFT JOIN driver_vehicles dv ON dv.driver_id = r.driver_id AND dv.stage = 'approved' AND dv.choice = 'own'
         LEFT JOIN route_plans rp ON rp.day = r.day AND rp.station = r.station AND rp.route = r.route
         WHERE r.day BETWEEN ? AND ?${stationWhereRoutes}
         ORDER BY r.day, r.station, r.route`,
      )
      .bind(...routesBind)
      .all(),
    db
      .prepare(
        `SELECT e.*, src.name AS source_name, src.driver_code AS source_code, src.station AS source_home_station,
                rec.name AS recipient_name, rec.driver_code AS recipient_code, rec.station AS recipient_home_station,
                f.name AS recipient_van_name, dv.van_name AS recipient_own_van_name
         FROM route_events e
         JOIN drivers src ON src.id = e.source_driver_id
         LEFT JOIN drivers rec ON rec.id = e.recipient_id
         LEFT JOIN fleet f ON f.id = e.recipient_van_id
         LEFT JOIN driver_vehicles dv ON dv.driver_id = e.recipient_id AND dv.stage = 'approved' AND dv.choice = 'own'
         WHERE e.day BETWEEN ? AND ?${stationWhereEvents}
         ORDER BY e.day, e.station, e.occurred_at, e.id`,
      )
      .bind(...eventsBind)
      .all(),
    db
      .prepare(`SELECT * FROM dispatch_reviews WHERE day BETWEEN ? AND ?${stationWhereReviews}`)
      .bind(...reviewsBind)
      .all(),
    user.isAdmin && view !== 'daily'
      ? db
          .prepare(
            `SELECT ic.*, d.name, d.driver_code, d.address
             FROM invoice_checks ic
             JOIN drivers d ON d.id = ic.driver_id
             WHERE ic.week_start BETWEEN ? AND ?
             ORDER BY ic.week_start, ic.station, d.name`,
          )
          .bind(from, to)
          .all()
      : Promise.resolve({ results: [] as InvoiceRow[] }),
  ]);

  const routes = routesRes.results as Array<{
    day: string;
    station: Station;
    route: string;
    driver_id: number;
    parcels: number;
    driver_name: string;
    driver_code: string;
    home_station: Station;
    van_name: string | null;
    ownership: string | null;
    own_van_name: string | null;
    wave: string | null;
    duration: string | null;
  }>;
  const events = eventsRes.results as Array<{
    day: string;
    station: Station;
    route: string;
    kind: 'Split' | 'Issue';
    source_driver_id: number;
    recipient_id: number | null;
    parcels: number | null;
    occurred_at: string;
    details: string;
    source_name: string;
    source_code: string;
    source_home_station: Station;
    recipient_name: string | null;
    recipient_code: string | null;
    recipient_home_station: Station | null;
    recipient_van_name: string | null;
    recipient_own_van_name: string | null;
  }>;
  const reviews = reviewsRes.results as Array<{
    day: string;
    station: Station;
    supervisor_name: string;
    route_count: number;
    event_count: number;
  }>;
  const invoices = invoicesRes.results as InvoiceRow[];

  const dates = view === 'daily' ? [day] : view === 'weekly' ? Array.from({ length: 7 }, (_, i) => offsetDay(start, i)) : [];
  const periods: Array<{ from: string; to: string; label: string }> = dates.map((d) => ({ from: d, to: d, label: d }));
  if (view === 'monthly') {
    for (let d = from; d <= to; ) {
      const finish = offsetDay(weekStart(d), 6) < to ? offsetDay(weekStart(d), 6) : to;
      periods.push({ from: d, to: finish, label: `${d} to ${finish}` });
      d = offsetDay(finish, 1);
    }
  } else if (view === 'yearly') {
    for (let m = 1; m <= 12; m++) {
      const first = `${year}-${String(m).padStart(2, '0')}-01`;
      const last = new Date(Date.UTC(Number(year), m, 0)).toISOString().slice(0, 10);
      const label = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(
        new Date(`${first}T12:00:00Z`),
      );
      periods.push({ from: first, to: last, label });
    }
  }

  const overviewRows = periods.flatMap((period) =>
    reportStations.map((st) => {
      const stRoutes = routes.filter((r) => r.day >= period.from && r.day <= period.to && r.station === st);
      const stEvents = events.filter((e) => e.day >= period.from && e.day <= period.to && e.station === st);
      const stReviews = reviews.filter((r) => r.day >= period.from && r.day <= period.to && r.station === st);

      const isConfirmedDay = (r: { day: string; route_count: number; event_count: number }) => {
        const rc = routes.filter((rt) => rt.day === r.day && rt.station === st).length;
        const ec = events.filter((ev) => ev.day === r.day && ev.station === st).length;
        return r.route_count === rc && r.event_count === ec;
      };

      const reviewLabel = dates.length
        ? stReviews[0] && isConfirmedDay(stReviews[0])
          ? `${stReviews[0].supervisor_name} · confirmed`
          : 'Pending'
        : `${stReviews.filter(isConfirmedDay).length} confirmed days`;

      return [
        period.label,
        st,
        stRoutes.length,
        stRoutes.reduce((n, r) => n + r.parcels, 0),
        stEvents.filter((e) => e.kind === 'Split').length,
        stEvents.filter((e) => e.kind === 'Issue').length,
        reviewLabel,
      ] as [string, Station, number, number, number, number, string];
    }),
  );

  const byDriver = new Map<
    string,
    {
      station: Station;
      homeStation: Station;
      name: string;
      code: string;
      days: Set<string>;
      routes: number;
      planned: number;
      out: number;
      received: number;
    }
  >();
  const ensureDriver = (station: Station, homeStation: Station, id: number, name: string, code: string) => {
    const key = `${station}|${id}`;
    let entry = byDriver.get(key);
    if (!entry) {
      entry = { station, homeStation, name, code, days: new Set(), routes: 0, planned: 0, out: 0, received: 0 };
      byDriver.set(key, entry);
    }
    return entry;
  };
  for (const r of routes) {
    const d = ensureDriver(r.station, r.home_station, r.driver_id, r.driver_name, r.driver_code);
    d.days.add(r.day);
    d.routes++;
    d.planned += r.parcels;
  }
  for (const e of events.filter((ev) => ev.kind === 'Split')) {
    ensureDriver(e.station, e.source_home_station, e.source_driver_id, e.source_name, e.source_code).out += e.parcels ?? 0;
    if (e.recipient_id && e.recipient_name) {
      ensureDriver(
        e.station,
        e.recipient_home_station ?? e.station,
        e.recipient_id,
        e.recipient_name,
        e.recipient_code ?? '',
      ).received += e.parcels ?? 0;
    }
  }
  const driverAggs = [...byDriver.values()].sort((a, b) => a.station.localeCompare(b.station) || a.name.localeCompare(b.name));

  const title =
    view === 'daily'
      ? `Daily Report · ${day}`
      : view === 'weekly'
        ? `Weekly Report · ${start} to ${end}`
        : view === 'monthly'
          ? `Monthly Report · ${month}`
          : `Yearly Report · ${year}`;

  const periodSlug =
    view === 'daily' ? day : view === 'weekly' ? `${start}_to_${end}` : view === 'monthly' ? month : year;

  const pdfHref =
    view === 'daily'
      ? `/reports/pdf?view=daily&day=${day}`
      : view === 'weekly'
        ? `/reports/pdf?view=weekly&week=${start}`
        : view === 'monthly'
          ? `/reports/pdf?view=monthly&month=${month}`
          : `/reports/pdf?view=yearly&year=${year}`;

  return {
    view,
    day,
    start,
    end,
    month,
    year,
    dates,
    routes,
    events,
    invoices,
    overviewRows,
    driverAggs,
    title,
    periodSlug,
    pdfHref,
    invTotals: sumInvoiceMetrics(invoices),
  };
}

financeRoutes.get('/reports/pdf', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const viewParam = c.req.query('view') ?? 'daily';
  if (!user.isAdmin && (viewParam === 'monthly' || viewParam === 'yearly')) {
    return c.text('Monthly and yearly reports require Admin access.', 403);
  }

  const data = await loadOperationsReportData(c.env.DB, user, {
    viewParam,
    dayParam: c.req.query('day'),
    weekParam: c.req.query('week'),
    monthParam: c.req.query('month'),
    yearParam: c.req.query('year'),
  });

  const plannedTotal = data.routes.reduce((n, r) => n + r.parcels, 0);
  const splitCount = data.events.filter((e) => e.kind === 'Split').length;
  const issueCount = data.events.filter((e) => e.kind === 'Issue').length;

  const sections: ReportPdfTableSection[] = [
    {
      title: 'Operations Overview',
      subtitle: `${data.routes.length} assigned routes · ${plannedTotal} planned parcels · ${splitCount} splits · ${issueCount} issues`,
      columns: [
        { header: data.dates.length ? 'Date' : 'Period', width: 108 },
        { header: 'Station', width: 62 },
        { header: 'Routes', width: 44, align: 'right' },
        { header: 'Planned Parcels', width: 76, align: 'right' },
        { header: 'Splits', width: 44, align: 'right' },
        { header: 'Issues', width: 44, align: 'right' },
        { header: 'Supervisor Review', width: 162 },
      ],
      rows: data.overviewRows.map((r) => [r[0], r[1], String(r[2]), String(r[3]), String(r[4]), String(r[5]), r[6]]),
    },
    {
      title: `Driver ${data.view[0].toUpperCase()}${data.view.slice(1)} Allocation`,
      subtitle: 'Net allocated parcels = planned parcels - handed off + received.',
      emptyText: 'No driver activity for this period.',
      columns: [
        { header: 'Station', width: 52 },
        { header: 'Driver', width: 134 },
        { header: 'ID', width: 52 },
        { header: 'Days', width: 34, align: 'right' },
        { header: 'Routes', width: 44, align: 'right' },
        { header: 'Planned', width: 52, align: 'right' },
        { header: 'Handed Off', width: 64, align: 'right' },
        { header: 'Received', width: 54, align: 'right' },
        { header: 'Net', width: 54, align: 'right' },
      ],
      rows: data.driverAggs.map((d) => [
        d.station,
        d.homeStation !== d.station ? `${d.name} (from ${d.homeStation})` : d.name,
        d.code || '—',
        String(d.days.size),
        String(d.routes),
        String(d.planned),
        String(d.out),
        String(d.received),
        String(d.planned - d.out + d.received),
      ]),
    },
  ];

  if (user.isAdmin && data.view !== 'daily') {
    sections.push({
      title: 'Invoice & Accounts Summary',
      subtitle: `${data.invoices.length} invoices · Intelcom ${formatMoney(data.invTotals.intelcom)} · Commission ${formatMoney(data.invTotals.commission)} · Vehicles ${formatMoney(data.invTotals.vans)} · WSIB ${formatMoney(data.invTotals.wsib)} · Net ${formatMoney(data.invTotals.net)}`,
      emptyText: 'No invoices entered for this period.',
      columns: [
        { header: 'Week', width: 54 },
        { header: 'Stn', width: 32 },
        { header: 'Driver', width: 80 },
        { header: 'ID', width: 38 },
        { header: 'Intelcom', width: 48, align: 'right' },
        { header: 'Flyvan', width: 44, align: 'right' },
        { header: 'Vans', width: 42, align: 'right' },
        { header: 'Ded.', width: 38, align: 'right' },
        { header: 'Add.', width: 38, align: 'right' },
        { header: 'WSIB', width: 38, align: 'right' },
        { header: 'Net Pay', width: 50, align: 'right' },
        { header: 'Status', width: 38 },
      ],
      rows: data.invoices.map((r) => {
        const m = invoiceMath(r);
        return [
          r.week_start,
          r.station === 'Ottawa' ? 'OTTA' : 'PEMB',
          r.name,
          r.driver_code || '—',
          formatMoney(r.intelcom_cents),
          formatMoney(m.flyvan),
          formatMoney(m.vans),
          formatMoney(r.other_deductions_cents),
          formatMoney(r.additions_cents),
          formatMoney(m.wsib),
          formatMoney(m.payable),
          r.checked ? 'Ready' : 'Review',
        ];
      }),
    });
  }

  if (data.dates.length > 0) {
    const activeDates = data.dates.filter((d) => data.routes.some((r) => r.day === d));
    const quietDates = data.dates.filter((d) => !data.routes.some((r) => r.day === d));
    const routeCols = [
      { header: 'Station', width: 48 },
      { header: 'Route', width: 38 },
      { header: 'Original Driver', width: 104 },
      { header: 'ID', width: 48 },
      { header: 'Van', width: 68 },
      { header: 'Planned', width: 46, align: 'right' as const },
      { header: 'Handed Off', width: 56, align: 'right' as const },
      { header: 'Left', width: 44, align: 'right' as const },
      { header: 'Wave', width: 44 },
      { header: 'Est. Time', width: 44 },
    ];

    if (activeDates.length === 0) {
      sections.push({
        title: `Route Assignments · ${weekdayLabel(data.dates[0])}`,
        emptyText: 'No assigned routes for this period.',
        columns: routeCols,
        rows: [],
      });
    } else {
      for (const d of activeDates) {
        const dRoutes = data.routes.filter((r) => r.day === d);
        sections.push({
          title: `Route Assignments · ${weekdayLabel(d)}`,
          columns: routeCols,
          rows: dRoutes.map((r) => {
            const handed = data.events
              .filter((e) => e.kind === 'Split' && e.day === r.day && e.station === r.station && e.route === r.route)
              .reduce((n, e) => n + (e.parcels ?? 0), 0);
            return [
              r.station,
              routeDisplayNumber(r.route),
              r.driver_name,
              r.driver_code || '—',
              r.van_name ? `${r.van_name} (${r.ownership})` : r.own_van_name ? `${r.own_van_name} (Own)` : 'Own van',
              String(r.parcels),
              String(handed),
              String(r.parcels - handed),
              r.wave || '—',
              r.duration || '—',
            ];
          }),
        });
      }
      if (quietDates.length > 0 && sections.length > 0) {
        sections[sections.length - 1].footerNote = `No routes assigned on: ${quietDates.map((d) => shortDayLabel(d)).join(', ')}.`;
      }
    }

    sections.push({
      title: 'Route Issues & Splits',
      emptyText: 'No issues or splits recorded.',
      columns: [
        { header: 'Day', width: 54 },
        { header: 'Stn', width: 42 },
        { header: 'Route', width: 36 },
        { header: 'Type', width: 34 },
        { header: 'Recorded', width: 72 },
        { header: 'Original Driver', width: 72 },
        { header: 'Receiving Driver', width: 72 },
        { header: 'Van', width: 46 },
        { header: 'Pcs', width: 30, align: 'right' },
        { header: 'Details', width: 82 },
      ],
      rows: data.events.map((e) => [
        e.day,
        e.station,
        routeDisplayNumber(e.route),
        e.kind,
        formatTorontoTimestamp(e.occurred_at),
        e.source_name,
        e.recipient_name || '—',
        e.recipient_name ? e.recipient_van_name || e.recipient_own_van_name || 'Own van' : '—',
        e.parcels !== null && e.parcels !== undefined ? String(e.parcels) : '—',
        e.details,
      ]),
    });
  }

  const pdfBytes = await generateFlyvanOperationsReportPdf({
    title: data.title,
    periodLabel: data.periodSlug,
    stationScope: user.isAdmin ? 'All Stations (Ottawa & Pembroke)' : `${user.station} Station`,
    generatedLabel: formatTorontoTimestamp(new Date().toISOString()),
    kpis: [
      { label: 'Assigned Routes', value: String(data.routes.length) },
      { label: 'Planned Parcels', value: String(plannedTotal) },
      { label: 'Splits', value: String(splitCount) },
      { label: 'Issues', value: String(issueCount) },
    ],
    sections,
  });

  const filename = `Flyvan-${data.view}-Report-${data.periodSlug}.pdf`;
  return new Response(new Uint8Array(pdfBytes), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
});

financeRoutes.get('/reports', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const viewParam = c.req.query('view') ?? 'daily';
  if (!user.isAdmin && (viewParam === 'monthly' || viewParam === 'yearly')) {
    return c.text('Monthly and yearly reports require Admin access.', 403);
  }

  const data = await loadOperationsReportData(c.env.DB, user, {
    viewParam,
    dayParam: c.req.query('day'),
    weekParam: c.req.query('week'),
    monthParam: c.req.query('month'),
    yearParam: c.req.query('year'),
  });

  const { view, day, start, month, year, dates, routes, events, invoices, overviewRows, driverAggs, title, pdfHref, invTotals } =
    data;

  const driverRows = driverAggs.map((d) => [
    d.station,
    d.homeStation !== d.station ? (
      <span class="inline-flex flex-wrap items-center gap-1.5">
        <span>{d.name}</span>
        <Badge text={`from ${d.homeStation}`} tone="blue" />
      </span>
    ) : (
      d.name
    ),
    d.code || '—',
    d.days.size,
    d.routes,
    d.planned,
    d.out,
    d.received,
    d.planned - d.out + d.received,
  ]);

  const activeRouteDates = dates.filter((d) => routes.some((r) => r.day === d));
  const quietRouteDates = dates.filter((d) => !routes.some((r) => r.day === d));

  return c.html(
    <Layout
      title={title}
      subtitle={user.isAdmin ? undefined : `${user.station} · Daily & Weekly Reports`}
      user={user}
      activePath="/reports"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card
        title="Choose Report Period"
        className="no-print"
        actions={
          <a
            href={pdfHref}
            target="_blank"
            rel="noopener"
            class="inline-flex h-10 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-semibold text-slate-700 shadow-2xs transition hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 cursor-pointer"
          >
            Print/Save
          </a>
        }
      >
        <div class={`grid gap-3 sm:grid-cols-2 ${user.isAdmin ? 'lg:grid-cols-4' : ''}`}>
          <form method="get" action="/reports" class="flex items-end gap-2">
            <input type="hidden" name="view" value="daily" />
            <Field label="Daily" className="flex-1">
              <input name="day" type="date" required value={day} />
            </Field>
            <PrimaryButton label="View" />
          </form>
          <form method="get" action="/reports" class="flex items-end gap-2">
            <input type="hidden" name="view" value="weekly" />
            <Field label="Weekly (Mon–Sun)" className="flex-1">
              <input name="week" type="date" required value={start} />
            </Field>
            <PrimaryButton label="View" />
          </form>
          {user.isAdmin && (
            <>
              <form method="get" action="/reports" class="flex items-end gap-2">
                <input type="hidden" name="view" value="monthly" />
                <Field label="Monthly" className="flex-1">
                  <input name="month" type="month" required value={month} />
                </Field>
                <PrimaryButton label="View" />
              </form>
              <form method="get" action="/reports" class="flex items-end gap-2">
                <input type="hidden" name="view" value="yearly" />
                <Field label="Yearly" className="flex-1">
                  <input name="year" type="number" min={2000} max={2099} required value={year} />
                </Field>
                <PrimaryButton label="View" />
              </form>
            </>
          )}
        </div>
      </Card>

      <Card
        title="Operations Overview"
        subtitle={`${routes.length} assigned routes · ${routes.reduce((n, r) => n + r.parcels, 0)} planned parcels · ${events.filter((e) => e.kind === 'Split').length} splits · ${events.filter((e) => e.kind === 'Issue').length} issues`}
      >
        <DataTable
          compact
          tableClassName="min-w-[640px] lg:min-w-0 w-full table-fixed"
          colClasses={['w-[15%]', 'w-[13%]', 'w-[10%]', 'w-[14%]', 'w-[10%]', 'w-[10%]', 'w-[28%]']}
          headers={[dates.length ? 'Date' : 'Period', 'Station', 'Routes', 'Planned Parcels', 'Splits', 'Issues', 'Supervisor Review']}
          rows={overviewRows}
        />
      </Card>

      <Card
        title={`Driver ${view} Allocation`}
        subtitle="Net allocated parcels = planned parcels − handed off + received."
      >
        {driverRows.length === 0 ? (
          <p class="text-sm text-slate-500">No driver activity for this period.</p>
        ) : (
          <DataTable
            compact
            tableClassName="min-w-[680px] lg:min-w-0 w-full table-fixed"
            colClasses={['w-[11%]', 'w-[20%]', 'w-[10%]', 'w-[7%]', 'w-[9%]', 'w-[10%]', 'w-[11%]', 'w-[11%]', 'w-[11%]']}
            headers={['Station', 'Driver', 'ID', 'Days', 'Routes', 'Planned', 'Handed Off', 'Received', 'Net Allocated']}
            rows={driverRows}
          />
        )}
      </Card>

      {user.isAdmin && view !== 'daily' && (
        <Card
          title="Invoice & Accounts Summary"
          subtitle={`${invoices.length} invoices · Intelcom ${formatMoney(invTotals.intelcom)} · Commission ${formatMoney(invTotals.commission)} · Vehicles ${formatMoney(invTotals.vans)} · WSIB ${formatMoney(invTotals.wsib)} · Driver Net ${formatMoney(invTotals.net)}`}
          actions={
            <div class="flex gap-2">
              <SecondaryButton
                label="Full Accounts"
                href={`/accounts?period=${view}&${view === 'weekly' ? `week=${start}` : view === 'monthly' ? `month=${month}` : `year=${year}`}`}
              />
              {view === 'weekly' && <SecondaryButton label="Payment Report" href={`/payments?week=${start}`} />}
            </div>
          }
        >
          {invoices.length === 0 ? (
            <p class="text-sm text-slate-500">No invoices entered for this period.</p>
          ) : (
            <DataTable
              compact
              tableClassName="min-w-[760px] lg:min-w-0 w-full table-fixed"
              colClasses={[
                'w-[10%]',
                'w-[8%]',
                'w-[13%]',
                'w-[7%]',
                'w-[8%]',
                'w-[8%]',
                'w-[8%]',
                'w-[7%]',
                'w-[7%]',
                'w-[7%]',
                'w-[9%]',
                'w-[8%]',
              ]}
              headers={['Week', 'Station', 'Driver', 'ID', 'Intelcom', 'Flyvan', 'Vehicles', 'Ded.', 'Add.', 'WSIB', 'Net Pay', 'Status']}
              rows={invoices.map((r) => {
                const m = invoiceMath(r);
                return [
                  r.week_start,
                  r.station,
                  r.name,
                  r.driver_code || '—',
                  formatMoney(r.intelcom_cents),
                  formatMoney(m.flyvan),
                  formatMoney(m.vans),
                  formatMoney(r.other_deductions_cents),
                  formatMoney(r.additions_cents),
                  formatMoney(m.wsib),
                  <strong>{formatMoney(m.payable)}</strong>,
                  <Badge text={r.checked ? 'Ready' : 'Review'} tone={r.checked ? 'green' : 'amber'} />,
                ];
              })}
            />
          )}
        </Card>
      )}

      {dates.length > 0 && (
        <>
          <Card title="Daily Route Assignments">
            {activeRouteDates.length === 0 ? (
              <p class="text-sm text-slate-500">No assigned routes for this period.</p>
            ) : (
              <div class="space-y-4">
                {activeRouteDates.map((d) => {
                  const dRoutes = routes.filter((r) => r.day === d);
                  return (
                    <div class="space-y-2">
                      <h3 class="text-sm font-bold text-brand-700">{weekdayLabel(d)}</h3>
                      <DataTable
                        compact
                        tableClassName="min-w-[700px] lg:min-w-0 w-full table-fixed"
                        colClasses={[
                          'w-[10%]',
                          'w-[7%]',
                          'w-[17%]',
                          'w-[9%]',
                          'w-[13%]',
                          'w-[9%]',
                          'w-[9%]',
                          'w-[10%]',
                          'w-[8%]',
                          'w-[8%]',
                        ]}
                        headers={['Station', 'Route', 'Original Driver', 'ID', 'Van', 'Planned', 'Handed Off', 'Remaining', 'Wave', 'Est. Time']}
                        rows={dRoutes.map((r) => {
                          const handed = events
                            .filter((e) => e.kind === 'Split' && e.day === r.day && e.station === r.station && e.route === r.route)
                            .reduce((n, e) => n + (e.parcels ?? 0), 0);
                          return [
                            r.station,
                            routeDisplayNumber(r.route),
                            r.driver_name,
                            r.driver_code || '—',
                            r.van_name ? `${r.van_name} (${r.ownership})` : r.own_van_name ? `${r.own_van_name} (Own)` : 'Own van',
                            r.parcels,
                            handed,
                            r.parcels - handed,
                            r.wave || '—',
                            r.duration || '—',
                          ];
                        })}
                      />
                    </div>
                  );
                })}
                {quietRouteDates.length > 0 && (
                  <p class="text-xs text-slate-500">
                    No routes assigned on: {quietRouteDates.map((d) => shortDayLabel(d)).join(', ')}.
                  </p>
                )}
              </div>
            )}
          </Card>

          <Card title="Route Issues & Splits">
            {events.length === 0 ? (
              <p class="text-sm text-slate-500">No issues or splits recorded.</p>
            ) : (
              <DataTable
                compact
                tableClassName="min-w-[720px] lg:min-w-0 w-full table-fixed"
                colClasses={[
                  'w-[10%]',
                  'w-[9%]',
                  'w-[7%]',
                  'w-[7%]',
                  'w-[12%]',
                  'w-[13%]',
                  'w-[13%]',
                  'w-[8%]',
                  'w-[7%]',
                  'w-[14%]',
                ]}
                headers={['Day', 'Station', 'Route', 'Type', 'Recorded', 'Original Driver', 'Receiving Driver', 'Van', 'Parcels', 'Details']}
                rows={events.map((e) => [
                  e.day,
                  e.station,
                  routeDisplayNumber(e.route),
                  e.kind,
                  formatTorontoTimestamp(e.occurred_at),
                  e.source_name,
                  e.recipient_name || '—',
                  e.recipient_name ? e.recipient_van_name || e.recipient_own_van_name || 'Own van' : '—',
                  e.parcels ?? '—',
                  e.details,
                ])}
              />
            )}
          </Card>
        </>
      )}
    </Layout>,
  );
});
