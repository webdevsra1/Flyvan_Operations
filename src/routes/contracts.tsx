import { Hono } from 'hono';
import { formatTorontoTimestamp } from '../lib/constants';
import { sealToR2, sha256Hex, unsealFromR2 } from '../lib/crypto';
import { readValidatedPdf } from '../lib/validation';
import { getClientIp, type AppVariables } from '../services/auth';
import { recordAudit } from '../services/audit';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, Field, PrimaryButton } from '../views/ui';

export const contractRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface ContractDocRow {
  id: number;
  title: string;
  kind: 'general' | 'rental';
  sha256: string;
  r2_key: string;
  uploaded_at: string;
  active: number;
  sig_count: number;
  invite_count: number;
}

function ContractCard({ d }: { d: ContractDocRow }) {
  const refCount = Number(d.sig_count ?? 0) + Number(d.invite_count ?? 0);
  const canDelete = refCount === 0;

  return (
    <div class="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/50 p-4">
      <div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <strong class="text-sm font-bold text-slate-900">{d.title}</strong>
          <div class="flex items-center gap-1.5">
            <Badge
              text={d.kind === 'rental' ? 'Vehicle rental' : 'Driver contract'}
              tone={d.kind === 'rental' ? 'blue' : 'purple'}
            />
            <Badge text={d.active ? 'Active' : 'Archived'} tone={d.active ? 'green' : 'slate'} />
          </div>
        </div>
        <p class="mt-2 font-mono text-xs text-slate-500">
          SHA-256: {d.sha256.slice(0, 16)}… · Uploaded {formatTorontoTimestamp(d.uploaded_at)}
        </p>
        {!canDelete && (
          <p class="mt-1 text-xs text-slate-500">
            Linked to {Number(d.sig_count ?? 0)} signed record{Number(d.sig_count ?? 0) === 1 ? '' : 's'} /{' '}
            {Number(d.invite_count ?? 0)} invite{Number(d.invite_count ?? 0) === 1 ? '' : 's'} (cannot permanently delete).
          </p>
        )}
      </div>

      <div class="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3">
        <a
          href={`/contracts/${d.id}/pdf`}
          class="inline-flex h-8 items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100"
        >
          Download Original PDF
        </a>
        {d.active === 1 ? (
          <form method="post" action={`/contracts/${d.id}/archive`}>
            <button
              type="submit"
              class="inline-flex h-8 items-center rounded-lg border border-amber-300 bg-amber-50 px-3 text-xs font-semibold text-amber-800 hover:bg-amber-100 cursor-pointer"
            >
              Archive Version
            </button>
          </form>
        ) : (
          <form method="post" action={`/contracts/${d.id}/restore`}>
            <button
              type="submit"
              class="inline-flex h-8 items-center rounded-lg border border-emerald-300 bg-emerald-50 px-3 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 cursor-pointer"
            >
              Restore
            </button>
          </form>
        )}
        {canDelete && (
          <form
            method="post"
            action={`/contracts/${d.id}/delete`}
            data-confirm-title={`Delete "${d.title}"?`}
            data-confirm-body={`Are you sure you want to permanently delete "${d.title}"? This removes the document record and its PDF file from storage.`}
            data-confirm-label="Yes, Delete Contract"
          >
            <button
              type="submit"
              class="inline-flex h-8 items-center rounded-lg border border-rose-300 bg-rose-50 px-3 text-xs font-semibold text-rose-700 hover:bg-rose-100 cursor-pointer"
            >
              Delete
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

contractRoutes.get('/contracts', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const docs = (
    await c.env.DB.prepare(
      `SELECT cd.id, cd.title, cd.kind, cd.sha256, cd.r2_key, cd.uploaded_at, cd.active,
              (SELECT COUNT(*) FROM contract_signatures cs WHERE cs.document_id = cd.id) AS sig_count,
              (SELECT COUNT(*) FROM invite_contracts ic WHERE ic.document_id = cd.id) AS invite_count
       FROM contract_documents cd
       ORDER BY cd.id DESC`,
    ).all<ContractDocRow>()
  ).results;

  const activeDocs = docs.filter((d) => d.active === 1);
  const archivedDocs = docs.filter((d) => d.active === 0);

  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title="Contract Documents"
      subtitle="Upload approved PDF templates for driver onboarding and vehicle rentals."
      user={user}
      activePath="/contracts"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <Card
        title="Upload Approved PDF Contract"
        subtitle="Uploading a new Vehicle Rental Agreement or a Driver Contract with the same title automatically archives the older active version so only the latest version is offered on new onboarding links."
      >
        <form method="post" action="/contracts" enctype="multipart/form-data" class="grid items-start gap-4 md:grid-cols-2 lg:grid-cols-3">
          <Field label="Contract Title" required>
            <input name="title" type="text" required maxlength={120} placeholder="e.g. Flyvan Driver Services Agreement 2027" />
          </Field>
          <Field label="Contract Type" required>
            <select name="kind">
              <option value="general">Driver contract</option>
              <option value="rental">Vehicle rental agreement</option>
            </select>
          </Field>
          <Field label="Approved PDF (max 5 MB)" required className="md:col-span-2 lg:col-span-1">
            <input name="document" type="file" accept="application/pdf,.pdf" required />
          </Field>
          <div class="flex justify-end md:col-span-2 lg:col-span-3">
            <PrimaryButton label="Upload Contract PDF" className="w-full sm:w-auto" />
          </div>
        </form>
      </Card>

      <Card title={`Active Contracts (${activeDocs.length})`}>
        {activeDocs.length === 0 ? (
          <p class="text-sm text-slate-500">No active contracts uploaded yet.</p>
        ) : (
          <div class="grid gap-3 md:grid-cols-2">
            {activeDocs.map((d) => (
              <ContractCard d={d} />
            ))}
          </div>
        )}
      </Card>

      {archivedDocs.length > 0 && (
        <details class="group rounded-2xl border border-slate-200/90 bg-white shadow-xs">
          <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-5 py-4 text-sm font-bold text-slate-900 hover:bg-slate-50/70">
            <span>Archived Versions ({archivedDocs.length})</span>
            <span class="text-xs font-semibold text-brand-700 group-open:hidden">Show ▾</span>
            <span class="hidden text-xs font-semibold text-slate-500 group-open:inline">Hide ▴</span>
          </summary>
          <div class="grid gap-3 border-t border-slate-200 p-5 md:grid-cols-2">
            {archivedDocs.map((d) => (
              <ContractCard d={d} />
            ))}
          </div>
        </details>
      )}
    </Layout>,
  );
});

contractRoutes.post('/contracts', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const formData = await c.req.formData();
  const title = String(formData.get('title') ?? '').trim();
  const kind = String(formData.get('kind') ?? 'general');
  if (!title || title.length > 120 || !['general', 'rental'].includes(kind)) {
    return c.redirect('/contracts?error=' + encodeURIComponent('Enter a contract title and choose a valid contract type.'));
  }

  let bytes: Uint8Array;
  try {
    bytes = await readValidatedPdf(formData.get('document'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Upload a valid PDF of 5 MB or smaller.';
    return c.redirect('/contracts?error=' + encodeURIComponent(msg));
  }

  const digest = await sha256Hex(bytes);
  const existing = await c.env.DB.prepare('SELECT id FROM contract_documents WHERE sha256 = ?').bind(digest).first();
  if (existing) {
    return c.redirect('/contracts?error=' + encodeURIComponent('This exact PDF file is already on file.'));
  }

  const now = new Date().toISOString();
  let archivedCount = 0;
  if (kind === 'rental') {
    const res = await c.env.DB.prepare("UPDATE contract_documents SET active = 0 WHERE kind = 'rental' AND active = 1").run();
    archivedCount = Number(res.meta.changes ?? 0);
  } else {
    const res = await c.env.DB.prepare(
      "UPDATE contract_documents SET active = 0 WHERE kind = 'general' AND active = 1 AND LOWER(TRIM(title)) = LOWER(TRIM(?))",
    )
      .bind(title)
      .run();
    archivedCount = Number(res.meta.changes ?? 0);
  }

  const tempKey = `contracts/pending-${digest}.pdf`;
  const inserted = await c.env.DB.prepare(
    'INSERT INTO contract_documents (title, kind, sha256, r2_key, uploaded_at, uploaded_by, active) VALUES (?, ?, ?, ?, ?, ?, 1)',
  )
    .bind(title, kind, digest, tempKey, now, user.id)
    .run();

  const docId = Number(inserted.meta.last_row_id);
  const finalKey = `contracts/${docId}/original.pdf`;

  try {
    await sealToR2(c.env.FILES, finalKey, bytes, `contract/${docId}`, c.env.DATA_KEY, {
      title,
      kind,
      sha256: digest,
    });
    await c.env.DB.prepare('UPDATE contract_documents SET r2_key = ? WHERE id = ?').bind(finalKey, docId).run();
  } catch (err) {
    await c.env.DB.prepare('DELETE FROM contract_documents WHERE id = ?').bind(docId).run();
    throw err;
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'contract_uploaded',
    targetType: 'contract_document',
    targetId: docId,
    details: { title, kind, sha256: digest },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  const msg = archivedCount > 0
    ? `Uploaded "${title}" and archived ${archivedCount} previous active version${archivedCount === 1 ? '' : 's'}.`
    : `Uploaded "${title}".`;
  return c.redirect('/contracts?success=' + encodeURIComponent(msg));
});

contractRoutes.get('/contracts/:id/pdf', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const doc = await c.env.DB.prepare('SELECT id, r2_key FROM contract_documents WHERE id = ?')
    .bind(id)
    .first<{ id: number; r2_key: string }>();
  if (!doc) return c.text('Document unavailable.', 404);

  const bytes = await unsealFromR2(c.env.FILES, doc.r2_key, `contract/${doc.id}`, c.env.DATA_KEY);
  if (!bytes || bytes.byteLength === 0) return c.text('Stored file unavailable.', 404);

  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="flyvan-contract-${doc.id}.pdf"`,
      'Content-Length': String(bytes.byteLength),
      'Accept-Ranges': 'none',
    },
  });
});

contractRoutes.post('/contracts/:id/archive', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  await c.env.DB.prepare('UPDATE contract_documents SET active = 0 WHERE id = ?').bind(id).run();

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'contract_archived',
    targetType: 'contract_document',
    targetId: id,
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/contracts?success=' + encodeURIComponent('Contract version archived.'));
});

contractRoutes.post('/contracts/:id/restore', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const doc = await c.env.DB.prepare('SELECT id, title, kind FROM contract_documents WHERE id = ?')
    .bind(id)
    .first<{ id: number; title: string; kind: 'general' | 'rental' }>();
  if (!doc) return c.redirect('/contracts?error=' + encodeURIComponent('Contract not found.'));

  const statements: D1PreparedStatement[] = [];
  if (doc.kind === 'rental') {
    statements.push(c.env.DB.prepare("UPDATE contract_documents SET active = 0 WHERE kind = 'rental' AND active = 1"));
  } else {
    statements.push(
      c.env.DB.prepare(
        "UPDATE contract_documents SET active = 0 WHERE kind = 'general' AND active = 1 AND LOWER(TRIM(title)) = LOWER(TRIM(?))",
      ).bind(doc.title),
    );
  }
  statements.push(c.env.DB.prepare('UPDATE contract_documents SET active = 1 WHERE id = ?').bind(id));
  await c.env.DB.batch(statements);

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'contract_restored',
    targetType: 'contract_document',
    targetId: id,
    details: { title: doc.title, kind: doc.kind },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/contracts?success=' + encodeURIComponent(`Restored "${doc.title}".`));
});

contractRoutes.post('/contracts/:id/delete', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const doc = await c.env.DB.prepare(
    `SELECT cd.id, cd.title, cd.r2_key, cd.active,
            (SELECT COUNT(*) FROM contract_signatures cs WHERE cs.document_id = cd.id) AS sig_count,
            (SELECT COUNT(*) FROM invite_contracts ic WHERE ic.document_id = cd.id) AS invite_count
     FROM contract_documents cd
     WHERE cd.id = ?`,
  )
    .bind(id)
    .first<{ id: number; title: string; r2_key: string; active: number; sig_count: number; invite_count: number }>();

  if (!doc) return c.redirect('/contracts?error=' + encodeURIComponent('Contract not found.'));

  if (Number(doc.sig_count ?? 0) > 0 || Number(doc.invite_count ?? 0) > 0) {
    if (doc.active === 1) {
      await c.env.DB.prepare('UPDATE contract_documents SET active = 0 WHERE id = ?').bind(id).run();
    }
    return c.redirect(
      '/contracts?error=' +
        encodeURIComponent(
          `"${doc.title}" is linked to existing driver invites or signed records and cannot be permanently deleted. It has been archived so it will not appear on new onboarding links.`,
        ),
    );
  }

  await c.env.DB.prepare('DELETE FROM contract_documents WHERE id = ?').bind(id).run();
  await c.env.FILES.delete(doc.r2_key).catch(() => {});

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'contract_deleted',
    targetType: 'contract_document',
    targetId: id,
    details: { title: doc.title },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/contracts?success=' + encodeURIComponent(`Deleted "${doc.title}".`));
});
