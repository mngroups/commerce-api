import { sourceOf } from "../source.js";

const own = ["toko-a.omza.mngroup.id", "tokoa.com"];
const from = (referrer_host: string | null, utm_source: string | null = null) =>
  sourceOf({ referrer_host, utm_source }, own);

describe("sourceOf", () => {
  it("uses utm_source first, whatever the referrer", () => {
    expect(from("www.google.com", "instagram")).toBe("instagram");
    expect(from(null, "IG")).toBe("instagram");
    expect(from(null, "fb")).toBe("facebook");
    expect(from(null, "Facebook_Ads")).toBe("facebook");
    expect(from(null, "tiktok")).toBe("tiktok");
    expect(from(null, "google")).toBe("google");
    expect(from(null, "wa")).toBe("whatsapp");
    expect(from(null, "WhatsApp")).toBe("whatsapp");
    expect(from("l.instagram.com", "newsletter")).toBe("other");
  });

  it("maps referrer hosts, subdomains and country domains included", () => {
    expect(from("instagram.com")).toBe("instagram");
    expect(from("l.instagram.com")).toBe("instagram");
    expect(from("www.facebook.com")).toBe("facebook");
    expect(from("lm.facebook.com")).toBe("facebook");
    expect(from("m.facebook.com")).toBe("facebook");
    expect(from("fb.me")).toBe("facebook");
    expect(from("www.tiktok.com")).toBe("tiktok");
    expect(from("www.google.co.id")).toBe("google");
    expect(from("google.com")).toBe("google");
    expect(from("wa.me")).toBe("whatsapp");
    expect(from("api.whatsapp.com")).toBe("whatsapp");
    expect(from("web.whatsapp.com")).toBe("whatsapp");
  });

  it("is other for unknown hosts and look-alikes", () => {
    expect(from("t.co")).toBe("other");
    expect(from("notinstagram.com")).toBe("other");
    expect(from("google.evil.example")).toBe("other");
    expect(from("bing.com")).toBe("other");
  });

  it("is direct without a referrer, or from the shop's own host", () => {
    expect(from(null)).toBe("direct");
    expect(from("  ")).toBe("direct");
    expect(from("toko-a.omza.mngroup.id")).toBe("direct");
    expect(from("TOKOA.com:443")).toBe("direct");
    expect(from("www.tokoa.com")).toBe("direct");
  });

  it("maps AI assistants to ai, before google, whatever the case", () => {
    expect(from("gemini.google.com")).toBe("ai");
    expect(from("google.com")).toBe("google");
    expect(from("www.google.co.id")).toBe("google");
    for (const host of [
      "chatgpt.com",
      "chat.openai.com",
      "openai.com",
      "www.perplexity.ai",
      "copilot.microsoft.com",
      "claude.ai",
      "meta.ai",
      "you.com",
    ]) {
      expect(from(host)).toBe("ai");
    }
    expect(from("notyou.com")).toBe("other");
    expect(from("microsoft.com")).toBe("other");
  });

  it("maps AI utm_source values to ai, before the other keywords", () => {
    for (const utm of [
      "chatgpt.com",
      "ChatGPT",
      "perplexity",
      "openai",
      "gemini",
      "copilot",
      "claude",
    ]) {
      expect(from(null, utm)).toBe("ai");
      expect(from("www.google.com", utm)).toBe("ai");
    }
    expect(from(null, "google")).toBe("google");
  });
});
