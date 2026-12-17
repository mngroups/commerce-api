import {
  createChannelSender,
  createConsoleSender,
  createSmtpSender,
} from "../../ports/notifications.js";

describe("notification senders", () => {
  it("console sender logs the message", async () => {
    const lines: string[] = [];
    await createConsoleSender((l) => lines.push(l)).send({
      to: "a@x.com",
      subject: "S",
      text: "T",
    });
    expect(lines.join("\n")).toContain("a@x.com");
    expect(lines.join("\n")).toContain("T");
  });

  it("smtp sender passes from/to/subject/text to the transport", async () => {
    const mails: unknown[] = [];
    const factory = (url: string) => {
      expect(url).toBe("smtp://u:p@mail:587");
      return { sendMail: async (m: unknown) => void mails.push(m) };
    };
    const sender = createSmtpSender("smtp://u:p@mail:587", "Toko <a@b.c>", factory);
    await sender.send({ to: "x@y.z", subject: "S", text: "T" });
    expect(mails).toEqual([{ from: "Toko <a@b.c>", to: "x@y.z", subject: "S", text: "T" }]);
    const logo = {
      cid: "l",
      filename: "l.png",
      contentType: "image/png",
      content: Buffer.from(""),
    };
    await sender.send({ to: "x@y.z", subject: "S", text: "T", html: "<p>", attachments: [logo] });
    expect(mails[1]).toMatchObject({ text: "T", html: "<p>", attachments: [logo] });
  });
});

describe("createChannelSender", () => {
  const msg = { to: "+6281234567890", subject: "Kode", text: "123456" };

  it("routes whatsapp messages to the whatsapp sender", async () => {
    const email: string[] = [];
    const wa: string[] = [];
    const sender = createChannelSender({
      email: { send: async (m) => void email.push(m.to) },
      whatsapp: { send: async (m) => void wa.push(m.to) },
    });
    await sender.send({ ...msg, channel: "whatsapp" });
    await sender.send({ ...msg, to: "a@x.id" });
    await sender.send({ ...msg, to: "b@x.id", channel: "email" });
    expect(wa).toEqual(["+6281234567890"]);
    expect(email).toEqual(["a@x.id", "b@x.id"]);
  });

  it("a whatsapp message with no sender throws", async () => {
    const sender = createChannelSender({ email: { send: async () => {} } });
    await expect(sender.send({ ...msg, channel: "whatsapp" })).rejects.toThrow(
      "whatsapp sender not configured"
    );
  });

  it("the console sender labels whatsapp messages", async () => {
    const lines: string[] = [];
    await createConsoleSender((l) => lines.push(l)).send({ ...msg, channel: "whatsapp" });
    expect(lines[0]).toMatch(/^\[whatsapp\] to=\+6281234567890/);
  });
});
