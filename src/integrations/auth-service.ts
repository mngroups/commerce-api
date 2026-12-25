import { z } from "zod";
import type { Env } from "../env.js";

/**
 * Client for monexa-auth's service API: what this app asks about, or changes for, the people of
 * an organization (which owns one or more shops). Machine-to-machine: every call takes a fresh token that
 * carries only the scope it needs (no module-level cache; the same code runs serverless).
 */
export type StaffLimit = { max_members: number | null; upgrade_hint: string | null };

/** A person who uses this app in the shop, or is suspended from it. */
export const appMemberSchema = z.object({
  user_id: z.string(),
  name: z.string(),
  email: z.string(),
  roles: z.array(z.object({ id: z.string(), name: z.string() })),
  active: z.boolean(),
  can_reset_password: z.boolean(),
});
export type AppMember = z.infer<typeof appMemberSchema>;

export const appRoleSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** The permission strings the role grants in this app. */
  permissions: z.array(z.string()),
});
export type AppRole = z.infer<typeof appRoleSchema>;

const addedSchema = z.object({
  member: appMemberSchema,
  created: z.boolean(),
  /** Only for an account made just now. Show it once, never store or log it. */
  temporary_password: z.string().optional(),
});
export type AddedMember = z.infer<typeof addedSchema>;

const passwordSchema = z.object({ temporary_password: z.string() });
/** An organization of monexa-auth: it owns one or more shops. */
export const authOrgSchema = z.object({ id: z.string(), name: z.string(), slug: z.string() });
export type AuthOrg = z.infer<typeof authOrgSchema>;

const limitSchema = z.object({ max_members: z.number().nullable(), used: z.number() });

/** `actorId`: the signed-in person the change is made for; monexa-auth checks and logs them. */
export type AuthService = {
  /** Every organization, for an operator choosing who owns a new shop. */
  listOrgs(): Promise<AuthOrg[]>;
  setMemberLimit(orgId: string, limit: StaffLimit): Promise<{ used: number }>;
  getMemberLimit(orgId: string): Promise<{ max_members: number | null; used: number }>;
  listMembers(orgId: string): Promise<AppMember[]>;
  listRoles(orgId: string): Promise<AppRole[]>;
  addMember(
    orgId: string,
    actorId: string,
    input: { email: string; name: string; role_ids: string[] }
  ): Promise<AddedMember>;
  setMemberRoles(
    orgId: string,
    actorId: string,
    userId: string,
    roleIds: string[]
  ): Promise<AppMember>;
  setMemberActive(
    orgId: string,
    actorId: string,
    userId: string,
    active: boolean
  ): Promise<AppMember>;
  removeMember(orgId: string, actorId: string, userId: string): Promise<void>;
  resetMemberPassword(
    orgId: string,
    actorId: string,
    userId: string
  ): Promise<{ temporary_password: string }>;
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

const SCOPES = {
  limit: "members:limit",
  manage: "members:manage",
  orgs: "orgs:read",
} as const;

export class AuthServiceError extends Error {
  /** Set only when the service API itself answered the call. */
  readonly status?: number;
  /** Auth's `data.reason`, e.g. `member_limit`. */
  readonly reason?: string;
  /** Auth's own message, written for people. */
  readonly publicMessage?: string;

  constructor(
    message: string,
    opts: { status?: number; reason?: string; publicMessage?: string } = {}
  ) {
    super(message);
    this.name = "AuthServiceError";
    this.status = opts.status;
    this.reason = opts.reason;
    this.publicMessage = opts.publicMessage;
  }
}

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json =>
  value !== null && typeof value === "object" ? (value as Json) : {};

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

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

  async function call<T>(
    c: {
      scope: string;
      method: string;
      /** Unset: a call about no organization in particular, e.g. listing them. */
      orgId?: string;
      path: string;
      body?: object;
      answer: z.ZodType<T>;
    },
    timeout = timeoutMs
  ): Promise<T> {
    const signal = AbortSignal.timeout(timeout);
    const bearer = await token(c.scope, signal);
    const scoped = c.orgId === undefined ? "" : `/orgs/${encodeURIComponent(c.orgId)}`;
    const url = `${base}/api/service${scoped}${c.path}`;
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
      throw new AuthServiceError(`auth service answered ${res.status}`, {
        status: res.status,
        reason: text(asObject(body.data).reason),
        publicMessage: text(body.message),
      });
    }
    const answer = c.answer.safeParse(body.data);
    // Names the path only: the answer itself may hold a password.
    if (!answer.success) throw new AuthServiceError(`auth service: unknown answer to ${c.path}`);
    return answer.data;
  }

  const limitCall = { scope: SCOPES.limit, path: "/member-limit", answer: limitSchema };

  /** A change to one person, on behalf of `actorId`. */
  const change = <T>(
    orgId: string,
    actorId: string,
    c: { method: "POST" | "PUT"; path: string; body?: object; answer: z.ZodType<T> }
  ) => call({ ...c, scope: SCOPES.manage, orgId, body: { ...c.body, actor_user_id: actorId } });
  const person = (userId: string) => `/members/${encodeURIComponent(userId)}`;

  return {
    async listOrgs() {
      const answer = z.object({ items: z.array(authOrgSchema) });
      const request = { scope: SCOPES.orgs, method: "GET", path: "/orgs", answer };
      return (await call(request)).items;
    },
    async setMemberLimit(orgId, limit) {
      const { used } = await call({ ...limitCall, method: "PUT", orgId, body: limit });
      return { used };
    },
    getMemberLimit(orgId) {
      const timeout = Math.min(timeoutMs, USAGE_TIMEOUT_MS);
      return call({ ...limitCall, method: "GET", orgId }, timeout);
    },

    async listMembers(orgId) {
      const answer = z.object({ items: z.array(appMemberSchema) });
      const request = { scope: SCOPES.manage, method: "GET", path: "/members", answer };
      return (await call({ ...request, orgId })).items;
    },
    async listRoles(orgId) {
      const answer = z.object({ items: z.array(appRoleSchema) });
      const request = { scope: SCOPES.manage, method: "GET", path: "/roles", answer };
      return (await call({ ...request, orgId })).items;
    },
    addMember(orgId, actorId, input) {
      const request = { method: "POST", path: "/members", answer: addedSchema } as const;
      return change(orgId, actorId, { ...request, body: input });
    },
    setMemberRoles(orgId, actorId, userId, roleIds) {
      return change(orgId, actorId, {
        method: "PUT",
        path: `${person(userId)}/roles`,
        body: { role_ids: roleIds },
        answer: appMemberSchema,
      });
    },
    setMemberActive(orgId, actorId, userId, active) {
      return change(orgId, actorId, {
        method: "POST",
        path: `${person(userId)}/${active ? "activate" : "deactivate"}`,
        answer: appMemberSchema,
      });
    },
    async removeMember(orgId, actorId, userId) {
      const path = `${person(userId)}/remove`;
      await change(orgId, actorId, { method: "POST", path, answer: z.unknown() });
    },
    resetMemberPassword(orgId, actorId, userId) {
      const path = `${person(userId)}/reset-password`;
      return change(orgId, actorId, { method: "POST", path, answer: passwordSchema });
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
