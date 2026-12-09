import nodemailer from "nodemailer";

export type Notification = { to: string; subject: string; text: string };

/** Delivers buyer/seller messages. Email in project 1; WhatsApp joins in project 2. */
export interface NotificationSender {
  send(m: Notification): Promise<void>;
}

/** Dev/test: writes the message to the log instead of sending it. */
export function createConsoleSender(log: (line: string) => void = console.log): NotificationSender {
  return {
    async send(m) {
      log(`[mail] to=${m.to} subject=${m.subject}\n${m.text}`);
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
      await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.text });
    },
  };
}
