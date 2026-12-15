import { existsSync } from 'node:fs';
import { z } from 'zod';

if (process.env.NODE_ENV !== 'test' && existsSync('.env')) process.loadEnvFile('.env');

const bool = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

const csv = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );

const int = (def: number, min = 0) => z.coerce.number().int().min(min).default(def);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: int(3000, 1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: int(0),

  DATABASE_URL: z.string().startsWith('mysql://', 'DATABASE_URL must be a mysql:// connection string'),

  CORS_ORIGINS: csv,
  JSON_BODY_LIMIT: z.string().default('100kb'),
  API_RATE_LIMIT_WINDOW_MS: int(60_000, 1000),
  API_RATE_LIMIT_MAX: int(300, 1),

  NEPSE_BASE_URL: z.url().default('https://nepalstock.com.np'),
  PROVIDER_TIMEOUT_MS: int(15_000, 1000),
  PROVIDER_MAX_RETRIES: int(3),
  PROVIDER_RETRY_BASE_MS: int(1000, 1),
  PROVIDER_MAX_RETRY_DELAY_MS: int(30_000, 1),
  PROVIDER_MIN_INTERVAL_MS: int(300),
  PROVIDER_SESSION_TTL_MS: int(60_000, 1000),

  SYNC_CONCURRENCY: int(3, 1).pipe(z.number().max(10)),
  SYNC_BATCH_SIZE: int(50, 1).pipe(z.number().max(500)),
  SYNC_SYMBOLS: csv.transform((list) => list.map((s) => s.toUpperCase())),
  SYNC_MAX_CONSECUTIVE_FAILURES: int(10, 1),
  SYNC_INTERVAL_MINUTES: int(0),
  SYNC_CRON: z
    .string()
    .default('')
    .transform((v) => v.split(';').map((s) => s.trim()).filter(Boolean)),
  SYNC_CRON_TZ: z.string().default('Asia/Kathmandu'),
  SYNC_ON_STARTUP: bool,
  INGESTION_LOCK_TTL_SECONDS: int(120, 30),

  QUOTE_MAX_AGE_SECONDS: int(300, 1),
  QUOTE_ON_DEMAND_REFRESH: bool,
  HISTORY_ON_DEMAND: z.enum(['true', 'false', '1', '0']).default('true').transform((v) => v === 'true' || v === '1'),
  SIGNAL_MIN_TURNOVER: int(5_000_000, 0),
  SIGNAL_MIN_ACTIVE_SESSIONS: int(15, 0),
  MAINTENANCE_ON_STARTUP: z.enum(['true', 'false', '1', '0']).default('true').transform((v) => v === 'true' || v === '1'),
  MAINTENANCE_CRON: z.string().trim().default('45 15 * * *'),

  LIVE_FEED_ENABLED: z.enum(['true', 'false', '1', '0']).default('true').transform((v) => v === 'true' || v === '1'),
  LIVE_POLL_OPEN_SECONDS: int(10, 5),
  LIVE_POLL_CLOSED_SECONDS: int(300, 30),
  LIVE_MAX_SYMBOLS: int(100, 1),
  LIVE_MAX_SYMBOLS_PER_CLIENT: int(20, 1),

  SESSION_TTL_DAYS: int(30, 1),
  ADMIN_SESSION_MINUTES: int(60, 5),
  PLATFORM_ADMIN_EMAILS: csv.transform((list) => list.map((s) => s.toLowerCase())),
  AUTH_RATE_LIMIT_MAX: int(20, 1),
  UPLOAD_DIR: z.string().default('uploads'),
  UPLOAD_MAX_MB: int(5, 1).pipe(z.number().max(50)),

  SEED_ADMIN_EMAIL: z
    .string()
    .trim()
    .toLowerCase()
    .default('')
    .refine((v) => v === '' || z.email().safeParse(v).success, 'must be a valid email'),
  SEED_ADMIN_PASSWORD: z
    .string()
    .default('')
    .refine((v) => v === '' || v.length >= 8, 'must be at least 8 characters'),
  SEED_ADMIN_NAME: z.string().trim().min(1).default('Admin'),

  SMTP_HOST: z.string().trim().default(''),
  SMTP_PORT: int(587, 1),
  SMTP_SECURE: bool,
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  MAIL_FROM: z.string().default('NEPSE Portfolio <no-reply@localhost>'),
  MAIL_OUTBOX_DIR: z.string().default('mail-outbox'),
  MEMBER_APP_URL: z.url().default('http://localhost:5173').transform((v) => v.replace(/\/+$/, '')),
  ADMIN_APP_URL: z.url().default('http://localhost:5174').transform((v) => v.replace(/\/+$/, '')),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return result.data;
}

export const env = loadEnv();
