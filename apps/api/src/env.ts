export interface Env {
  port: number;
  corsOrigin: string;
  databaseUrl?: string;
  /** Logto auth endpoint (issuer base), e.g. https://auth.robyrew.com */
  logtoEndpoint: string;
  /** Logto Application (Traditional Web) id — the confidential client for this app. */
  logtoAppId: string;
  /** Logto Application secret. Server-side only; never sent to the browser. */
  logtoAppSecret: string;
  /** Signing key of ChatForge's Logto webhook (POST /api/hooks/logto). Empty = the route answers 503. */
  logtoWebhookSigningKey: string;
  /** Public origin used to build OIDC redirect URIs (behind Traefik, TLS is terminated upstream). */
  appBaseUrl: string;
  /** First-run owner: the user who first signs in with this email is granted the 'owner' role (once). */
  adminEmail?: string;
  /** S3-compatible object storage for blobs (self-hosted Garage). */
  s3: S3Env;
  /** Per-user storage quota in bytes (attachments + avatars). */
  blobQuotaBytes: number;
  /** Calls: STUN server URLs (none by default). */
  stunUrls: string[];
  /** Calls: TURN server URLs, e.g. a self-hosted coturn (none by default). */
  turnUrls: string[];
  /** Calls: coturn's `static-auth-secret`, to mint time-limited TURN credentials. */
  turnSecret: string;
  /** Calls: Cloudflare Realtime TURN under a monthly cap (calls/relay.ts). All four set, or null. */
  cloudflareRelay: CloudflareRelayEnv | null;
  /** Web Push (VAPID). All three set, or push is off. */
  vapid: { publicKey: string; privateKey: string; subject: string } | null;
}

export interface CloudflareRelayEnv {
  accountId: string;
  /** The TURN key's id and secret: mints and revokes relay credentials. */
  keyId: string;
  keySecret: string;
  /** API token with only "Account Analytics: Read": reads how much the relay has carried. */
  analyticsToken: string;
}

export interface S3Env {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** True only when credentials are present — otherwise the blob routes answer 503. */
  configured: boolean;
}

export function loadEnv(): Env {
  const port = Number(process.env.PORT ?? 8787);
  const corsOrigin = process.env.CORS_ORIGIN ?? 'http://localhost:4321';
  // Explicit bucket-scoped credentials only; never fall back to object-store administrator keys.
  const accessKey = process.env.S3_ACCESS_KEY || '';
  const secretKey = process.env.S3_SECRET_KEY || '';
  const env: Env = {
    port,
    corsOrigin,
    logtoEndpoint: (process.env.LOGTO_ENDPOINT ?? 'https://auth.robyrew.com').replace(/\/+$/, ''),
    logtoAppId: process.env.LOGTO_APP_ID ?? '',
    logtoAppSecret: process.env.LOGTO_APP_SECRET ?? '',
    logtoWebhookSigningKey: process.env.LOGTO_WEBHOOK_SIGNING_KEY ?? '',
    appBaseUrl: (process.env.APP_BASE_URL ?? corsOrigin).replace(/\/+$/, ''),
    s3: {
      endpoint: (process.env.S3_ENDPOINT ?? 'http://garage:3900').replace(/\/+$/, ''),
      region: process.env.S3_REGION ?? 'us-east-1',
      bucket: process.env.S3_BUCKET ?? 'chatforge',
      accessKey,
      secretKey,
      configured: !!(accessKey && secretKey),
    },
    blobQuotaBytes: positiveInt(process.env.BLOB_QUOTA_BYTES, 512 * 1024 * 1024),
    stunUrls: urlList(process.env.STUN_URLS, /^stuns?:/),
    turnUrls: urlList(process.env.TURN_URLS, /^turns?:/),
    turnSecret: process.env.TURN_SECRET ?? '',
    cloudflareRelay: cloudflareRelay(),
    vapid:
      process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && /^(mailto:|https:\/\/)/.test(process.env.VAPID_SUBJECT ?? '')
        ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT! }
        : null,
  };
  if (process.env.DATABASE_URL) env.databaseUrl = process.env.DATABASE_URL;
  if (process.env.ADMIN_EMAIL) env.adminEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
  return env;
}

/** All four settings, or null: a relay whose usage cannot be read would have no cap, so a partial set is no relay. */
function cloudflareRelay(): CloudflareRelayEnv | null {
  const { CF_ACCOUNT_ID: accountId, CF_TURN_KEY_ID: keyId, CF_TURN_KEY_SECRET: keySecret, CF_ANALYTICS_TOKEN: analyticsToken } = process.env;
  return accountId && keyId && keySecret && analyticsToken ? { accountId, keyId, keySecret, analyticsToken } : null;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

/** A comma-separated list of ICE URLs, keeping only those with the expected scheme. */
function urlList(raw: string | undefined, scheme: RegExp): string[] {
  return (raw ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter((u) => scheme.test(u));
}
