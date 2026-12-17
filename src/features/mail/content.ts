/** What a mail says, without how it looks. Stored in the outbox; rendered on delivery. */
export type MailContent = {
  title: string;
  intro: string;
  /** A login code, shown large. */
  code?: string;
  rows?: { label: string; value: string }[];
  /** The one button. Only http(s) links are shown. */
  action?: { label: string; url: string };
  note?: string;
  /** `omza`: from the platform, so never in the shop's own look. */
  from?: "omza";
};

/** The same mail for clients that show no HTML. */
export function textOf(c: MailContent): string {
  return [
    c.title,
    c.intro,
    c.code,
    c.rows?.map((r) => `${r.label}: ${r.value}`).join("\n"),
    c.action && `${c.action.label}: ${c.action.url}`,
    c.note,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The `notification.send` payload of a designed mail. */
export function mailPayload(to: string, subject: string, content: MailContent) {
  return { to, subject, text: textOf(content), content };
}
