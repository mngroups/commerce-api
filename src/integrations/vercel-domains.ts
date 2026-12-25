import type { Env } from "../env.js";

const API = "https://api.vercel.com";
const TIMEOUT_MS = 5000;

export type StorefrontDomains = {
  /** `<slug><suffix>`: the address a shop gets on the platform. */
  hostOf(slug: string): string;
  /**
   * Adds `host` to the storefront's Vercel project; Vercel then issues its certificate by itself.
   * Without it the address does not open at all: the DNS wildcard points at Vercel, but Vercel
   * issues no wildcard certificate while another provider holds the DNS. A host already there is
   * fine. Throws on anything else.
   */
  add(host: string): Promise<void>;
};

/** `null` = not set up: shop addresses are registered by hand (docs/deploy.md). */
export function storefrontDomainsFromEnv(
  env: Pick<
    Env,
    "VERCEL_DOMAINS_TOKEN" | "VERCEL_STOREFRONT_PROJECT" | "VERCEL_TEAM_ID" | "PLATFORM_HOST_SUFFIX"
  >,
  fetchFn: typeof fetch = globalThis.fetch
): StorefrontDomains | null {
  const { VERCEL_DOMAINS_TOKEN: token, VERCEL_STOREFRONT_PROJECT: project } = env;
  const suffix = env.PLATFORM_HOST_SUFFIX;
  if (!token || !project || !suffix) return null;
  const query = env.VERCEL_TEAM_ID ? `?teamId=${encodeURIComponent(env.VERCEL_TEAM_ID)}` : "";
  const domains = `projects/${encodeURIComponent(project)}/domains`;
  const call = (path: string, init: { method: string; body?: string }) =>
    fetchFn(`${API}/${path}${query}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  return {
    hostOf: (slug) => `${slug}${suffix}`,
    async add(host) {
      const res = await call(`v10/${domains}`, {
        method: "POST",
        body: JSON.stringify({ name: host }),
      });
      if (res.ok) return;
      // Vercel refuses a host it already has; asking for it tells whether this project has it.
      const have = await call(`v9/${domains}/${encodeURIComponent(host)}`, { method: "GET" });
      if (have.ok) return;
      const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
      throw new Error(`vercel domain ${host}: ${res.status} ${body?.error?.code ?? ""}`.trim());
    },
  };
}
