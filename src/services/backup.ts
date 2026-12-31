import {
  dayDiff,
  dayNow,
  formatMoney,
  formatRatePercent,
  offsetDay,
  type Station,
} from '../lib/constants';
import { sealText, sha256Hex, unsealFromR2, unsealText } from '../lib/crypto';
import { csvEscapeCell } from '../lib/validation';
import { logJson } from './audit';
import { sendBackupFailureEmail } from './email';
import { GDriveClient, refreshGoogleAccessToken } from './gdrive';
import { invoiceMath, invoicePresentation, loanedVanDatesForDriverWeek, type InvoiceRow } from './invoices';
import { generateFlyvanInvoicePdf } from './pdf';

export interface BackupSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  rootFolderId: string;
  folderName: string;
  connectedEmail: string;
  alertEmail: string;
  hasClientSecret: boolean;
  hasRefreshToken: boolean;
}

export interface BackupRunRow {
  id: number;
  started_at: string;
  finished_at: string | null;
  trigger_kind: string;
  status: string;
  files_uploaded: number;
  files_skipped: number;
  bytes_uploaded: number;
  pruned_count: number;
  error_message: string | null;
  details_json: string;
}

export interface BackupRunResult {
  runId: number;
  status: 'success' | 'partial' | 'failed';
  filesUploaded: number;
  filesSkipped: number;
  bytesUploaded: number;
  prunedCount: number;
  hasMore: boolean;
  warnings: string[];
  errorMessage?: string;
}

const SETTING_KEYS = [
  'gdrive_client_id',
  'gdrive_client_secret',
  'gdrive_refresh_token',
  'gdrive_root_folder_id',
  'gdrive_folder_name',
  'gdrive_connected_email',
  'backup_alert_email',
] as const;

const RETENTION_DAYS = 30;
const DEFAULT_FOLDER_NAME = 'Flyvan_Backups';
const DEFAULT_ALERT_EMAIL = 'connect@flyvanexpress.com';
const MAX_UPLOADS_DEFAULT = 120;

const encoder = new TextEncoder();

function safeDriveName(value: string, fallback = 'Untitled'): string {
  const cleaned = value
    .replaceAll('/', '-')
    .replaceAll('\\', '-')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return cleaned || fallback;
}

function toCsvBytes(headers: string[], rows: Array<Array<string | number | null | undefined>>): Uint8Array {
  const lines = [headers, ...rows].map((row) => row.map((cell) => csvEscapeCell(cell)).join(','));
  const text = `\uFEFF${lines.join('\r\n')}\r\n`;
  return encoder.encode(text);
}

function mimeForFormat(ext: string | null | undefined): string {
  const lower = (ext ?? '').toLowerCase();
  if (lower === 'png') return 'image/png';
  if (lower === 'heic') return 'image/heic';
  if (lower === 'pdf') return 'application/pdf';
  return 'image/jpeg';
}

function maskedSinStatus(sinEncrypted: string | null | undefined): string {
  return sinEncrypted ? '***-***-*** (Masked; encrypted in DB snapshot)' : 'Not provided';
}

export async function saveAppSetting(
  db: D1Database,
  key: (typeof SETTING_KEYS)[number],
  plainValue: string,
  dataKey: string,
): Promise<void> {
  const trimmed = plainValue.trim();
  if (!trimmed) {
    await db.prepare('DELETE FROM app_settings WHERE key = ?').bind(key).run();
    return;
  }
  const encrypted = await sealText(trimmed, `app_setting:${key}`, dataKey);
  await db
    .prepare(
      `INSERT INTO app_settings (key, value_encrypted, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_encrypted = excluded.value_encrypted, updated_at = excluded.updated_at`,
    )
    .bind(key, encrypted, new Date().toISOString())
    .run();
}

export async function loadBackupSettings(db: D1Database, env: Env): Promise<BackupSettings> {
  const rows = (await db.prepare('SELECT key, value_encrypted FROM app_settings').all<{ key: string; value_encrypted: string }>())
    .results;
  const map = new Map<string, string>();
  for (const r of rows) {
    try {
      map.set(r.key, await unsealText(r.value_encrypted, `app_setting:${r.key}`, env.DATA_KEY));
    } catch {
      // Ignore corrupt or rotated entry
    }
  }

  const clientId = env.GDRIVE_CLIENT_ID?.trim() || map.get('gdrive_client_id') || '';
  const clientSecret = env.GDRIVE_CLIENT_SECRET?.trim() || map.get('gdrive_client_secret') || '';
  const refreshToken = env.GDRIVE_REFRESH_TOKEN?.trim() || map.get('gdrive_refresh_token') || '';
  const rootFolderId = env.GDRIVE_ROOT_FOLDER_ID?.trim() || map.get('gdrive_root_folder_id') || '';
  const folderName = map.get('gdrive_folder_name')?.trim() || DEFAULT_FOLDER_NAME;
  const connectedEmail = map.get('gdrive_connected_email')?.trim() || '';
  const alertEmail = env.BACKUP_ALERT_EMAIL?.trim() || map.get('backup_alert_email')?.trim() || DEFAULT_ALERT_EMAIL;

  return {
    clientId,
    clientSecret,
    refreshToken,
    rootFolderId,
    folderName,
    connectedEmail,
    alertEmail,
    hasClientSecret: Boolean(clientSecret),
    hasRefreshToken: Boolean(refreshToken),
  };
}

export function isBackupConfigured(settings: BackupSettings): boolean {
  return Boolean(settings.clientId && settings.clientSecret && settings.refreshToken);
}

