export interface EmailPdfAttachment {
  filename: string;
  bytes: Uint8Array;
}

export interface EmailSendResult {
  sent: boolean;
  reason?: string;
  id?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function isEmailConfigured(env: Env): boolean {
  return Boolean(env.RESEND_API_KEY?.trim() && env.EMAIL_FROM?.trim());
}

async function sendResendEmail(params: {
  env: Env;
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: EmailPdfAttachment[];
}): Promise<EmailSendResult> {
  const apiKey = params.env.RESEND_API_KEY?.trim();
  const from = params.env.EMAIL_FROM?.trim();
  if (!apiKey || !from) {
    return {
      sent: false,
      reason: 'Email not configured (set RESEND_API_KEY and EMAIL_FROM Worker secrets).',
    };
  }
  if (!params.to || !params.to.includes('@')) {
    return { sent: false, reason: 'Driver does not have a valid email address on file.' };
  }

  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [params.to],
        subject: params.subject,
        html: params.html,
        text: params.text,
        ...(params.attachments?.length
          ? {
              attachments: params.attachments.map((a) => ({
                filename: a.filename,
                content: bytesToBase64(a.bytes),
              })),
            }
          : {}),
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'TimeoutError';
    return {
      sent: false,
      reason: isTimeout
        ? 'Email provider timed out after 10 seconds. Please retry.'
        : `Email request failed: ${err instanceof Error ? err.message : 'network error'}`,
    };
  }

  if (!response.ok) {
    const errText = (await response.text().catch(() => '')).slice(0, 240);
    return {
      sent: false,
      reason: `Email provider returned HTTP ${response.status}${errText ? `: ${errText}` : ''}`,
    };
  }

  const data = (await response.json().catch(() => ({}))) as { id?: string };
  return { sent: true, id: data.id };
}

export async function sendTestEmail(params: {
  env: Env;
  to: string;
  actorName: string;
}): Promise<EmailSendResult> {
  const safeName = escapeHtml(params.actorName);
  const from = escapeHtml(params.env.EMAIL_FROM?.trim() || '');
  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e293b;line-height:1.5;max-width:600px;margin:0 auto;">
      <h2 style="color:#510bb8;margin-bottom:8px;">Flyvan Express Email Test</h2>
      <p>Hi ${safeName},</p>
      <p>This is a test message confirming that Flyvan Operations email delivery is working properly from <strong>${from}</strong>.</p>
      <p style="font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:12px;margin-top:24px;">Flyvan Express Operations · Ottawa &amp; Pembroke</p>
    </div>
  `.trim();

  const text = [
    `Hi ${params.actorName},`,
    '',
    `This is a test message confirming that Flyvan Operations email delivery is working properly from ${params.env.EMAIL_FROM?.trim() || ''}.`,
    '',
    'Flyvan Express Operations · Ottawa & Pembroke',
  ].join('\n');

  return sendResendEmail({
    env: params.env,
    to: params.to,
    subject: 'Flyvan Express Operations — Test Email',
    html,
    text,
  });
}

export async function sendSignedContractsEmail(params: {
  env: Env;
  to: string;
  driverName: string;
  driverCode?: string;
  attachments: EmailPdfAttachment[];
}): Promise<EmailSendResult> {
  if (params.attachments.length === 0) {
    return { sent: false, reason: 'No signed contract PDFs attached.' };
  }

  const safeName = escapeHtml(params.driverName);
  const codeLine = params.driverCode ? ` (Driver ID: ${escapeHtml(params.driverCode)})` : '';
  const listHtml = params.attachments.map((a) => `<li>${escapeHtml(a.filename)}</li>`).join('');
  const listText = params.attachments.map((a) => `- ${a.filename}`).join('\n');

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e293b;line-height:1.5;max-width:600px;margin:0 auto;">
      <h2 style="color:#510bb8;margin-bottom:8px;">Your Signed Flyvan Express Agreements</h2>
      <p>Hi ${safeName},</p>
      <p>Welcome to Flyvan Express${codeLine}! Attached are copies of your signed onboarding agreement${params.attachments.length === 1 ? '' : 's'} for your records:</p>
      <ul>${listHtml}</ul>
      <p style="margin-top:20px;font-size:13px;color:#475569;">Please keep these copies for your records. If you have any questions, reply to your Flyvan Express supervisor.</p>
      <p style="font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:12px;margin-top:24px;">Flyvan Express Operations · Ottawa &amp; Pembroke</p>
    </div>
  `.trim();

  const text = [
    `Hi ${params.driverName},`,
    '',
    `Welcome to Flyvan Express${params.driverCode ? ` (Driver ID: ${params.driverCode})` : ''}!`,
    'Attached are copies of your signed onboarding agreement(s) for your records:',
    listText,
    '',
    'If you have any questions, please reach out to your Flyvan Express supervisor.',
    '',
    'Flyvan Express Operations · Ottawa & Pembroke',
  ].join('\n');

  return sendResendEmail({
    env: params.env,
    to: params.to,
    subject: `Your Signed Flyvan Express Agreement${params.attachments.length === 1 ? '' : 's'}`,
    html,
    text,
    attachments: params.attachments,
  });
}

