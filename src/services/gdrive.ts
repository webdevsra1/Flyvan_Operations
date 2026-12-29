export interface GDriveFileItem {
  id: string;
  name: string;
  mimeType: string;
}

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

function escapeDriveQueryValue(val: string): string {
  return val.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

function buildMultipartRelatedBody(
  metadata: Record<string, unknown>,
  bytes: Uint8Array,
  mimeType: string,
): { body: Uint8Array; boundary: string } {
  const boundary = `flyvan_boundary_${crypto.randomUUID().replaceAll('-', '')}`;
  const encoder = new TextEncoder();
  const part1 = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
  );
  const part3 = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(part1.length + bytes.length + part3.length);
  body.set(part1, 0);
  body.set(bytes, part1.length);
  body.set(part3, part1.length + bytes.length);
  return { body, boundary };
}

export function buildGoogleOAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  loginHint?: string;
}): string {
  const qs = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: params.state,
  });
  if (params.loginHint) {
    qs.set('login_hint', params.loginHint);
  }
  return `https://accounts.google.com/o/oauth2/v2/auth?${qs.toString()}`;
}

const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export async function exchangeGoogleOAuthCode(
  params: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  },
  fetchFn: typeof fetch = defaultFetch,
): Promise<{ refreshToken: string; accessToken: string; email: string }> {
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: params.code,
      client_id: params.clientId,
      client_secret: params.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !payload.access_token) {
    throw new Error(payload.error_description || payload.error || `Google OAuth token exchange failed (HTTP ${res.status}).`);
  }
  if (!payload.refresh_token) {
    throw new Error('Google did not return a refresh token. Please revoke previous app access or retry with consent prompt.');
  }

  let email = '';
  try {
    const userRes = await fetchFn('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${payload.access_token}` },
    });
    if (userRes.ok) {
      const info = (await userRes.json()) as { email?: string };
      email = String(info.email ?? '').trim();
    }
  } catch {
    // Non-fatal: email display is informational
  }

  return {
    refreshToken: payload.refresh_token,
    accessToken: payload.access_token,
    email,
  };
}

export async function refreshGoogleAccessToken(
  params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  },
  fetchFn: typeof fetch = defaultFetch,
): Promise<string> {
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !payload.access_token) {
    throw new Error(
      payload.error_description || payload.error || `Google Drive token refresh failed (HTTP ${res.status}).`,
    );
  }
  return payload.access_token;
}

