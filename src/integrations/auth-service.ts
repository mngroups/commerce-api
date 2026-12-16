import type { Env } from "../env.js";

/**
 * Client for monexa-auth's service API: what this app asks about, or changes for, the people of
 * a shop (shop id = organization id). Machine-to-machine: every call takes a fresh token that
 * carries only the scope it needs (no module-level cache; the same code runs serverless).
 */
export type StaffLimit = { max_members: number | null; upgrade_hint: string | null };

export type AuthService = {
  setMemberLimit(orgId: string, limit: StaffLimit): Promise<{ used: number }>;
  getMemberLimit(orgId: string): Promise<{ max_members: number | null; used: number }>;
};

export type AuthServiceOptions = {
  /** OIDC issuer; the token endpoint is `<issuer>/token`. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Origin of the service API; the issuer's origin when unset. */
  adminBaseUrl?: string;
  /** For the token and the call together. */
  timeoutMs?: number;
  fetch?: typeof fetch;
};

const TIMEOUT_MS = 5000;
/** A page waits for this one, and shows itself without the number when it takes longer. */
const USAGE_TIMEOUT_MS = 3000;

const SCOPES = { limit: "members:limit" } as const;

export class AuthServiceError extends Error {
  /** Set only when the service API itself answered the call. */
  readonly status?: number;

  constructor(message: string, opts: { status?: number } = {}) {
    super(message);
    this.name = "AuthServiceError";
    this.status = opts.status;
  }
}

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json =>
  value !== null && typeof value === "object" ? (value as Json) : {};

const trimSlash = (url: string) => url.replace(/\/+$/, "");

export function createAuthService(opts: AuthServiceOptions): AuthService {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const tokenUrl = `${trimSlash(opts.issuer)}/token`;
  const base = trimSlash(opts.adminBaseUrl ?? new URL(opts.issuer).origin);
  const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64");
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;

  async function send(url: string, init: RequestInit): Promise<{ res: Response; body: Json }> {
    try {
      const res = await doFetch(url, init);
      return { res, body: asObject(await res.json().catch(() => null)) };
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      throw new AuthServiceError(timedOut ? "auth service timed out" : "auth service unreachable");
    }
  }

  async function token(scope: string, signal: AbortSignal): Promise<string> {
    const { res, body } = await send(tokenUrl, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope }),
      signal,
    });
    if (!res.ok || typeof body.access_token !== "string") {
      throw new AuthServiceError(`auth service refused a token for ${scope}: ${res.status}`);
    }
    return body.access_token;
  }

  async function call(
    c: { scope: string; method: string; orgId: string; path: string; body?: object },
    timeout = timeoutMs
  ): Promise<Json> {
    const signal = AbortSignal.timeout(timeout);
    const bearer = await token(c.scope, signal);
    const url = `${base}/api/service/orgs/${encodeURIComponent(c.orgId)}${c.path}`;
    const { res, body } = await send(url, {
      method: c.method,
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: "application/json",
        ...(c.body && { "content-type": "application/json" }),
      },
      ...(c.body && { body: JSON.stringify(c.body) }),
      signal,
    });
    if (!res.ok) {
      throw new AuthServiceError(`auth service answered ${res.status}`, { status: res.status });
    }
    return asObject(body.data);
  }

  const limitView = (data: Json) => {
    if (typeof data.used !== "number") throw new AuthServiceError("auth service: unknown answer");
    return {
      max_members: typeof data.max_members === "number" ? data.max_members : null,
      used: data.used,
    };
  };
  const limitPath = { scope: SCOPES.limit, path: "/member-limit" };

  return {
    async setMemberLimit(orgId, limit) {
      const data = await call({ ...limitPath, method: "PUT", orgId, body: limit });
      return { used: limitView(data).used };
    },
    async getMemberLimit(orgId) {
      const timeout = Math.min(timeoutMs, USAGE_TIMEOUT_MS);
      return limitView(await call({ ...limitPath, method: "GET", orgId }, timeout));
    },
  };
}

type AuthEnv = Pick<
  Env,
  "AUTH_ISSUER" | "AUTH_CLIENT_ID" | "AUTH_CLIENT_SECRET" | "AUTH_ADMIN_BASE_URL"
>;

export const authServiceFromEnv = (env: AuthEnv, doFetch?: typeof fetch): AuthService =>
  createAuthService({
    issuer: env.AUTH_ISSUER,
    clientId: env.AUTH_CLIENT_ID,
    clientSecret: env.AUTH_CLIENT_SECRET,
    adminBaseUrl: env.AUTH_ADMIN_BASE_URL,
    fetch: doFetch,
  });

/** Staff limits are a plan matter: a single-shop deployment has none. */
export const syncsStaffLimits = (env: Pick<Env, "AUTH_STAFF_LIMITS" | "SINGLE_SHOP_ID">) =>
  env.AUTH_STAFF_LIMITS === "on" && !env.SINGLE_SHOP_ID;
