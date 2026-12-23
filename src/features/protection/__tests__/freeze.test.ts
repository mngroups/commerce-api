import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, shopProtectionEvents, shops } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { createHandlers } from "../../../jobs/handlers.js";
import type { Notification } from "../../../ports/notifications.js";
import { freezeShop, unfreezeShop } from "../freeze.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
  await t.db.update(shops).set({ billingEmail: "billing@toko-a.id" }).where(eq(shops.id, SHOP_A));
});
afterEach(() => t.close());

const freeze = (reason: "missed_deadlines" | "refund_failed" | "operator") =>
  freezeShop(t.db, { shopId: SHOP_A, reason, actor: "system", now: new Date() });
const unfreeze = (note: string) => unfreezeShop(t.db, { shopId: SHOP_A, actor: "op-1", note });
const shop = async () => (await t.db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!;
const events = () =>
  t.db.select().from(shopProtectionEvents).where(eq(shopProtectionEvents.shopId, SHOP_A));
const queued = (topic: string) => t.db.select().from(outbox).where(eq(outbox.topic, topic));
const mailsTo = async (to: string) =>
  (await queued("notification.send")).filter((r) => (r.payload as { to?: string }).to === to);

describe("freezeShop", () => {
  it("freezes once: a second freeze writes no event and no mail", async () => {
    expect(await freeze("refund_failed")).toBe(true);
    expect(await freeze("missed_deadlines")).toBe(false);
    expect(await events()).toHaveLength(1);
    expect((await shop()).ordersFrozenReason).toBe("refund_failed");
    expect(await mailsTo("billing@toko-a.id")).toHaveLength(1);
    expect(await queued("operator.alert")).toHaveLength(1);
    expect((await queued("storefront.changed"))[0]?.payload).toEqual({ tags: ["config"] });
  });

  it("mails the seller in Indonesian with the reason, and alerts the operator", async () => {
    await freeze("missed_deadlines");
    const [mail] = await mailsTo("billing@toko-a.id");
    const p = mail!.payload as { subject: string; text: string };
    expect(p.subject).toBe("Toko dibekukan — Toko toko-a");
    expect(p.text).toContain("hubungi");
    const [alert] = await queued("operator.alert");
    expect(alert!.payload).toEqual({ shop_id: SHOP_A, kind: "frozen", reason: "missed_deadlines" });
  });

  it("sends no seller mail without a billing email", async () => {
    await t.db.update(shops).set({ billingEmail: null }).where(eq(shops.id, SHOP_A));
    expect(await freeze("operator")).toBe(true);
    expect(await queued("notification.send")).toHaveLength(0);
  });
});

describe("unfreezeShop", () => {
  it("clears the freeze, keeps the history and does not graduate", async () => {
    await t.db.update(shops).set({ trialGraduatedAt: null }).where(eq(shops.id, SHOP_A));
    await freeze("operator");
    expect(await unfreeze("dicek, aman")).toBe(true);
    const s = await shop();
    expect(s.ordersFrozenAt).toBeNull();
    expect(s.ordersFrozenReason).toBeNull();
    expect(s.trialGraduatedAt).toBeNull();
    const all = await events();
    expect(all.map((e) => e.action).sort()).toEqual(["freeze", "unfreeze"]);
    expect(all.find((e) => e.action === "unfreeze")?.note).toBe("dicek, aman");
  });

  it("does nothing on a shop that is not frozen", async () => {
    expect(await unfreeze("x")).toBe(false);
    expect(await events()).toHaveLength(0);
  });
});

describe("operator.alert", () => {
  const run = async (alertEmail?: string) => {
    const sent: Notification[] = [];
    const warned: string[] = [];
    const handlers = createHandlers({
      db: t.db,
      notifier: { send: async (m) => void sent.push(m) },
      fetch,
      alertEmail,
      log: { warn: (_o, msg) => void warned.push(msg) },
    });
    await handlers["operator.alert"]?.(
      { shop_id: SHOP_A, kind: "frozen", reason: "refund_failed" },
      { shopId: SHOP_A }
    );
    return { sent, warned };
  };

  it("mails PLATFORM_ALERT_EMAIL", async () => {
    const { sent, warned } = await run("ops@omza.id");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("ops@omza.id");
    const [shop] = await t.db.select().from(shops).where(eq(shops.id, SHOP_A));
    expect(sent[0]?.subject).toContain(shop!.name);
    expect(sent[0]?.subject).toContain(shop!.slug);
    expect(warned).toHaveLength(0);
  });

  it("only logs without it", async () => {
    const { sent, warned } = await run();
    expect(sent).toHaveLength(0);
    expect(warned).toHaveLength(1);
  });
});

describe("shop_protection_events RLS", () => {
  it("shop B cannot read shop A's events", async () => {
    await freeze("operator");
    const rows = await withShop(t.db, SHOP_B, (tx) => tx.select().from(shopProtectionEvents));
    expect(rows).toEqual([]);
    const own = await withShop(t.db, SHOP_A, (tx) => tx.select().from(shopProtectionEvents));
    expect(own).toHaveLength(1);
  });
});