export async function sendOnboardingInviteEmail(params: {
  env: Env;
  to: string;
  driverName: string;
  inviteUrl: string;
}): Promise<EmailSendResult> {
  const safeName = escapeHtml(params.driverName);
  const safeUrl = escapeHtml(params.inviteUrl);

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e293b;line-height:1.5;max-width:600px;margin:0 auto;">
      <h2 style="color:#510bb8;margin-bottom:8px;">Complete Your Flyvan Express Onboarding</h2>
      <p>Hi ${safeName},</p>
      <p>Please use the secure link below to complete your Flyvan Express profile, upload your documents, and review &amp; sign your agreements.</p>
      <p style="margin:24px 0;">
        <a href="${safeUrl}" style="display:inline-block;background:#510bb8;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;">Open Onboarding Form</a>
      </p>
      <p style="font-size:13px;color:#475569;">Or copy this link into your browser:<br /><a href="${safeUrl}" style="color:#510bb8;word-break:break-all;">${safeUrl}</a></p>
      <p style="font-size:12px;color:#64748b;margin-top:16px;">This link expires in 24 hours and accepts one submission.</p>
      <p style="font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:12px;margin-top:24px;">Flyvan Express Operations · Ottawa &amp; Pembroke</p>
    </div>
  `.trim();

  const text = [
    `Hi ${params.driverName},`,
    '',
    'Please use the secure link below to complete your Flyvan Express profile, upload your documents, and review & sign your agreements:',
    params.inviteUrl,
    '',
    'This link expires in 24 hours and accepts one submission.',
    '',
    'Flyvan Express Operations · Ottawa & Pembroke',
  ].join('\n');

  return sendResendEmail({
    env: params.env,
    to: params.to,
    subject: 'Complete Your Flyvan Express Onboarding',
    html,
    text,
  });
}

export async function sendInvoicePdfEmail(params: {
  env: Env;
  to: string;
  driverName: string;
  weekStart: string;
  weekEnd: string;
  netPay: string;
  attachment: EmailPdfAttachment;
}): Promise<EmailSendResult> {
  const safeName = escapeHtml(params.driverName);

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e293b;line-height:1.5;max-width:600px;margin:0 auto;">
      <h2 style="color:#510bb8;margin-bottom:8px;">Your Flyvan Express Weekly Statement</h2>
      <p>Hi ${safeName},</p>
      <p>Attached is your weekly payment statement for <strong>${escapeHtml(params.weekStart)} to ${escapeHtml(params.weekEnd)}</strong>.</p>
      <p style="font-size:15px;"><strong>Net Payable:</strong> ${escapeHtml(params.netPay)} CAD</p>
      <p style="font-size:13px;color:#475569;">Please review the attached PDF and reach out to your Flyvan Express supervisor if you have any questions.</p>
      <p style="font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:12px;margin-top:24px;">Flyvan Express Operations · Ottawa &amp; Pembroke</p>
    </div>
  `.trim();

  const text = [
    `Hi ${params.driverName},`,
    '',
    `Attached is your Flyvan Express weekly payment statement for ${params.weekStart} to ${params.weekEnd}.`,
    `Net Payable: ${params.netPay} CAD`,
    '',
    'Please reach out to your Flyvan Express supervisor if you have any questions.',
    '',
    'Flyvan Express Operations · Ottawa & Pembroke',
  ].join('\n');

  return sendResendEmail({
    env: params.env,
    to: params.to,
    subject: `Flyvan Express Statement · ${params.weekStart} to ${params.weekEnd}`,
    html,
    text,
    attachments: [params.attachment],
  });
}

export async function sendBackupFailureEmail(params: {
  env: Env;
  to: string;
  day: string;
  triggerKind: string;
  errorMessage: string;
}): Promise<EmailSendResult> {
  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e293b;line-height:1.5;max-width:600px;margin:0 auto;">
      <h2 style="color:#be123c;margin-bottom:8px;">Flyvan Backup Failed (${escapeHtml(params.day)})</h2>
      <p>The automated Google Drive backup (<strong>${escapeHtml(params.triggerKind)}</strong>) failed.</p>
      <p style="background:#fff1f2;border:1px solid #fecdd3;border-radius:8px;padding:12px;color:#9f1239;font-family:monospace;font-size:13px;">${escapeHtml(params.errorMessage)}</p>
      <p style="font-size:13px;color:#475569;">Sign in to Flyvan Operations &rarr; <strong>Backups</strong> to reconnect Google Drive or run a manual backup.</p>
      <p style="font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:12px;margin-top:24px;">Flyvan Express Operations · Ottawa &amp; Pembroke</p>
    </div>
  `.trim();

  const text = [
    `Flyvan Google Drive Backup Failed (${params.day})`,
    `Trigger: ${params.triggerKind}`,
    `Error: ${params.errorMessage}`,
    '',
    'Open Flyvan Operations -> Backups to inspect or retry.',
  ].join('\n');

  return sendResendEmail({
    env: params.env,
    to: params.to,
    subject: `[Alert] Flyvan Backup Failed · ${params.day}`,
    html,
    text,
  });
}
