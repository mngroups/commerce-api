import type { MailAttachment } from "../../ports/notifications.js";
import { mix } from "./colors.js";
import type { MailContent } from "./content.js";
import { LOGOS } from "./logos.js";
import type { MailLook } from "./look.js";

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ENTITIES[c] as string);

const isWebLink = (url: string) => /^https?:\/\//i.test(url);

const TABLE = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

/** Fills the inbox preview after the intro, so it never reaches a login code. */
const PREVIEW_PADDING = "&zwnj;&nbsp;".repeat(120);

const fontOf = (f: MailLook["heading"]) => `'${f.family}',${f.fallback}`;

/**
 * A mail as HTML in the shop's look, laid out like its storefront. Tables and inline styles
 * because Outlook and Gmail ignore most else; the web font loads where the client allows it.
 */
export function renderMail(
  look: MailLook,
  c: MailContent
): { html: string; attachments: MailAttachment[] } {
  const attachments: MailAttachment[] = [];
  const omzaLogo = (cid: keyof typeof LOGOS, width: number, style: string) => {
    attachments.push({
      cid,
      filename: `${cid}.png`,
      contentType: "image/png",
      content: Buffer.from(LOGOS[cid], "base64"),
    });
    const height = Math.round((width * 120) / 330);
    return `<img src="cid:${cid}" width="${width}" height="${height}" alt="Omza" style="border:0;${style}">`;
  };
  const heading = (size: number) =>
    `margin:0;font-family:${fontOf(look.heading)};font-size:${size}px;line-height:1.1;` +
    `font-weight:${look.heading.weight};letter-spacing:${(size * look.heading.tracking).toFixed(2)}px;`;
  const para = (text: string, style: string) =>
    `<p style="${style}color:${look.muted};">${esc(text)}</p>`;
  /** Full-width colour, with the content in one readable column. */
  const band = (background: string, padding: string, inner: string) =>
    `<tr><td align="center" bgcolor="${background}" style="background:${background};">` +
    `<!--[if mso]><table role="presentation" width="520" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->` +
    `<table ${TABLE} style="max-width:520px;"><tr><td style="padding:${padding};text-align:left;">${inner}</td></tr></table>` +
    `<!--[if mso]></td></tr></table><![endif]--></td></tr>`;

  const name = `<span style="${heading(22)}color:${look.text};">${esc(look.name)}</span>`;
  const mark =
    look.logo === "omza"
      ? omzaLogo(look.mode === "dark" ? "omza-logo-dark" : "omza-logo", 99, "display:block;")
      : look.logo
        ? `<img src="${esc(look.logo)}" height="36" alt="${esc(look.name)}" style="display:block;border:0;height:auto;max-height:36px;width:auto;max-width:220px;font-size:20px;color:${look.text};">`
        : name;

  // The body font: a serif heading font may draw digits at uneven heights.
  const code = c.code
    ? `<table ${TABLE} style="border-collapse:separate;"><tr><td align="center" style="border:1px solid ${look.line};border-radius:${look.radius}px;padding:20px 8px;` +
      `font-family:${fontOf(look.body)};font-size:42px;line-height:48px;font-weight:700;letter-spacing:5px;color:${look.text};">${esc(c.code)}</td></tr></table>`
    : "";
  const cell = `padding:12px 0;border-bottom:1px solid ${look.line};font-size:15px;line-height:22px;vertical-align:top;`;
  const rows = c.rows?.length
    ? `<table ${TABLE}>${c.rows
        .map(
          (r) =>
            `<tr><td style="${cell}color:${look.muted};padding-right:16px;">${esc(r.label)}</td>` +
            `<td align="right" style="${cell}color:${look.text};font-weight:700;word-break:break-word;">${esc(r.value)}</td></tr>`
        )
        .join("")}</table>`
    : "";
  const button =
    c.action && isWebLink(c.action.url)
      ? `<table ${TABLE} style="margin-top:24px;border-collapse:separate;"><tr><td align="center" bgcolor="${look.button}" style="background:${look.button};border-radius:${look.buttonRadius}px;mso-padding-alt:14px 20px;">` +
        `<a href="${esc(c.action.url)}" style="display:block;padding:14px 20px;font-size:16px;line-height:22px;font-weight:700;color:${look.onButton};text-decoration:none;">${esc(c.action.label)}</a></td></tr></table>`
      : "";

  // The logo is white: on a light brand the name is written instead.
  const creditMark =
    look.onFooter === "#ffffff" ? omzaLogo : () => `<b style="vertical-align:middle;">Omza</b>`;
  const credit = look.credit
    ? `<p style="margin:22px 0 0;padding-top:16px;border-top:1px solid ${mix(look.onFooter, look.footer, 0.35)};font-size:13px;line-height:26px;color:${look.onFooter};">` +
      `<span style="vertical-align:middle;">Dibuat dengan</span> ${creditMark("omza-white", 70, "vertical-align:middle;margin-left:4px;")}</p>`
    : "";
  const footer =
    `<p style="${heading(28)}color:${look.onFooter};">${esc(look.name)}</p>` +
    // Anyone can have a login code sent, so it carries no free text of the seller's.
    (look.line2 && !c.code
      ? `<p style="margin:8px 0 0;font-size:15px;line-height:22px;color:${look.onFooter};">${esc(look.line2).replaceAll("\n", "<br>")}</p>`
      : "") +
    credit;

  // Each family with the weights it is shown in: Google refuses a weight a font does not have.
  const weights = new Map([[look.body.family, new Set([400, 700])]]);
  weights.set(
    look.heading.family,
    new Set([...(weights.get(look.heading.family) ?? []), 700, look.heading.weight])
  );
  const families = [...weights]
    .map(
      ([f, w]) => `family=${f.replaceAll(" ", "+")}:wght@${[...w].sort((a, b) => a - b).join(";")}`
    )
    .join("&amp;");
  const html =
    `<!doctype html><html lang="id"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="${look.mode}"><meta name="supported-color-schemes" content="${look.mode}">` +
    `<title>${esc(c.title)}</title>` +
    `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?${families}&amp;display=swap">` +
    `<!--[if mso]><style>h1,p,td,a,span{font-family:Arial,sans-serif !important}</style><![endif]--></head>` +
    `<body style="margin:0;padding:0;background:${look.page};color:${look.text};font-family:${fontOf(look.body)};">` +
    `<div style="display:none;max-height:0;overflow:hidden;">${esc(c.intro)}${PREVIEW_PADDING}</div>` +
    `<table ${TABLE} style="background:${look.page};font-family:${fontOf(look.body)};">` +
    band(look.page, "22px 24px", mark) +
    band(
      look.page,
      "28px 24px 40px",
      `<h1 style="${heading(38)}color:${look.text};">${esc(c.title)}</h1>` +
        para(c.intro, "margin:10px 0 24px;font-size:15px;line-height:23px;") +
        code +
        rows +
        button +
        (c.note
          ? para(c.note, "margin:22px 0 0;font-size:14px;line-height:22px;white-space:pre-line;")
          : "")
    ) +
    band(look.footer, "32px 24px 28px", footer) +
    `</table></body></html>`;
  return { html, attachments };
}
