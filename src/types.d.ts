import type { RateLimiter } from './durable/rate-limiter';

declare global {
  interface Env {
    DATA_KEY: string;
    BOOTSTRAP_SECRET?: string;
    BILL_TO_ADDRESS?: string;
    RESEND_API_KEY?: string;
    EMAIL_FROM?: string;
    RATE_LIMITER: DurableObjectNamespace<RateLimiter>;
  }
}

declare module '*.sql' {
  const sql: string;
  export default sql;
}

export {};
