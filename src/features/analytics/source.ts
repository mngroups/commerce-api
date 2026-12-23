import type { TrafficSource } from "../../db/schema/index.js";

/** `utm_source` values sellers write by hand: exact short forms, then a keyword anywhere. */
const UTM_SHORT: Record<string, TrafficSource> = {
  ig: "instagram",
  fb: "facebook",
  meta: "facebook",
  tt: "tiktok",
  wa: "whatsapp",
};
const UTM_KEYWORDS: [string, TrafficSource][] = [
  // AI engines first: "gemini" must not fall through to a broader keyword.
  ["chatgpt", "ai"],
  ["openai", "ai"],
  ["perplexity", "ai"],
  ["gemini", "ai"],
  ["copilot", "ai"],
  ["claude", "ai"],
  ["instagram", "instagram"],
  ["facebook", "facebook"],
  ["tiktok", "tiktok"],
  ["google", "google"],
  ["whatsapp", "whatsapp"],
];

/** `host` is `domain` or a subdomain of it. */
const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** AI assistants. Checked before google: gemini.google.com matches the google pattern. */
const AI_DOMAINS = [
  "chatgpt.com",
  "chat.openai.com",
  "openai.com",
  "perplexity.ai",
  "gemini.google.com",
  "copilot.microsoft.com",
  "claude.ai",
  "meta.ai",
  "you.com",
];

const HOSTS: [(host: string) => boolean, TrafficSource][] = [
  [(h) => AI_DOMAINS.some((d) => under(h, d)), "ai"],
  [(h) => under(h, "instagram.com"), "instagram"],
  [(h) => under(h, "facebook.com") || under(h, "fb.com") || under(h, "fb.me"), "facebook"],
  [(h) => under(h, "tiktok.com"), "tiktok"],
  // google.com, google.co.id, www.google.com.sg …
  [(h) => /(^|\.)google\.(com?\.)?[a-z]{2,3}$/.test(h), "google"],
  [(h) => under(h, "wa.me") || under(h, "whatsapp.com"), "whatsapp"],
];

const bare = (host: string) =>
  host
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^www\./, "");

function fromUtm(utm: string): TrafficSource {
  const v = utm.trim().toLowerCase();
  const short = UTM_SHORT[v];
  if (short) return short;
  return UTM_KEYWORDS.find(([k]) => v.includes(k))?.[1] ?? "other";
}

/**
 * Where a visit came from: `utm_source` first, else the referrer's host. No referrer, or the
 * shop's own host (`ownHosts`), is `direct`.
 */
export function sourceOf(
  event: { referrer_host: string | null; utm_source: string | null },
  ownHosts: readonly string[]
): TrafficSource {
  if (event.utm_source?.trim()) return fromUtm(event.utm_source);
  const host = bare(event.referrer_host ?? "");
  if (!host || ownHosts.some((o) => bare(o) === host)) return "direct";
  return HOSTS.find(([match]) => match(host))?.[1] ?? "other";
}
