import "dotenv/config";
import { z } from "zod";

/** A key left blank in `.env` counts as not set, not as an empty value. */
const unset = <T extends z.ZodType>(inner: T) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    inner.optional(),
  );

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DEV_EMAIL: z.email(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().default("info"),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  PIN_HMAC_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL: z.string().default("15m"),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /** How long a super admin's "view as" session lasts before it must be started again. */
  IMPERSONATION_TTL_HOURS: z.coerce.number().positive().default(4),
  /**
   * Signing in with a password is confirmed by a code emailed to the account's
   * own address. How long that code lives, and how many wrong ones end the
   * attempt — five tries at six digits is one chance in two hundred thousand.
   */
  LOGIN_OTP_TTL_MINUTES: z.coerce.number().int().positive().max(60).default(10),
  LOGIN_OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().max(20).default(5),
  /**
   * Whether a password login has to be confirmed with the emailed code.
   *
   * `true` asks for it; `false` issues the session on the password alone, as
   * the API did before this step existed. On by default and meant to stay on —
   * `false` is for when mail cannot be sent at all and people would otherwise
   * be locked out.
   */
  // Not `z.coerce.boolean()`: that reads any non-empty string as true, so
  // `ALLOW_LOGIN_OTP=false` would have turned it on.
  ALLOW_LOGIN_OTP: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  /** POS devices: the longest a provisioning key may live, and how long a device's refresh token lasts. */
  MOBILE_PROVISIONING_KEY_MAX_MINUTES: z.coerce.number().int().positive().max(1440).default(30),
  MOBILE_DEVICE_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(90),
  /** A POS sale still initiated after this many minutes is cancelled, and its card freed. */
  MOBILE_SALE_TIMEOUT_MINUTES: z.coerce.number().int().positive().max(1440).default(10),
  /**
   * How long after a shift's hours an attendant may still record its meter
   * readings from the POS. A reading is taken while closing up, which is
   * usually a few minutes after the shift itself has ended.
   *
   * It loosens **nothing** else: confirming a sale stays strictly inside the
   * shift's own hours.
   */
  MOBILE_PUMP_INDEX_GRACE_MINUTES: z.coerce.number().int().min(0).max(720).default(120),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  /** Public base address of the server, put in front of `/uploads/…` paths sent to the POS. */
  STATIC_URL: z.url().optional().transform((value) => value?.replace(/\/+$/, "")),
  /**
   * The picture store (upload.ikwim.com): every uploaded picture is sent to
   * `<IMAGE_UPLOAD_URL>/upload` and kept as `<IMAGE_UPLOAD_URL>/images/<name>`.
   * Documents (PDF) stay in ./uploads. Empty = pictures stay in ./uploads too.
   */
  IMAGE_UPLOAD_URL: unset(z.url()).transform((value) => value?.replace(/\/+$/, "")),
  /** Key for the picture store, when it asks for one (its config.php `upload_key`). */
  IMAGE_UPLOAD_KEY: unset(z.string()),

  /**
   * Database backups. Without BACKUP_ENCRYPTION_KEY (32 random bytes, base64:
   * `openssl rand -base64 32`) backups are switched off. Keep a copy of the key
   * off the server: without it no backup can be read.
   */
  BACKUP_ENCRYPTION_KEY: z.string().trim().optional()
    .refine((value) => !value || Buffer.from(value, "base64").length === 32,
      "BACKUP_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)"),
  /** Names the key in each backup's header, so a changed key can still be told apart. */
  BACKUP_KEY_ID: z.string().trim().regex(/^[A-Za-z0-9._-]{1,32}$/).default("k1"),
  /** Where backup files go. Never inside `uploads/`, which is served publicly. */
  BACKUP_DIR: z.string().trim().default("backups"),
  BACKUP_RETENTION_DAYS: z.coerce.number().int().positive().max(365).default(14),
  /** Rwanda time ("HH:mm") of the nightly backup; empty switches it off. */
  BACKUP_DAILY_AT: z.string().trim().regex(/^$|^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:mm").default("02:00"),
  MYSQLDUMP_PATH: z.string().trim().default("mysqldump"),
  /** The largest backup that may be uploaded to be decrypted on the web. */
  BACKUP_DECRYPT_MAX_MB: z.coerce.number().int().positive().max(4096).default(512),

  /**
   * Mail goes out through the Resend HTTP API (see `config/mail_config.ts`).
   * `log` writes the message to the log instead of sending it, for local work.
   */
  MAIL_TRANSPORT: z.enum(["log", "resend"]).default("resend"),
  RESEND_API_KEY: unset(z.string()),
  /** Verified sender address and display name; FROM_EMAIL / COMPANY_NAME when left out. */
  RESEND_FROM: unset(z.email()),
  RESEND_FROM_NAME: unset(z.string()),
  /** Left out, no reply-to header is sent. */
  MAIL_REPLY_TO: unset(z.email()),
  COMPANY_NAME: z.string().min(1).trim(),
  COMPANY_ADDRESS: z.string().default('123 Business St, City, State 12345'),
  APP_URL: z.url(),
  FRONTEND_URL: z.url(),
  PRIVACY_POLICY_URL: z.url(),
  TERMS_URL: z.url(),
  SUPPORT_URL: z.url(),
  FROM_EMAIL: z.email(),
  TWITTER_URL: z.url(),
  FACEBOOK_URL: z.url(),
  LINKEDIN_URL: z.url(),
});

export type AppConfig = z.infer<typeof schema>;
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  return schema.parse(source);
}
