/**
 * Server-side ad events (spec "Stage 3"): Meta Conversions API and TikTok Events API. Each shop
 * uses its own token; it is sent to the provider only, never logged or put in an error.
 *
 * - Meta `POST https://graph.facebook.com/v21.0/{pixel_id}/events`, token in the body:
 *   https://developers.facebook.com/docs/marketing-api/conversions-api/using-the-api
 *   An error answers 4xx with `{ error: { message } }`.
 * - TikTok `POST https://business-api.tiktok.com/open_api/v1.3/event/track/`, header
 *   `Access-Token`: https://business-api.tiktok.com/portal/docs?id=1771100865818625
 *   TikTok answers HTTP 200 with `{ code, message }`; `code` 0 is success, 4xxxx a refusal
 *   (bad token or pixel), anything else a fault worth retrying.
 */

/** The provider refused the event (bad token, pixel or payload): sending again won't help. */
export class AdsRefused extends Error {}

export type AdsClient = {
  /** Resolves when accepted; throws `AdsRefused` on a refusal, any other error to retry. */
  send(p: { pixelId: string; token: string; body: Record<string, unknown> }): Promise<void>;
};
export type AdsClients = { meta: AdsClient; tiktok: AdsClient };

const TIMEOUT_MS = 10_000;
const MAX_MESSAGE = 160;

/** A short provider message, with the token cut out should the provider echo it. */
function short(message: unknown, token: string): string {
  const text = typeof message === "string" && message ? message : "tanpa pesan";
  return text.split(token).join("***").slice(0, MAX_MESSAGE);
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const json = await res.json();
    return json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function createMetaCapi(deps: { fetch?: typeof fetch; baseUrl?: string } = {}): AdsClient {
  const http = deps.fetch ?? globalThis.fetch;
  const base = (deps.baseUrl ?? "https://graph.facebook.com/v21.0").replace(/\/+$/, "");
  return {
    async send({ pixelId, token, body }) {
      const res = await http(`${base}/${encodeURIComponent(pixelId)}/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, access_token: token }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return;
      const json = await readJson(res);
      const error = json.error as { message?: unknown } | undefined;
      const message = `Meta ${res.status}: ${short(error?.message, token)}`;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new AdsRefused(message);
      }
      throw new Error(message);
    },
  };
}

export function createTikTokEvents(
  deps: { fetch?: typeof fetch; baseUrl?: string } = {}
): AdsClient {
  const http = deps.fetch ?? globalThis.fetch;
  const base = (deps.baseUrl ?? "https://business-api.tiktok.com/open_api/v1.3").replace(
    /\/+$/,
    ""
  );
  return {
    async send({ token, body }) {
      const res = await http(`${base}/event/track/`, {
        method: "POST",
        headers: { "content-type": "application/json", "Access-Token": token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const json = await readJson(res);
      const code = typeof json.code === "number" ? json.code : null;
      if (res.ok && code === 0) return;
      const message = `TikTok ${code ?? res.status}: ${short(json.message, token)}`;
      const refused =
        (res.status >= 400 && res.status < 500 && res.status !== 429) ||
        (code !== null && code >= 40000 && code < 50000 && code !== 40100);
      if (refused) throw new AdsRefused(message);
      throw new Error(message);
    },
  };
}
