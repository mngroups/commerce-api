import type { DevIssuer } from "@mono/server-kit/dev";
import { buildApp } from "../app.js";
import { createDb } from "../db/client.js";
import { mailPayload } from "../features/mail/content.js";
import { seedShop } from "./fixtures.js";
import { SHOP_A, startTestIssuer, testEnv } from "./helpers.js";

let issuer: DevIssuer;
beforeAll(async () => {
  issuer = await startTestIssuer();
});
afterAll(() => issuer.app.close());

describe("buildApp with an unreachable database", () => {
  it("still boots: health is ok, readiness names the db", async () => {
    const { db, close } = createDb("postgres://u:p@127.0.0.1:1/x", 1);
    let closed = false;
    const app = await buildApp({
      env: testEnv(issuer.issuer()),
      db,
      closeDb: async () => {
        closed = true;
        await close();
      },
    });
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    const ready = await app.inject({ url: "/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json().data).toEqual({ checks: { db: "fail" } });
    await app.close();
    expect(closed).toBe(true);
  });
});

describe("cron wiring", () => {
  it("runs the outbox job behind the cron secret, without a staff token", async () => {
    const { createTestDb } = await import("./db.js");
    const { enqueue } = await import("../jobs/outbox.js");
    const t = await createTestDb();
    const mails: unknown[] = [];
    const app = await buildApp({
      env: testEnv(issuer.issuer()),
      db: t.db,
      notifier: { send: async (m) => void mails.push(m) },
    });
    await enqueue(t.db, {
      shopId: null,
      topic: "notification.send",
      payload: { to: "a@x.com", subject: "Hai", text: "Halo" },
    });
    const auth = { authorization: "Bearer test-cron-secret-0001" };
    expect((await app.inject({ url: "/internal/cron/outbox" })).statusCode).toBe(401);
    const res = await app.inject({ url: "/internal/cron/outbox", headers: auth });
    expect(res.json().data).toEqual({ processed: 1 });
    expect(mails).toHaveLength(1);
    // A designed mail reads its shop's theme inside the drain, on the same connection.
    await seedShop(t.db, SHOP_A);
    await enqueue(t.db, {
      shopId: SHOP_A,
      topic: "notification.send",
      payload: mailPayload("a@x.com", "Hai", { title: "Judul", intro: "Halo" }),
    });
    await app.inject({ url: "/internal/cron/outbox", headers: auth });
    expect(mails[1]).toMatchObject({ html: expect.stringContaining("Toko toko-a") });
    const sweep = await app.inject({ url: "/internal/cron/sweep", headers: auth });
    expect(sweep.json().data).toEqual({ processed: 0 });
    await app.close();
    await t.close();
  });

  it("falls back to the console sender without SMTP", async () => {
    const { notifierFromEnv } = await import("../jobs/runner.js");
    expect(notifierFromEnv({ SMTP_URL: undefined, MAIL_FROM: "x" })).toHaveProperty("send");
    expect(notifierFromEnv({ SMTP_URL: "smtp://u:p@localhost:1", MAIL_FROM: "x" })).toHaveProperty(
      "send"
    );
  });
});
