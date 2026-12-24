/**
 * Meta Marketing API client (omza ads report stage 2): OAuth connect, ad accounts and daily
 * ad-level spend. Read-only (`ads_read`). Every call with a token also sends `appsecret_proof`.
 * The token and app secret never reach a thrown message.
 * https://developers.facebook.com/docs/marketing-api/insights
 */
import { createHmac } from "node:crypto";

export const META_GRAPH_VERSION = "v26.0";

/** Token expired, revoked or invalid: the seller must connect again. */
export class MetaTokenError extends Error {}
/** Any other failure (network, 5xx, bad request, runaway paging). */
export class MetaApiError extends Error {}

export type MetaAdAccount = {
  id: string;
  name: string;
  currency: string;
  timezone_name: string;
  account_status: number;
};

export type MetaSpendRow = {
  date: string;
  ad_id: string;
  ad_name: string | null;
  adset_id: string | null;
  adset_name: string | null;
  campaign_id: string;
  campaign_name: string | null;
  spend: string;
  currency: string;
};

export type MetaMarketing = {
  authorizeUrl(state: string, redirectUri: string): string;
  exchangeCode(
    code: string,
    redirectUri: string
  ): Promise<{ token: string; expiresAt: Date | null }>;
  adAccounts(token: string): Promise<MetaAdAccount[]>;
  spend(token: string, accountId: string, since: string, until: string): Promise<MetaSpendRow[]>;
};

const TIMEOUT_MS = 15_000;
const MAX_MESSAGE = 160;
const MAX_PAGES = 50;

type Json = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export function createMetaMarketing(deps: {
  appId: string;
  appSecret: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  dialogBaseUrl?: string;
}): MetaMarketing {
  const http = deps.fetch ?? globalThis.fetch;
  const base = (deps.baseUrl ?? `https://graph.facebook.com/${META_GRAPH_VERSION}`).replace(
    /\/+$/,
    ""
  );
  const dialog = (deps.dialogBaseUrl ?? `https://www.facebook.com/${META_GRAPH_VERSION}`).replace(
    /\/+$/,
    ""
  );

  /** A short provider message with every secret cut out. */
  function short(message: unknown, secrets: string[]): string {
    let text = typeof message === "string" && message ? message : "tanpa pesan";
    for (const s of secrets) if (s) text = text.split(s).join("***");
    return text.slice(0, MAX_MESSAGE);
  }

  const proofOf = (token: string) =>
    createHmac("sha256", deps.appSecret).update(token).digest("hex");

  async function get(url: string, secrets: string[]): Promise<Json> {
    let res: Response;
    try {
      res = await http(url, { method: "GET", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new MetaApiError(
        `Meta tidak terjangkau: ${short(e instanceof Error ? e.message : e, secrets)}`
      );
    }
    let json: Json = {};
    let parsedOk = true;
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object") json = parsed as Json;
      else parsedOk = false;
    } catch {
      parsedOk = false;
    }
    if (res.ok) {
      // A success that is not JSON must never read as "no data": the sync replaces a window.
      if (!parsedOk) throw new MetaApiError(`Meta ${res.status}: balasan bukan JSON`);
      return json;
    }
    const error = (json.error ?? {}) as { message?: unknown; code?: unknown };
    const message = `Meta ${res.status}: ${short(error.message, secrets)}`;
    if (res.status === 401 || error.code === 190 || error.code === 102) {
      throw new MetaTokenError(message);
    }
    throw new MetaApiError(message);
  }

  async function paged(first: string, token: string): Promise<Json[]> {
    const out: Json[] = [];
    let url: string | null = first;
    for (let page = 0; url; page++) {
      if (page >= MAX_PAGES) throw new MetaApiError("Meta: terlalu banyak halaman hasil");
      const json: Json = await get(url, [token, deps.appSecret]);
      if (!Array.isArray(json.data)) throw new MetaApiError("Meta: balasan tanpa data");
      out.push(...(json.data as Json[]));
      const paging = json.paging as { next?: unknown } | undefined;
      url = str(paging?.next);
    }
    return out;
  }

  function authed(path: string, token: string, params: Record<string, string>): string {
    const u = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    u.searchParams.set("access_token", token);
    u.searchParams.set("appsecret_proof", proofOf(token));
    return u.toString();
  }

  async function oauthToken(params: Record<string, string>): Promise<Json> {
    const u = new URL(`${base}/oauth/access_token`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const json = await get(u.toString(), [deps.appSecret, ...Object.values(params)]);
    if (!str(json.access_token)) throw new MetaApiError("Meta: token tidak diterima");
    return json;
  }

  return {
    authorizeUrl(state, redirectUri) {
      const u = new URL(`${dialog}/dialog/oauth`);
      u.searchParams.set("client_id", deps.appId);
      u.searchParams.set("redirect_uri", redirectUri);
      u.searchParams.set("state", state);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("scope", "ads_read");
      return u.toString();
    },

    async exchangeCode(code, redirectUri) {
      const short1 = await oauthToken({
        client_id: deps.appId,
        client_secret: deps.appSecret,
        redirect_uri: redirectUri,
        code,
      });
      const long = await oauthToken({
        grant_type: "fb_exchange_token",
        client_id: deps.appId,
        client_secret: deps.appSecret,
        fb_exchange_token: short1.access_token as string,
      });
      const secs = typeof long.expires_in === "number" ? long.expires_in : null;
      return {
        token: long.access_token as string,
        expiresAt: secs === null ? null : new Date(Date.now() + secs * 1000),
      };
    },

    async adAccounts(token) {
      const rows = await paged(
        authed("/me/adaccounts", token, {
          fields: "id,name,currency,timezone_name,account_status",
          limit: "100",
        }),
        token
      );
      return rows.map((r) => ({
        id: String(r.id ?? "").replace(/^act_/, ""),
        name: String(r.name ?? ""),
        currency: String(r.currency ?? ""),
        timezone_name: String(r.timezone_name ?? ""),
        account_status: Number(r.account_status ?? 0),
      }));
    },

    async spend(token, accountId, since, until) {
      const rows = await paged(
        authed(`/act_${encodeURIComponent(accountId)}/insights`, token, {
          level: "ad",
          time_increment: "1",
          time_range: JSON.stringify({ since, until }),
          fields:
            "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,account_currency",
          limit: "500",
        }),
        token
      );
      // A row without a day, ad or campaign cannot be placed: drop it rather than store "".
      return rows
        .filter((r) => str(r.date_start) && str(r.ad_id) && str(r.campaign_id))
        .map((r) => ({
          date: String(r.date_start),
          ad_id: String(r.ad_id),
          ad_name: str(r.ad_name),
          adset_id: str(r.adset_id),
          adset_name: str(r.adset_name),
          campaign_id: String(r.campaign_id),
          campaign_name: str(r.campaign_name),
          spend: String(r.spend ?? "0"),
          currency: String(r.account_currency ?? ""),
        }));
    },
  };
}
