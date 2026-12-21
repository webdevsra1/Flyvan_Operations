import { Hono } from 'hono';
import { formatTorontoTimestamp, type Station } from '../lib/constants';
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
}

contractRoutes.get('/contracts', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const docs = (
    await c.env.DB.prepare(
      'SELECT id, title, kind, sha256, r2_key, uploaded_at, active FROM contract_documents ORDER BY id DESC',
    ).all<ContractDocRow>()
  ).results;

  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title="Contract Documents"
      subtitle="Upload immutable PDF templates for driver onboarding and vehicle rentals."
      user={user}
      activePath="/contracts"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <Card
        title="Upload Approved PDF Contract"
        subtitle="Driver contracts can be selected per invite. The active Vehicle Rental Agreement is attached automatically and shown only when a driver chooses a Flyvan van. Uploading a new rental version archives the previous active rental version for new links."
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

      <Card title={`Document Versions (${docs.length})`}>
        {docs.length === 0 ? (
          <p class="text-sm text-slate-500">No contracts uploaded yet.</p>
        ) : (
          <div class="grid gap-3 md:grid-cols-2">
            {docs.map((d) => (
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
                </div>

                <div class="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3">
                  <a
                    href={`/contracts/${d.id}/pdf`}
                    class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                  >
                    Download Original PDF
                  </a>
                  {d.active === 1 && (
                    <form method="post" action={`/contracts/${d.id}/archive`}>
                      <button
                        type="submit"
                        class="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100 cursor-pointer"
                      >
                        Archive Version
                      </button>
                    </form>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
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
  if (kind === 'rental') {
    await c.env.DB.prepare("UPDATE contract_documents SET active = 0 WHERE kind = 'rental' AND active = 1").run();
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

  return c.redirect('/contracts?success=' + encodeURIComponent(`Uploaded "${title}".`));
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
  if (!bytes) return c.text('Stored file unavailable.', 404);

  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="flyvan-contract-${doc.id}.pdf"`,
      'Content-Length': String(bytes.byteLength),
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
