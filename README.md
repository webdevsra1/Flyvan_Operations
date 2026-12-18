# Flyvan Operations Platform

Internal operations, driver onboarding, fleet maintenance, dispatch, and Intelcom invoice reconciliation portal for **Flyvan Express** (Ottawa & Pembroke), built on **Cloudflare Workers**, **Hono**, **D1**, **R2**, **Durable Objects**, **Workers AI**, and **Tailwind CSS v4**.

## Architecture

* **Runtime:** Cloudflare Workers (`src/index.ts`) with Hono server-rendered JSX (`src/views/`, `src/routes/`)
* **Database:** Cloudflare D1 (`DB` → `flyvan-operations-db`, schema in `migrations/0001_initial.sql`)
* **Encrypted File Storage:** Cloudflare R2 (`FILES` → `flyvan-operations-files`) with AES-256-GCM encryption via `DATA_KEY`
* **Rate Limiting:** Durable Object (`RATE_LIMITER` → `RateLimiter`)
* **OCR:** Workers AI (`AI`) for route sheet screenshot imports on `/dispatch`
* **Static Assets:** `public/` (`ASSETS`) — logo, favicons, compiled CSS, `theme.js`, `app.js`

## Local Development

```powershell
npm install
copy .dev.vars.example .dev.vars
# Generate a 64-character hex DATA_KEY:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm run db:migrate:local
npm run dev
```

## Scripts

* `npm run build` — compiles Tailwind CSS (`public/styles.css`) and runs `tsc --noEmit`
* `npm run test` — runs Vitest Worker & unit tests (`test/`)
* `npm run typegen` — regenerates `worker-configuration.d.ts` via `wrangler types`
* `npm run db:migrate:local` / `npm run db:migrate:remote` — applies D1 migrations
* `npm run deploy` — builds and deploys with `wrangler deploy`

## Production Secrets

Configure these in **Cloudflare Dashboard → `flyvan-operations` → Settings → Runtime variables and secrets** (or via `npx wrangler secret put <NAME>`). Never commit secret values to Git.

* `DATA_KEY` *(Secret, required)* — 64-character hexadecimal string used to encrypt SINs, licence/registration photos, contracts, and invoice PDF snapshots. **Keep a secure backup** — losing `DATA_KEY` makes encrypted data unreadable.
* `BOOTSTRAP_SECRET` *(Secret, required for first-time `/setup`)* — passphrase (minimum 12 characters) used once to create the initial admin account.
* `BILL_TO_ADDRESS` *(Variable, optional)* — one-line billing address printed on generated driver invoices (synced in `wrangler.jsonc`).

## Security & Operations Notes

* Preview URLs are disabled (`"preview_urls": false` in `wrangler.jsonc`).
* When updating secrets in the Cloudflare Dashboard, ensure no newer GitHub build is running simultaneously (saving a secret creates a new version from the version loaded in the Dashboard).
* Schedule regular D1 backups and perform a restore drill into an isolated database alongside `DATA_KEY` before onboarding real driver records.
* Protect admin access with strong unique credentials and consider placing Cloudflare Access / MFA in front of production admin routes.