export async function hasCronBackupRunToday(db: D1Database, day: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT id FROM backup_runs
       WHERE trigger_kind = 'cron'
         AND status IN ('success', 'partial')
         AND substr(started_at, 1, 10) = ?
       LIMIT 1`,
    )
    .bind(day)
    .first<{ id: number }>();
  return Boolean(row?.id);
}

export async function expireStaleRunningBackups(db: D1Database): Promise<void> {
  const cutoffIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await db
    .prepare(
      `UPDATE backup_runs
       SET status = 'failed', finished_at = ?, error_message = COALESCE(error_message, 'Backup timed out or was interrupted.')
       WHERE status = 'running' AND started_at < ?`,
    )
    .bind(new Date().toISOString(), cutoffIso)
    .run();
}

export async function createBackupRunRecord(db: D1Database, triggerKind: 'cron' | 'manual'): Promise<number> {
  const insertRun = await db
    .prepare(
      `INSERT INTO backup_runs (started_at, trigger_kind, status, details_json)
       VALUES (?, ?, 'running', '{}')`,
    )
    .bind(new Date().toISOString(), triggerKind)
    .run();
  return Number(insertRun.meta.last_row_id);
}

export async function runGoogleDriveBackup(
  env: Env,
  triggerKind: 'cron' | 'manual',
  options?: {
    maxUploads?: number;
    fetchFn?: typeof fetch;
    todayOverride?: string;
    existingRunId?: number;
  },
): Promise<BackupRunResult> {
  const fetchFn: typeof fetch = options?.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const maxUploads = options?.maxUploads ?? MAX_UPLOADS_DEFAULT;
  const startedAt = new Date().toISOString();
  const today = options?.todayOverride ?? dayNow();

  const runId = options?.existingRunId ?? (await createBackupRunRecord(env.DB, triggerKind));

  let filesUploaded = 0;
  let filesSkipped = 0;
  let bytesUploaded = 0;
  let prunedCount = 0;
  let hasMore = false;
  const warnings: string[] = [];

  const settings = await loadBackupSettings(env.DB, env);

  try {
    if (!isBackupConfigured(settings)) {
      throw new Error('Google Drive backup is not connected yet (OAuth Client ID, Client Secret, and Refresh Token required).');
    }

    const accessToken = await refreshGoogleAccessToken(
      {
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        refreshToken: settings.refreshToken,
      },
      fetchFn,
    );
    const drive = new GDriveClient(accessToken, fetchFn);

    // Load cached Drive folders and file sync checksums
    const [folderRowsRes, fileRowsRes] = await env.DB.batch([
      env.DB.prepare('SELECT path, gdrive_folder_id FROM backup_folders'),
      env.DB.prepare('SELECT logical_path, sha256, gdrive_file_id FROM backup_files'),
    ]);
    const folderCache = new Map<string, string>(
      (folderRowsRes.results as Array<{ path: string; gdrive_folder_id: string }>).map((r) => [r.path, r.gdrive_folder_id]),
    );
    const fileCache = new Map<string, { sha256: string; gdrive_file_id: string }>(
      (fileRowsRes.results as Array<{ logical_path: string; sha256: string; gdrive_file_id: string }>).map((r) => [
        r.logical_path,
        { sha256: r.sha256, gdrive_file_id: r.gdrive_file_id },
      ]),
    );

    const cacheFolderId = async (logicalPath: string, folderId: string): Promise<string> => {
      folderCache.set(logicalPath, folderId);
      await env.DB.prepare(
        `INSERT INTO backup_folders (path, gdrive_folder_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET gdrive_folder_id = excluded.gdrive_folder_id, updated_at = excluded.updated_at`,
      )
        .bind(logicalPath, folderId, new Date().toISOString())
        .run();
      return folderId;
    };

    // Resolve or create root Flyvan_Backups folder
    let rootId = settings.rootFolderId;
    if (rootId) {
      const ok = await drive.verifyFolderExists(rootId);
      if (!ok) {
        throw new Error(`Configured Google Drive Root Folder ID (${rootId}) was not found or is trashed.`);
      }
    } else {
      const cachedRoot = folderCache.get('__root__');
      if (cachedRoot && (await drive.verifyFolderExists(cachedRoot))) {
        rootId = cachedRoot;
      } else {
        rootId = await drive.findOrCreateFolder(settings.folderName || DEFAULT_FOLDER_NAME, null);
        await cacheFolderId('__root__', rootId);
      }
    }

    const ensureFolder = async (logicalPath: string, displayName: string, parentId: string): Promise<string> => {
      const cached = folderCache.get(logicalPath);
      if (cached) return cached;
      const createdId = await drive.findOrCreateFolder(safeDriveName(displayName), parentId);
      return cacheFolderId(logicalPath, createdId);
    };

    const syncBytes = async (
      logicalPath: string,
      fileName: string,
      parentPath: string,
      parentDisplayName: string,
      grandParentId: string,
      mimeType: string,
      bytes: Uint8Array,
      forceParentId?: string,
    ): Promise<boolean> => {
      const sha = await sha256Hex(bytes);
      const cached = fileCache.get(logicalPath);
      if (cached && cached.sha256 === sha) {
        filesSkipped++;
        return true;
      }
      if (filesUploaded >= maxUploads) {
        hasMore = true;
        return false;
      }

      let parentId = forceParentId ?? (await ensureFolder(parentPath, parentDisplayName, grandParentId));
      let uploadRes: { id: string; replaced: boolean };
      try {
        uploadRes = await drive.uploadFile({
          name: safeDriveName(fileName),
          parentId,
          mimeType,
          bytes,
          existingFileId: cached?.gdrive_file_id ?? null,
        });
      } catch (err) {
        // If cached parent folder was removed manually in Drive, invalidate cache and retry once
        if (!forceParentId && err instanceof Error && err.message.includes('HTTP 404')) {
          folderCache.delete(parentPath);
          await env.DB.prepare('DELETE FROM backup_folders WHERE path = ?').bind(parentPath).run();
          parentId = await ensureFolder(parentPath, parentDisplayName, grandParentId);
          uploadRes = await drive.uploadFile({
            name: safeDriveName(fileName),
            parentId,
            mimeType,
            bytes,
            existingFileId: null,
          });
        } else {
          throw err;
        }
      }

      const syncedAt = new Date().toISOString();
      fileCache.set(logicalPath, { sha256: sha, gdrive_file_id: uploadRes.id });
      await env.DB.prepare(
        `INSERT INTO backup_files (logical_path, sha256, gdrive_file_id, size_bytes, synced_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(logical_path) DO UPDATE SET
           sha256 = excluded.sha256,
           gdrive_file_id = excluded.gdrive_file_id,
           size_bytes = excluded.size_bytes,
           synced_at = excluded.synced_at`,
      )
        .bind(logicalPath, sha, uploadRes.id, bytes.length, syncedAt)
        .run();

      filesUploaded++;
      bytesUploaded += bytes.length;
      if (filesUploaded === 1 || filesUploaded % 3 === 0) {
        await env.DB.prepare(
          'UPDATE backup_runs SET files_uploaded = ?, files_skipped = ?, bytes_uploaded = ? WHERE id = ?',
        )
          .bind(filesUploaded, filesSkipped, bytesUploaded, runId)
          .run();
      }
      return true;
    };

    const syncDirect = async (
      logicalPath: string,
      fileName: string,
      parentId: string,
      mimeType: string,
      bytes: Uint8Array,
    ): Promise<boolean> => syncBytes(logicalPath, fileName, '', '', parentId, mimeType, bytes, parentId);

    // Load all operational tables from D1 in parallel batches
    const [
      usersRes,
      driversRes,
      driverVehiclesRes,
      licencePhotosRes,
      contractDocsRes,
      contractSigsRes,
      fleetRes,
      fleetMileageRes,
      fleetRepairsRes,
      availabilityRes,
      routePlansRes,
      routesRes,
      routeEventsRes,
      dispatchReviewsRes,
      commissionRes,
      invoiceChecksRes,
      driverOverridesRes,
      auditLogsRes,
      invitesRes,
      submissionsRes,
      inviteContractsRes,
    ] = await env.DB.batch([
      env.DB.prepare('SELECT id, username, full_name, role, station, must_change_password, active, created_at, updated_at FROM users ORDER BY id'),
      env.DB.prepare('SELECT * FROM drivers ORDER BY id'),
      env.DB.prepare('SELECT * FROM driver_vehicles ORDER BY driver_id, stage'),
      env.DB.prepare('SELECT * FROM licence_photos ORDER BY driver_id, stage, side'),
      env.DB.prepare('SELECT * FROM contract_documents ORDER BY id'),
      env.DB.prepare('SELECT * FROM contract_signatures ORDER BY driver_id, id'),
      env.DB.prepare('SELECT * FROM fleet ORDER BY id'),
      env.DB.prepare('SELECT * FROM fleet_mileage ORDER BY van_id, day'),
      env.DB.prepare('SELECT * FROM fleet_repairs ORDER BY van_id, day DESC, id DESC'),
      env.DB.prepare('SELECT * FROM availability ORDER BY day DESC, station, driver_id'),
      env.DB.prepare('SELECT * FROM route_plans ORDER BY day DESC, station, route'),
      env.DB.prepare('SELECT * FROM routes ORDER BY day DESC, station, route'),
      env.DB.prepare('SELECT * FROM route_events ORDER BY day DESC, id DESC'),
      env.DB.prepare('SELECT * FROM dispatch_reviews ORDER BY day DESC, station'),
      env.DB.prepare('SELECT * FROM station_commission ORDER BY station'),
      env.DB.prepare('SELECT * FROM invoice_checks ORDER BY week_start DESC, driver_id'),
      env.DB.prepare('SELECT * FROM driver_van_overrides ORDER BY day DESC, driver_id'),
      env.DB.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 5000'),
      env.DB.prepare('SELECT token_hash, driver_id, expires_at, used, identity_name, identity_code, created_at FROM invites ORDER BY created_at DESC'),
      env.DB.prepare('SELECT * FROM submissions ORDER BY id'),
      env.DB.prepare('SELECT * FROM invite_contracts'),
    ]);

    const drivers = driversRes.results as Array<{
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
      contracts_emailed_at: string | null;
      created_at: string;
      updated_at: string;
    }>;
    const driverMap = new Map(drivers.map((d) => [d.id, d]));

    const driverVehicles = driverVehiclesRes.results as Array<{
      driver_id: number;
      stage: string;
      choice: string;
      van_name: string | null;
      vehicle_type: string;
      make: string | null;
      model: string | null;
      year: number | null;
      plate: string | null;
      insurance_expiry: string | null;
      safety_expiry: string | null;
      format: string | null;
      r2_key: string | null;
    }>;

    const licencePhotos = licencePhotosRes.results as Array<{
      driver_id: number;
      stage: string;
      side: 'front' | 'back';
      format: string;
      r2_key: string;
    }>;

    const contractDocs = contractDocsRes.results as Array<{
      id: number;
      title: string;
      kind: string;
      sha256: string;
      r2_key: string;
      uploaded_at: string;
      active: number;
    }>;
    const contractDocMap = new Map(contractDocs.map((d) => [d.id, d]));

    const contractSigs = contractSigsRes.results as Array<{
      id: number;
      driver_id: number;
      document_id: number;
      invite_token_hash: string;
      document_sha256: string;
      personalized_r2_key: string;
      signer_name: string;
      signed_at: string;
    }>;

    const fleetRows = fleetRes.results as Array<{
      id: number;
      name: string;
      station: Station;
      ownership: string;
      vehicle_type: string;
      make: string;
      model: string;
      year: number;
      plate: string;
      oil_change_km: number | null;
      registration_format: string | null;
      registration_r2_key: string | null;
      active: number;
      available: number;
      rental_start_date: string | null;
      rental_end_date: string | null;
      rental_days: number | null;
      rental_cost_cents: number | null;
      insurance_expiry: string | null;
      safety_expiry: string | null;
      created_at: string;
    }>;
    const fleetMap = new Map(fleetRows.map((v) => [v.id, v]));

    const mileageRows = fleetMileageRes.results as Array<{
      van_id: number;
      day: string;
      odometer: number;
      recorded_at: string;
    }>;
    const repairRows = fleetRepairsRes.results as Array<{
      id: number;
      van_id: number;
      day: string;
      kind: string;
      odometer: number;
      notes: string;
      recorded_at: string;
    }>;
    const availabilityRows = availabilityRes.results as Array<{
      day: string;
      station: Station;
      driver_id: number;
      status: string;
      updated_at: string;
    }>;
    const routeRows = routesRes.results as Array<{
      id: number;
      day: string;
      station: Station;
      route: string;
      driver_id: number;
      parcels: number;
      van_id: number | null;
      borrowed_van_driver_id: number | null;
      updated_at: string;
    }>;
    const invoiceChecks = invoiceChecksRes.results as Array<
      InvoiceRow & {
        source_pdf_r2_key: string | null;
        generated_pdf_r2_key: string | null;
        van_rental_credit_cents: number;
      }
    >;
    const auditLogs = auditLogsRes.results as Array<{
      id: number;
      actor_username: string;
      action: string;
      target_type: string;
      target_id: string;
      station: string | null;
      details_json: string;
      created_at: string;
    }>;

    // 1. Database_Snapshots/flyvan_db_YYYY-MM-DD.json (full machine-restorable export, encrypted fields preserved)
    const dbSnapshotsFolderId = await ensureFolder('Database_Snapshots', 'Database_Snapshots', rootId);
    const snapshotPayload = {
      torontoDay: today,
      tables: {
        users: usersRes.results,
        drivers,
        driver_vehicles: driverVehicles,
        licence_photos: licencePhotos,
        contract_documents: contractDocs,
        invite_contracts: inviteContractsRes.results,
        contract_signatures: contractSigs,
        invites: invitesRes.results,
        submissions: submissionsRes.results,
        fleet: fleetRows,
        fleet_mileage: mileageRows,
        fleet_repairs: repairRows,
        driver_van_overrides: driverOverridesRes.results,
        availability: availabilityRows,
        route_plans: routePlansRes.results,
        routes: routeRows,
        route_events: routeEventsRes.results,
        dispatch_reviews: dispatchReviewsRes.results,
        station_commission: commissionRes.results,
        invoice_checks: invoiceChecks,
        audit_logs: auditLogs,
      },
    };
    await syncDirect(
      `Database_Snapshots/${today}`,
      `flyvan_db_${today}.json`,
      dbSnapshotsFolderId,
      'application/json; charset=utf-8',
      encoder.encode(JSON.stringify(snapshotPayload, null, 2)),
    );

    // 2. Operations_Reports/YYYY-MM-DD/*.csv
    const opsRootId = await ensureFolder('Operations_Reports', 'Operations_Reports', rootId);
    const opsTodayId = await ensureFolder(`Operations_Reports/${today}`, today, opsRootId);

    const driversRosterCsv = toCsvBytes(
      ['ID', 'Name', 'Driver Code', 'Station', 'Status', 'Phone', 'Email', 'Address', 'Contract', 'Insurance', 'SIN', 'Contracts Emailed At', 'Updated At'],
      drivers.map((d) => [
        d.id,
        d.name,
        d.driver_code,
        d.station,
        d.status,
        d.phone,
        d.email,
        d.address,
        d.contract,
        d.insurance,
        maskedSinStatus(d.sin_encrypted),
        d.contracts_emailed_at ?? '',
        d.updated_at,
      ]),
    );
    await syncDirect(`Operations_Reports/${today}/drivers_roster.csv`, 'drivers_roster.csv', opsTodayId, 'text/csv; charset=utf-8', driversRosterCsv);

    const ownApprovedVans = driverVehicles.filter(
      (dv) => dv.stage === 'approved' && dv.choice === 'own' && dv.van_name && driverMap.get(dv.driver_id)?.status !== 'Quit',
    );
    const fleetRosterCsv = toCsvBytes(
      ['Source', 'ID', 'Name', 'Station', 'Ownership', 'Type', 'Make', 'Model', 'Year', 'Plate', 'Active', 'Available', 'Insurance Expiry', 'Safety Expiry', 'Rental Start', 'Rental End', 'Rental Days', 'Rental Cost'],
      [
        ...fleetRows.map((v) => [
          'fleet',
          v.id,
          v.name,
          v.station,
          v.ownership,
          v.vehicle_type,
          v.make,
          v.model,
          v.year,
          v.plate,
          v.active ? 'Yes' : 'No',
          v.available ? 'Yes' : 'No',
          v.insurance_expiry ?? '',
          v.safety_expiry ?? '',
          v.rental_start_date ?? '',
          v.rental_end_date ?? '',
          v.rental_days ?? '',
          v.rental_cost_cents !== null ? formatMoney(v.rental_cost_cents) : '',
        ]),
        ...ownApprovedVans.map((dv) => {
          const owner = driverMap.get(dv.driver_id);
          return [
            'driver_owned',
            dv.driver_id,
            dv.van_name ?? '',
            owner?.station ?? '',
            `Driver Owned (${owner?.name ?? dv.driver_id})`,
            dv.vehicle_type || 'Mini',
            dv.make ?? '',
            dv.model ?? '',
            dv.year ?? '',
            dv.plate ?? '',
            owner?.status === 'Active' ? 'Yes' : 'No',
            '',
            dv.insurance_expiry ?? '',
            dv.safety_expiry ?? '',
            '',
            '',
            '',
            '',
          ];
        }),
      ],
    );
    await syncDirect(`Operations_Reports/${today}/fleet_roster.csv`, 'fleet_roster.csv', opsTodayId, 'text/csv; charset=utf-8', fleetRosterCsv);

    const availCsv = toCsvBytes(
      ['Day', 'Station', 'Driver ID', 'Driver Name', 'Driver Home Station', 'Status', 'Updated At'],
      availabilityRows.map((a) => {
        const drv = driverMap.get(a.driver_id);
        return [a.day, a.station, a.driver_id, drv?.name ?? '', drv?.station ?? '', a.status, a.updated_at];
      }),
    );
    await syncDirect(`Operations_Reports/${today}/availability.csv`, 'availability.csv', opsTodayId, 'text/csv; charset=utf-8', availCsv);

    const dispatchCsv = toCsvBytes(
      ['Day', 'Station', 'Route', 'Driver', 'Driver Code', 'Parcels', 'Van', 'Borrowed Driver Van', 'Updated At'],
      routeRows.map((r) => {
        const drv = driverMap.get(r.driver_id);
        const van = r.van_id ? fleetMap.get(r.van_id) : null;
        const borrowedOwner = r.borrowed_van_driver_id ? driverMap.get(r.borrowed_van_driver_id) : null;
        return [
          r.day,
          r.station,
          r.route,
          drv?.name ?? r.driver_id,
          drv?.driver_code ?? '',
          r.parcels,
          van ? van.name : r.borrowed_van_driver_id ? `Borrowed (${borrowedOwner?.name ?? r.borrowed_van_driver_id})` : 'Own/None',
          borrowedOwner?.name ?? '',
          r.updated_at,
        ];
      }),
    );
    await syncDirect(`Operations_Reports/${today}/dispatch_routes.csv`, 'dispatch_routes.csv', opsTodayId, 'text/csv; charset=utf-8', dispatchCsv);

    const allInvoicesCsv = toCsvBytes(
      ['Week', 'Week Start', 'Week End', 'Station', 'Driver', 'Driver Code', 'Intelcom Gross', 'Commission Rate', 'Flyvan Commission', 'Van Rental Charges', 'Other Deductions', 'Additions', 'WSIB 2%', 'Loaned Van Credit', 'Net Payable', 'Status', 'Recorded At', 'Finalized At'],
      invoiceChecks.map((row) => {
        const drv = driverMap.get(row.driver_id);
        const enriched: InvoiceRow = {
          ...row,
          name: drv?.name ?? row.name ?? '',
          driver_code: drv?.driver_code ?? row.driver_code ?? '',
          address: drv?.address ?? row.address ?? '',
        };
        const p = invoicePresentation(enriched);
        return [
          `Week ${String(p.weekNumber).padStart(2, '0')}`,
          row.week_start,
          p.end,
          row.station,
          enriched.name,
          enriched.driver_code,
          formatMoney(row.intelcom_cents),
          formatRatePercent(row.commission_bps),
          formatMoney(p.m.flyvan),
          formatMoney(p.m.vans),
          formatMoney(row.other_deductions_cents),
          formatMoney(row.additions_cents),
          formatMoney(p.m.wsib),
          formatMoney(p.m.vanRentalCredit),
          formatMoney(p.m.payable),
          row.checked ? 'Ready-to-pay' : 'Draft',
          row.recorded_at,
          row.finalized_at ?? '',
        ];
      }),
    );
    await syncDirect(`Operations_Reports/${today}/weekly_invoices_statements.csv`, 'weekly_invoices_statements.csv', opsTodayId, 'text/csv; charset=utf-8', allInvoicesCsv);

    const auditCsv = toCsvBytes(
      ['ID', 'Created At', 'Actor', 'Action', 'Target Type', 'Target ID', 'Station', 'Details'],
      auditLogs.map((a) => [a.id, a.created_at, a.actor_username, a.action, a.target_type, a.target_id, a.station ?? '', a.details_json]),
    );
    await syncDirect(`Operations_Reports/${today}/audit_logs.csv`, 'audit_logs.csv', opsTodayId, 'text/csv; charset=utf-8', auditCsv);

    // 3. Contract_Templates/ (blank active + archived contract PDFs)
    if (contractDocs.length > 0 && !hasMore) {
      const templatesFolderId = await ensureFolder('Contract_Templates', 'Contract_Templates', rootId);
      for (const doc of contractDocs) {
        if (hasMore) break;
        try {
          const bytes = await unsealFromR2(env.FILES, doc.r2_key, `contract/${doc.id}`, env.DATA_KEY);
          if (bytes) {
            const filename = `${safeDriveName(doc.title)}_${doc.id}${doc.active ? '' : '_archived'}.pdf`;
            await syncDirect(`Contract_Templates/${doc.id}`, filename, templatesFolderId, 'application/pdf', bytes);
          }
        } catch (err) {
          warnings.push(`Contract template #${doc.id}: ${err instanceof Error ? err.message : 'read error'}`);
        }
      }
    }

    // 4. Drivers/<Driver Name (Driver Code)>/
    const driversFolderId = await ensureFolder('Drivers', 'Drivers', rootId);
    for (const drv of drivers) {
      if (hasMore) break;
      const drvKey = `Drivers/driver:${drv.id}`;
      const drvDisplayName = drv.driver_code ? `${drv.name} (${drv.driver_code})` : `${drv.name} (#${drv.id})`;
      const drvFolderId = await ensureFolder(drvKey, drvDisplayName, driversFolderId);

      // Profile.csv (SIN masked!)
      const profileCsv = toCsvBytes(
        ['Driver ID', 'Name', 'Driver Code', 'Station', 'Status', 'Phone', 'Email', 'Address', 'Contract', 'Insurance', 'SIN', 'Work Declaration At', 'Contracts Emailed At', 'Created At', 'Updated At'],
        [
          [
            drv.id,
            drv.name,
            drv.driver_code,
            drv.station,
            drv.status,
            drv.phone,
            drv.email,
            drv.address,
            drv.contract,
            drv.insurance,
            maskedSinStatus(drv.sin_encrypted),
            drv.work_declaration_at ?? '',
            drv.contracts_emailed_at ?? '',
            drv.created_at,
            drv.updated_at,
          ],
        ],
      );
      await syncDirect(`${drvKey}/Profile.csv`, 'Profile.csv', drvFolderId, 'text/csv; charset=utf-8', profileCsv);

      // Licence/
      const drvLicences = licencePhotos.filter((p) => p.driver_id === drv.id);
      const chosenLicences = new Map<'front' | 'back', (typeof drvLicences)[number]>();
      for (const stage of ['pending', 'approved']) {
        for (const p of drvLicences) {
          if (p.stage === stage) chosenLicences.set(p.side, p);
        }
      }
      if (chosenLicences.size > 0 && !hasMore) {
        const licenceFolderId = await ensureFolder(`${drvKey}/Licence`, 'Licence', drvFolderId);
        for (const [side, photo] of chosenLicences.entries()) {
          if (hasMore) break;
          try {
            const bytes = await unsealFromR2(env.FILES, photo.r2_key, `${drv.id}/licence/${side}`, env.DATA_KEY);
            if (bytes) {
              await syncDirect(
                `${drvKey}/Licence/${side}`,
                `licence_${side}.${photo.format}`,
                licenceFolderId,
                mimeForFormat(photo.format),
                bytes,
              );
            }
          } catch (err) {
            warnings.push(`Driver ${drv.name} licence ${side}: ${err instanceof Error ? err.message : 'read error'}`);
          }
        }
      }

      // Vehicle/
      const drvVehicles = driverVehicles.filter((v) => v.driver_id === drv.id);
      const chosenVehicle =
        drvVehicles.find((v) => v.stage === 'approved') ?? drvVehicles.find((v) => v.stage === 'pending') ?? null;
      if (chosenVehicle && !hasMore) {
        const vehFolderId = await ensureFolder(`${drvKey}/Vehicle`, 'Vehicle', drvFolderId);
        const vehCsv = toCsvBytes(
          ['Choice', 'Van Name', 'Vehicle Type', 'Make', 'Model', 'Year', 'Plate', 'Insurance Expiry', 'Safety Expiry'],
          [
            [
              chosenVehicle.choice,
              chosenVehicle.van_name ?? '',
              chosenVehicle.vehicle_type || 'Mini',
              chosenVehicle.make ?? '',
              chosenVehicle.model ?? '',
              chosenVehicle.year ?? '',
              chosenVehicle.plate ?? '',
              chosenVehicle.insurance_expiry ?? '',
              chosenVehicle.safety_expiry ?? '',
            ],
          ],
        );
        await syncDirect(`${drvKey}/Vehicle/Vehicle_Details.csv`, 'Vehicle_Details.csv', vehFolderId, 'text/csv; charset=utf-8', vehCsv);
        if (chosenVehicle.r2_key && !hasMore) {
          try {
            const bytes = await unsealFromR2(env.FILES, chosenVehicle.r2_key, `${drv.id}/registration`, env.DATA_KEY);
            if (bytes) {
              const ext = chosenVehicle.format || 'jpg';
              await syncDirect(
                `${drvKey}/Vehicle/registration`,
                `registration.${ext}`,
                vehFolderId,
                mimeForFormat(ext),
                bytes,
              );
            }
          } catch (err) {
            warnings.push(`Driver ${drv.name} vehicle registration: ${err instanceof Error ? err.message : 'read error'}`);
          }
        }
      }

      // Contracts/
      const drvSigs = contractSigs.filter((s) => s.driver_id === drv.id);
      if (drvSigs.length > 0 && !hasMore) {
        const contractsFolderId = await ensureFolder(`${drvKey}/Contracts`, 'Contracts', drvFolderId);
        for (const sig of drvSigs) {
          if (hasMore) break;
          try {
            const bytes = await unsealFromR2(
              env.FILES,
              sig.personalized_r2_key,
              `invite-contract/${sig.invite_token_hash}/${sig.document_id}`,
              env.DATA_KEY,
            );
            if (bytes) {
              const docTitle = contractDocMap.get(sig.document_id)?.title ?? `Contract_${sig.document_id}`;
              const signedDate = sig.signed_at.slice(0, 10);
              const filename = `${safeDriveName(docTitle)}_Signed_${signedDate}_${sig.id}.pdf`;
              await syncDirect(`${drvKey}/Contracts/${sig.id}`, filename, contractsFolderId, 'application/pdf', bytes);
            }
          } catch (err) {
            warnings.push(`Driver ${drv.name} contract #${sig.id}: ${err instanceof Error ? err.message : 'read error'}`);
          }
        }
      }

      // Invoices/ -> Invoices_Summary.csv + Week __ - Date/
      const drvInvoices = invoiceChecks.filter((inv) => inv.driver_id === drv.id);
      if (drvInvoices.length > 0 && !hasMore) {
        const invoicesFolderId = await ensureFolder(`${drvKey}/Invoices`, 'Invoices', drvFolderId);
        const summaryCsv = toCsvBytes(
          ['Week', 'Week Start', 'Week End', 'Station', 'Intelcom Gross', 'Flyvan Commission', 'Van Rental Charges', 'Other Deductions', 'Additions', 'WSIB 2%', 'Loaned Van Credit', 'Net Payable', 'Status', 'Finalized At'],
          drvInvoices.map((inv) => {
            const enriched: InvoiceRow = { ...inv, name: drv.name, driver_code: drv.driver_code, address: drv.address };
            const p = invoicePresentation(enriched);
            return [
              `Week ${String(p.weekNumber).padStart(2, '0')}`,
              inv.week_start,
              p.end,
              inv.station,
              formatMoney(inv.intelcom_cents),
              formatMoney(p.m.flyvan),
              formatMoney(p.m.vans),
              formatMoney(inv.other_deductions_cents),
              formatMoney(inv.additions_cents),
              formatMoney(p.m.wsib),
              formatMoney(p.m.vanRentalCredit),
              formatMoney(p.m.payable),
              inv.checked ? 'Ready-to-pay' : 'Draft',
              inv.finalized_at ?? '',
            ];
          }),
        );
        await syncDirect(
          `${drvKey}/Invoices/Invoices_Summary.csv`,
          'Invoices_Summary.csv',
          invoicesFolderId,
          'text/csv; charset=utf-8',
          summaryCsv,
        );

        for (const inv of drvInvoices) {
          if (hasMore) break;
          const enriched: InvoiceRow = { ...inv, name: drv.name, driver_code: drv.driver_code, address: drv.address };
          const p = invoicePresentation(enriched);
          const weekPad = String(p.weekNumber).padStart(2, '0');
          const weekFolderName = `Week ${weekPad} - ${inv.week_start}`;
          const weekPath = `${drvKey}/Invoices/week:${inv.id}`;
          const weekFolderId = await ensureFolder(weekPath, weekFolderName, invoicesFolderId);

          // Statement PDF (from R2 if stored, otherwise render from invoice row)
          try {
            let stmtBytes: Uint8Array | null = null;
            if (inv.generated_pdf_r2_key) {
              stmtBytes = await unsealFromR2(
                env.FILES,
                inv.generated_pdf_r2_key,
                `invoice-generated/${inv.id}`,
                env.DATA_KEY,
              );
            }
            if (!stmtBytes) {
              if ((enriched.van_rental_credit_cents ?? 0) > 0) {
                enriched.loaned_van_dates = await loanedVanDatesForDriverWeek(env.DB, enriched.driver_id, enriched.week_start);
              }
              stmtBytes = await generateFlyvanInvoicePdf(enriched, env.BILL_TO_ADDRESS ?? '');
            }
            await syncDirect(
              `${weekPath}/statement`,
              `Flyvan_Statement_Week${weekPad}_${inv.week_start}.pdf`,
              weekFolderId,
              'application/pdf',
              stmtBytes,
            );
          } catch (err) {
            warnings.push(`Driver ${drv.name} invoice ${weekFolderName} statement: ${err instanceof Error ? err.message : 'error'}`);
          }

          // Uploaded Intelcom Source PDF
          if (inv.source_pdf_r2_key && !hasMore) {
            try {
              const srcBytes = await unsealFromR2(
                env.FILES,
                inv.source_pdf_r2_key,
                `invoice-source/${inv.driver_id}/${inv.week_start}`,
                env.DATA_KEY,
              );
              if (srcBytes) {
                await syncDirect(
                  `${weekPath}/intelcom_source`,
                  `Intelcom_Source_Week${weekPad}_${inv.week_start}.pdf`,
                  weekFolderId,
                  'application/pdf',
                  srcBytes,
                );
              }
            } catch (err) {
              warnings.push(`Driver ${drv.name} invoice ${weekFolderName} Intelcom source: ${err instanceof Error ? err.message : 'error'}`);
            }
          }
        }
      }
    }

    // 5. Fleet/<Van Name (Ownership)>/
    const fleetFolderId = await ensureFolder('Fleet', 'Fleet', rootId);
    for (const van of fleetRows) {
      if (hasMore) break;
      const vanKey = `Fleet/van:${van.id}`;
      const vanDisplayName = `${van.name} (${van.ownership})`;
      const vanFolderId = await ensureFolder(vanKey, vanDisplayName, fleetFolderId);

      const vanDetailsCsv = toCsvBytes(
        ['Van ID', 'Name', 'Station', 'Ownership', 'Vehicle Type', 'Make', 'Model', 'Year', 'Plate', 'Oil Change KM', 'Active', 'Available', 'Insurance Expiry', 'Safety Expiry', 'Rental Start', 'Rental End', 'Rental Days', 'Rental Cost', 'Created At'],
        [
          [
            van.id,
            van.name,
            van.station,
            van.ownership,
            van.vehicle_type,
            van.make,
            van.model,
            van.year,
            van.plate,
            van.oil_change_km ?? '',
            van.active ? 'Yes' : 'No',
            van.available ? 'Yes' : 'No',
            van.insurance_expiry ?? '',
            van.safety_expiry ?? '',
            van.rental_start_date ?? '',
            van.rental_end_date ?? '',
            van.rental_days ?? '',
            van.rental_cost_cents !== null ? formatMoney(van.rental_cost_cents) : '',
            van.created_at,
          ],
        ],
      );
      await syncDirect(`${vanKey}/Van_Details.csv`, 'Van_Details.csv', vanFolderId, 'text/csv; charset=utf-8', vanDetailsCsv);

      const vanMileage = mileageRows.filter((m) => m.van_id === van.id);
      if (vanMileage.length > 0 && !hasMore) {
        const mileageCsv = toCsvBytes(
          ['Day', 'Odometer', 'Recorded At'],
          vanMileage.map((m) => [m.day, m.odometer, m.recorded_at]),
        );
        await syncDirect(`${vanKey}/Mileage_History.csv`, 'Mileage_History.csv', vanFolderId, 'text/csv; charset=utf-8', mileageCsv);
      }

      const vanRepairs = repairRows.filter((r) => r.van_id === van.id);
      if (vanRepairs.length > 0 && !hasMore) {
        const repairsCsv = toCsvBytes(
          ['Day', 'Kind', 'Odometer', 'Notes', 'Recorded At'],
          vanRepairs.map((r) => [r.day, r.kind, r.odometer, r.notes, r.recorded_at]),
        );
        await syncDirect(`${vanKey}/Repairs_History.csv`, 'Repairs_History.csv', vanFolderId, 'text/csv; charset=utf-8', repairsCsv);
      }

      if (van.registration_r2_key && !hasMore) {
        try {
          const bytes = await unsealFromR2(env.FILES, van.registration_r2_key, `fleet/${van.id}/registration`, env.DATA_KEY);
          if (bytes) {
            const regFolderId = await ensureFolder(`${vanKey}/Registration`, 'Registration', vanFolderId);
            const ext = van.registration_format || 'jpg';
            await syncDirect(`${vanKey}/Registration/reg`, `registration.${ext}`, regFolderId, mimeForFormat(ext), bytes);
          }
        } catch (err) {
          warnings.push(`Fleet ${van.name} registration: ${err instanceof Error ? err.message : 'read error'}`);
        }
      }
    }

    // Driver-owned vans inside Fleet/ as well
    for (const dv of ownApprovedVans) {
      if (hasMore) break;
      const owner = driverMap.get(dv.driver_id);
      if (!owner || !dv.van_name) continue;
      const ownKey = `Fleet/own:${dv.driver_id}`;
      const ownDisplayName = `${dv.van_name} (Driver Owned)`;
      const ownFolderId = await ensureFolder(ownKey, ownDisplayName, fleetFolderId);

      const ownCsv = toCsvBytes(
        ['Van Name', 'Owner Driver', 'Driver Code', 'Station', 'Driver Status', 'Vehicle Type', 'Make', 'Model', 'Year', 'Plate', 'Insurance Expiry', 'Safety Expiry'],
        [
          [
            dv.van_name,
            owner.name,
            owner.driver_code,
            owner.station,
            owner.status,
            dv.vehicle_type || 'Mini',
            dv.make ?? '',
            dv.model ?? '',
            dv.year ?? '',
            dv.plate ?? '',
            dv.insurance_expiry ?? '',
            dv.safety_expiry ?? '',
          ],
        ],
      );
      await syncDirect(`${ownKey}/Van_Details.csv`, 'Van_Details.csv', ownFolderId, 'text/csv; charset=utf-8', ownCsv);

      if (dv.r2_key && !hasMore) {
        try {
          const bytes = await unsealFromR2(env.FILES, dv.r2_key, `${dv.driver_id}/registration`, env.DATA_KEY);
          if (bytes) {
            const regFolderId = await ensureFolder(`${ownKey}/Registration`, 'Registration', ownFolderId);
            const ext = dv.format || 'jpg';
            await syncDirect(`${ownKey}/Registration/reg`, `registration.${ext}`, regFolderId, mimeForFormat(ext), bytes);
          }
        } catch (err) {
          warnings.push(`Driver-owned van ${dv.van_name} registration: ${err instanceof Error ? err.message : 'read error'}`);
        }
      }
    }

    // 6. Retention cleanup: keep last 30 daily copies + 1st of every month (-01) forever
    const shouldPruneDate = (snapDay: string): boolean => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(snapDay)) return false;
      if (snapDay.endsWith('-01')) return false;
      return dayDiff(snapDay, today) > RETENTION_DAYS;
    };

    const [opsChildren, dbChildren] = await Promise.all([
      drive.listChildren(opsRootId),
      drive.listChildren(dbSnapshotsFolderId),
    ]);
    for (const child of opsChildren) {
      if (shouldPruneDate(child.name)) {
        await drive.trashFile(child.id);
        const prefix = `Operations_Reports/${child.name}`;
        folderCache.delete(prefix);
        await env.DB.prepare('DELETE FROM backup_folders WHERE path = ?').bind(prefix).run();
        await env.DB.prepare('DELETE FROM backup_files WHERE logical_path LIKE ?').bind(`${prefix}/%`).run();
        prunedCount++;
      }
    }
    for (const child of dbChildren) {
      const m = child.name.match(/^flyvan_db_(\d{4}-\d{2}-\d{2})\.json$/);
      if (m && shouldPruneDate(m[1])) {
        await drive.trashFile(child.id);
        const key = `Database_Snapshots/${m[1]}`;
        fileCache.delete(key);
        await env.DB.prepare('DELETE FROM backup_files WHERE logical_path = ?').bind(key).run();
        prunedCount++;
      }
    }

    const status: 'success' | 'partial' = hasMore ? 'partial' : 'success';
    const finishedAt = new Date().toISOString();
    await env.DB.prepare(
      `UPDATE backup_runs
       SET finished_at = ?, status = ?, files_uploaded = ?, files_skipped = ?, bytes_uploaded = ?, pruned_count = ?, details_json = ?
       WHERE id = ?`,
    )
      .bind(
        finishedAt,
        status,
        filesUploaded,
        filesSkipped,
        bytesUploaded,
        prunedCount,
        JSON.stringify({ warnings, hasMore, torontoDay: today }),
        runId,
      )
      .run();

    logJson('info', 'Google Drive backup completed', {
      runId,
      triggerKind,
      status,
      filesUploaded,
      filesSkipped,
      bytesUploaded,
      prunedCount,
      warningCount: warnings.length,
    });

    return {
      runId,
      status,
      filesUploaded,
      filesSkipped,
      bytesUploaded,
      prunedCount,
      hasMore,
      warnings,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const finishedAt = new Date().toISOString();
    await env.DB.prepare(
      `UPDATE backup_runs
       SET finished_at = ?, status = 'failed', files_uploaded = ?, files_skipped = ?, bytes_uploaded = ?, pruned_count = ?, error_message = ?, details_json = ?
       WHERE id = ?`,
    )
      .bind(
        finishedAt,
        filesUploaded,
        filesSkipped,
        bytesUploaded,
        prunedCount,
        errorMessage.slice(0, 1000),
        JSON.stringify({ warnings, torontoDay: today }),
        runId,
      )
      .run();

    logJson('error', 'Google Drive backup failed', {
      runId,
      triggerKind,
      error: errorMessage,
    });

    if (triggerKind === 'cron' && settings.alertEmail) {
      await sendBackupFailureEmail({
        env,
        to: settings.alertEmail,
        day: today,
        triggerKind,
        errorMessage,
      }).catch(() => {});
    }

    return {
      runId,
      status: 'failed',
      filesUploaded,
      filesSkipped,
      bytesUploaded,
      prunedCount,
      hasMore: false,
      warnings,
      errorMessage,
    };
  }
}

