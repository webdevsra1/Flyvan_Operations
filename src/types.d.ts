import type { RateLimiter } from './durable/rate-limiter';

declare global {
  interface Env {
    DATA_KEY: string;
    BOOTSTRAP_SECRET?: string;
    BILL_TO_ADDRESS?: string;
    RESEND_API_KEY?: string;
    EMAIL_FROM?: string;
    GDRIVE_CLIENT_ID?: string;
    GDRIVE_CLIENT_SECRET?: string;
    GDRIVE_REFRESH_TOKEN?: string;
    GDRIVE_ROOT_FOLDER_ID?: string;
    BACKUP_ALERT_EMAIL?: string;
    RATE_LIMITER: DurableObjectNamespace<RateLimiter>;
  }
}

declare module '*.sql' {
  const sql: string;
  export default sql;
}

export {};
