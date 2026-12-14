import nodemailer from "nodemailer";

/** `to` is an email, or an E.164 number for WhatsApp. No channel means email. */
export type Notification = {
  to: string;
  subject: string;
  text: string;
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
      await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.text });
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
