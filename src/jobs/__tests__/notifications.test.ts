import { createConsoleSender, createSmtpSender } from "../../ports/notifications.js";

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
  });
});
