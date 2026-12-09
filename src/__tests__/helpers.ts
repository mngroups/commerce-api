import { createDevIssuer, type DevIssuer } from "@mono/server-kit/dev";
import { type Env, loadEnv } from "../env.js";

export const CLIENT_ID = "commerce";
export const SHOP_A = "00000000-0000-4000-8000-00000000000a";
export const SHOP_B = "00000000-0000-4000-8000-00000000000b";
export const CLIENT_SECRET = "dev-secret";
export const REDIRECT = "http://localhost:3000/auth/callback";

export async function startTestIssuer(): Promise<DevIssuer> {
  const issuer = await createDevIssuer({
    users: [
      {
        username: "admin",
        password: "admin123",
        sub: "user-1",
        permissions: { [CLIENT_ID]: ["shop:all"] },
        org: { id: SHOP_A, name: "Toko Contoh" },
      },
    ],
    clients: [{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUris: [REDIRECT] }],
  });
  await issuer.listen();
  return issuer;
}

export function testEnv(issuer: string, overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: "postgres://monexa:monexa@127.0.0.1:1/monexa",
    AUTH_MODE: "credentials",
    AUTH_ISSUER: issuer,
    AUTH_CLIENT_ID: CLIENT_ID,
    AUTH_CLIENT_SECRET: CLIENT_SECRET,
    S3_BUCKET: "monexa-test",
    S3_REGION: "us-east-1",
    S3_ACCESS_KEY_ID: "test",
    S3_SECRET_ACCESS_KEY: "test-secret",
    CRON_SECRET: "test-cron-secret-0001",
    ...overrides,
  });
}

/** A staff token for `SHOP_A` by default; `orgId: null` omits the org claim. */
export function tokenFor(
  issuer: DevIssuer,
  permissions: string[],
  opts: { orgId?: string | null; sub?: string } = {}
): Promise<string> {
  const orgId = opts.orgId === undefined ? SHOP_A : opts.orgId;
  return issuer.signTestToken({
    sub: opts.sub ?? "user-1",
    aud: CLIENT_ID,
    permissions,
    ...(orgId === null ? {} : { org_id: orgId }),
  });
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** A database stand-in whose health query succeeds. */
export const okDb = { execute: async () => ({ rows: [] }) };
