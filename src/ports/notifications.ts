import nodemailer from "nodemailer";

/** An inline image: the HTML shows it as `cid:<cid>`. */
export type MailAttachment = {
  cid: string;
  filename: string;
  contentType: string;
  content: Buffer;
};

/** `to` is an email, or an E.164 number for WhatsApp. No channel means email. */
export type Notification = {
  to: string;
  subject: string;
  text: string;
  /** Email only: the designed version of `text`. */
  html?: string;
  attachments?: MailAttachment[];
  channel?: "email" | "whatsapp";
};

/** Delivers buyer/seller messages. Email today; a WhatsApp provider joins in project 2c. */
export interface NotificationSender {
  send(m: Notification): Promise<void>;
}

/** Dev/test: writes the message to the log instead of sending it. */
export function createConsoleSender(log: (line: string) => void = console.log): NotificationSender {
  return {
    async send(m) {
      const tag = m.channel === "whatsapp" ? "whatsapp" : "mail";
      log(`[${tag}] to=${m.to} subject=${m.subject}\n${m.text}`);
    },
  };
}

type Transport = { sendMail(m: Notification & { from: string }): Promise<unknown> };

export function createSmtpSender(
  url: string,
  from: string,
  createTransport: (url: string) => Transport = (u) => nodemailer.createTransport(u)
): NotificationSender {
  const transport = createTransport(url);
  return {
    async send(m) {
      const { to, subject, text, html, attachments } = m;
      await transport.sendMail({ from, to, subject, text, ...(html && { html, attachments }) });
    },
  };
}

/**
 * Sends each message through its channel's sender. A WhatsApp message with no WhatsApp
 * sender throws, so the outbox keeps retrying it and the failure shows.
 */
export function createChannelSender(senders: {
  email: NotificationSender;
  whatsapp?: NotificationSender;
}): NotificationSender {
  return {
    async send(m) {
      if (m.channel !== "whatsapp") return senders.email.send(m);
      if (!senders.whatsapp) throw new Error("whatsapp sender not configured");
      return senders.whatsapp.send(m);
    },
  };
}