async function purgeOrphanedR2Objects(env: Env): Promise<number> {
  const [cdRes, lpRes, dvRes, csRes, icRes, flRes, invSrcRes, invGenRes] = await env.DB.batch([
    env.DB.prepare('SELECT r2_key FROM contract_documents WHERE r2_key IS NOT NULL'),
    env.DB.prepare('SELECT r2_key FROM licence_photos WHERE r2_key IS NOT NULL'),
    env.DB.prepare('SELECT r2_key FROM driver_vehicles WHERE r2_key IS NOT NULL'),
    env.DB.prepare('SELECT personalized_r2_key AS r2_key FROM contract_signatures WHERE personalized_r2_key IS NOT NULL'),
    env.DB.prepare('SELECT personalized_r2_key AS r2_key FROM invite_contracts WHERE personalized_r2_key IS NOT NULL'),
    env.DB.prepare('SELECT registration_r2_key AS r2_key FROM fleet WHERE registration_r2_key IS NOT NULL'),
    env.DB.prepare('SELECT source_pdf_r2_key AS r2_key FROM invoice_checks WHERE source_pdf_r2_key IS NOT NULL'),
    env.DB.prepare('SELECT generated_pdf_r2_key AS r2_key FROM invoice_checks WHERE generated_pdf_r2_key IS NOT NULL'),
  ]);
  const referencedKeys = new Set<string>();
  for (const res of [cdRes, lpRes, dvRes, csRes, icRes, flRes, invSrcRes, invGenRes]) {
    for (const row of res.results as Array<{ r2_key?: string | null }>) {
      if (row.r2_key) referencedKeys.add(row.r2_key);
    }
  }
  let deletedCount = 0;
  let cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ cursor, limit: 500 });
    const orphanKeys = listed.objects.map((o) => o.key).filter((k) => !referencedKeys.has(k));
    if (orphanKeys.length > 0) {
      await env.FILES.delete(orphanKeys);
      deletedCount += orphanKeys.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return deletedCount;
}