export class GDriveClient {
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly accessToken: string,
    fetchFn: typeof fetch = defaultFetch,
  ) {
    this.fetchFn = (input, init) => fetchFn(input, init);
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    const fn = this.fetchFn;
    return fn(url, { ...init, headers });
  }

  async verifyFolderExists(folderId: string): Promise<boolean> {
    const res = await this.request(
      `${DRIVE_API}/files/${encodeURIComponent(folderId)}?fields=id,trashed,mimeType&supportsAllDrives=true`,
    );
    if (!res.ok) return false;
    const item = (await res.json().catch(() => null)) as { id?: string; trashed?: boolean; mimeType?: string } | null;
    return Boolean(item?.id && !item.trashed && item.mimeType === 'application/vnd.google-apps.folder');
  }

  async findOrCreateFolder(name: string, parentId?: string | null): Promise<string> {
    const parent = parentId && parentId.trim() ? parentId.trim() : 'root';
    const q = [
      `name = '${escapeDriveQueryValue(name)}'`,
      "mimeType = 'application/vnd.google-apps.folder'",
      `'${escapeDriveQueryValue(parent)}' in parents`,
      'trashed = false',
    ].join(' and ');

    const searchRes = await this.request(
      `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    );
    if (!searchRes.ok) {
      const txt = (await searchRes.text().catch(() => '')).slice(0, 240);
      throw new Error(`Google Drive folder lookup failed for "${name}" (HTTP ${searchRes.status}): ${txt}`);
    }
    const found = (await searchRes.json()) as { files?: Array<{ id: string }> };
    if (found.files && found.files.length > 0) {
      return found.files[0].id;
    }

    const createBody: Record<string, unknown> = {
      name,
      mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentId && parentId.trim()) {
      createBody.parents = [parentId.trim()];
    }

    const createRes = await this.request(`${DRIVE_API}/files?fields=id&supportsAllDrives=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody),
    });
    if (!createRes.ok) {
      const txt = (await createRes.text().catch(() => '')).slice(0, 240);
      throw new Error(`Google Drive folder creation failed for "${name}" (HTTP ${createRes.status}): ${txt}`);
    }
    const created = (await createRes.json()) as { id: string };
    return created.id;
  }

  async uploadFile(params: {
    name: string;
    parentId: string;
    mimeType: string;
    bytes: Uint8Array;
    existingFileId?: string | null;
  }): Promise<{ id: string; replaced: boolean }> {
    if (params.existingFileId) {
      const { body, boundary } = buildMultipartRelatedBody({ name: params.name }, params.bytes, params.mimeType);
      const patchRes = await this.request(
        `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(params.existingFileId)}?uploadType=multipart&supportsAllDrives=true&fields=id`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body,
        },
      );
      if (patchRes.ok) {
        const updated = (await patchRes.json()) as { id: string };
        return { id: updated.id, replaced: true };
      }
      if (patchRes.status !== 404) {
        const txt = (await patchRes.text().catch(() => '')).slice(0, 240);
        throw new Error(`Google Drive file update failed for "${params.name}" (HTTP ${patchRes.status}): ${txt}`);
      }
    }

    // Check if a file with the same name already exists in parentId so re-runs don't create duplicates
    const q = [
      `name = '${escapeDriveQueryValue(params.name)}'`,
      `'${escapeDriveQueryValue(params.parentId)}' in parents`,
      'trashed = false',
    ].join(' and ');
    const listRes = await this.request(
      `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=2&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    );
    if (listRes.ok) {
      const existing = (await listRes.json()) as { files?: Array<{ id: string }> };
      if (existing.files && existing.files.length > 0) {
        const { body, boundary } = buildMultipartRelatedBody({ name: params.name }, params.bytes, params.mimeType);
        const patchRes = await this.request(
          `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existing.files[0].id)}?uploadType=multipart&supportsAllDrives=true&fields=id`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
            body,
          },
        );
        if (patchRes.ok) {
          const updated = (await patchRes.json()) as { id: string };
          return { id: updated.id, replaced: true };
        }
      }
    }

    const { body, boundary } = buildMultipartRelatedBody(
      { name: params.name, parents: [params.parentId] },
      params.bytes,
      params.mimeType,
    );
    const createRes = await this.request(
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&supportsAllDrives=true&fields=id`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      },
    );
    if (!createRes.ok) {
      const txt = (await createRes.text().catch(() => '')).slice(0, 240);
      throw new Error(`Google Drive file upload failed for "${params.name}" (HTTP ${createRes.status}): ${txt}`);
    }
    const created = (await createRes.json()) as { id: string };
    return { id: created.id, replaced: false };
  }

  async listChildren(parentId: string): Promise<GDriveFileItem[]> {
    const items: GDriveFileItem[] = [];
    let pageToken = '';
    do {
      const q = `'${escapeDriveQueryValue(parentId)}' in parents and trashed = false`;
      const qs = new URLSearchParams({
        q,
        fields: 'nextPageToken,files(id,name,mimeType)',
        pageSize: '200',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (pageToken) qs.set('pageToken', pageToken);
      const res = await this.request(`${DRIVE_API}/files?${qs.toString()}`);
      if (!res.ok) {
        const txt = (await res.text().catch(() => '')).slice(0, 240);
        throw new Error(`Google Drive listChildren failed (HTTP ${res.status}): ${txt}`);
      }
      const data = (await res.json()) as { nextPageToken?: string; files?: GDriveFileItem[] };
      if (data.files) items.push(...data.files);
      pageToken = data.nextPageToken ?? '';
    } while (pageToken);
    return items;
  }

  async trashFile(fileId: string): Promise<void> {
    const res = await this.request(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
    if (!res.ok && res.status !== 404) {
      const txt = (await res.text().catch(() => '')).slice(0, 240);
      throw new Error(`Google Drive trash failed (HTTP ${res.status}): ${txt}`);
    }
  }
}
