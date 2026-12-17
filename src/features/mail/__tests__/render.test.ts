import { type MailLook, OMZA_LOOK } from "../look.js";
import { renderMail } from "../render.js";

const SHOP: MailLook = { ...OMZA_LOOK, name: "Toko Kopi", logo: null, credit: true };
const base = { title: "Judul", intro: "Pembuka" };
const cids = (m: ReturnType<typeof renderMail>) => m.attachments.map((a) => a.cid);

describe("renderMail", () => {
  it("escapes everything a shop or buyer can type", () => {
    const evil = `<img src=x onerror="a">&'`;
    const { html } = renderMail(
      { ...SHOP, name: evil, line2: evil },
      { title: evil, intro: evil, note: evil, code: evil, rows: [{ label: evil, value: evil }] }
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;");
  });

  it("makes a button of web links only", () => {
    const action = { label: "Bayar", url: "https://pay.test/1?a=1&b=2" };
    expect(renderMail(SHOP, { ...base, action }).html).toContain(
      'href="https://pay.test/1?a=1&amp;b=2"'
    );
    const bad = { label: "Bayar", url: "javascript:alert(1)" };
    expect(renderMail(SHOP, { ...base, action: bad }).html).not.toContain("javascript:");
  });

  it("keeps the code out of the inbox preview", () => {
    const { html } = renderMail(SHOP, { ...base, code: "214817" });
    const body = html.slice(html.indexOf("<body"));
    const before = body.slice(0, body.indexOf("214817"));
    expect(before.match(/&zwnj;/g)?.length ?? 0).toBeGreaterThanOrEqual(100);
  });

  it("attaches exactly the Omza logos it shows", () => {
    const shown = (look: MailLook) => {
      const m = renderMail(look, base);
      for (const cid of cids(m)) expect(m.html).toContain(`cid:${cid}`);
      expect(m.html.match(/cid:/g)?.length ?? 0).toBe(m.attachments.length);
      return cids(m);
    };
    expect(shown(SHOP)).toEqual(["omza-white"]);
    expect(shown(OMZA_LOOK)).toEqual(["omza-logo"]);
    expect(shown({ ...OMZA_LOOK, mode: "dark" })).toEqual(["omza-logo-dark"]);
    expect(shown({ ...SHOP, onFooter: "#111827" })).toEqual([]);
  });

  it("asks only for font weights the family has", () => {
    const jakarta = { family: "Plus Jakarta Sans", fallback: "Arial", weight: 800, tracking: 0 };
    const { html } = renderMail({ ...SHOP, heading: jakarta }, base);
    expect(html).toContain(
      "family=Nunito:wght@400;700&amp;family=Plus+Jakarta+Sans:wght@700;800&amp;display=swap"
    );
  });

  it("shows the shop's logo by its address, else its name", () => {
    expect(renderMail({ ...SHOP, logo: "https://cdn.x/l.png" }, base).html).toContain(
      'src="https://cdn.x/l.png"'
    );
    expect(renderMail(SHOP, base).html.match(/Toko Kopi/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the seller's own text out of login codes, which anyone can ask for", () => {
    const look = { ...SHOP, line2: "Buka evil.example" };
    expect(renderMail(look, { ...base, code: "214817" }).html).not.toContain("evil.example");
    expect(renderMail(look, base).html).toContain("evil.example");
  });

  it("keeps the line breaks of the shop's about text", () => {
    expect(renderMail({ ...SHOP, line2: "Satu\n<b>Dua" }, base).html).toContain(
      "Satu<br>&lt;b&gt;Dua"
    );
  });

  it("never stretches a wide shop logo", () => {
    const { html } = renderMail({ ...SHOP, logo: "https://cdn.x/l.png" }, base);
    expect(html).toContain("height:auto;max-height:36px;width:auto;max-width:220px;");
  });

  it("gives classic Outlook a column, button padding and a plain font", () => {
    const action = { label: "Bayar", url: "https://pay.test/1" };
    const { html } = renderMail(SHOP, { ...base, action });
    expect(html.match(/<!--\[if mso\]><table [^>]*width="520"/g)).toHaveLength(3);
    expect(html.match(/<!--\[if mso\]><\/td><\/tr><\/table><!\[endif\]-->/g)).toHaveLength(3);
    expect(html).toContain("mso-padding-alt:14px 20px;");
    expect(html).toContain("font-family:Arial,sans-serif !important");
  });
});