export async function clearGoogleDriveBackups(
  env: Env,
  fetchFn?: typeof fetch,
): Promise<{ trashedCount: number; deletedR2Count: number }> {
  const settings = await loadBackupSettings(env.DB, env);
  if (!isBackupConfigured(settings)) {
    throw new Error('Google Drive is not connected yet.');
  }

  const accessToken = await refreshGoogleAccessToken(
    {
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      refreshToken: settings.refreshToken,
    },
    fetchFn,
  );
  const drive = new GDriveClient(accessToken, fetchFn);

  let rootId = settings.rootFolderId;
  if (rootId) {
    const ok = await drive.verifyFolderExists(rootId);
    if (!ok) {
      throw new Error(`Configured Google Drive Root Folder ID (${rootId}) was not found or is trashed.`);
    }
  } else {
    const cachedRoot = await env.DB.prepare("SELECT gdrive_folder_id FROM backup_folders WHERE path = '__root__'").first<{
      gdrive_folder_id: string;
    }>();
    if (cachedRoot?.gdrive_folder_id && (await drive.verifyFolderExists(cachedRoot.gdrive_folder_id))) {
      rootId = cachedRoot.gdrive_folder_id;
    } else {
      rootId = await drive.findOrCreateFolder(settings.folderName || DEFAULT_FOLDER_NAME, null);
    }
  }

  const children = await drive.listChildren(rootId);
  let trashedCount = 0;
  for (const child of children) {
    await drive.trashFile(child.id);
    trashedCount++;
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM backup_files'),
    env.DB.prepare('DELETE FROM backup_folders'),
    env.DB.prepare('DELETE FROM backup_runs'),
  ]);

  const deletedR2Count = await purgeOrphanedR2Objects(env);
  return { trashedCount, deletedR2Count };
}

export async function clearAllOperationsData(
  env: Env,
  fetchFn?: typeof fetch,
): Promise<{ trashedDriveCount: number; deletedR2Count: number; driveWarning?: string }> {
  let trashedDriveCount = 0;
  let driveWarning: string | undefined;

  const settings = await loadBackupSettings(env.DB, env);
  if (isBackupConfigured(settings)) {
    try {
      const res = await clearGoogleDriveBackups(env, fetchFn);
      trashedDriveCount = res.trashedCount;
    } catch (err) {
      driveWarning = err instanceof Error ? err.message : 'Could not clear Google Drive folder.';
    }
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM driver_van_overrides'),
    env.DB.prepare('DELETE FROM availability'),
    env.DB.prepare('DELETE FROM route_events'),
    env.DB.prepare('DELETE FROM routes'),
    env.DB.prepare('DELETE FROM route_plans'),
    env.DB.prepare('DELETE FROM dispatch_reviews'),
    env.DB.prepare('DELETE FROM invoice_checks'),
    env.DB.prepare('DELETE FROM fleet_mileage'),
    env.DB.prepare('DELETE FROM fleet_repairs'),
    env.DB.prepare('DELETE FROM fleet'),
    env.DB.prepare('DELETE FROM contract_signatures'),
    env.DB.prepare('DELETE FROM invite_contracts'),
    env.DB.prepare('DELETE FROM invites'),
    env.DB.prepare('DELETE FROM submissions'),
    env.DB.prepare('DELETE FROM driver_vehicles'),
    env.DB.prepare('DELETE FROM licence_photos'),
    env.DB.prepare('DELETE FROM drivers'),
    env.DB.prepare('DELETE FROM backup_files'),
    env.DB.prepare('DELETE FROM backup_folders'),
    env.DB.prepare('DELETE FROM backup_runs'),
    env.DB.prepare('DELETE FROM audit_logs'),
    env.DB.prepare(
      "DELETE FROM sqlite_sequence WHERE name IN ('drivers','submissions','contract_signatures','fleet','fleet_repairs','routes','route_events','invoice_checks','backup_runs','audit_logs')",
    ),
  ]);

  const deletedR2Count = await purgeOrphanedR2Objects(env);
  return { trashedDriveCount, deletedR2Count, driveWarning };
}

export function formatBackupBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export { offsetDay };
