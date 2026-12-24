import { eq, sql } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { outbox } from "../../db/schema/index.js";
import { drainOutbox, enqueue } from "../outbox.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
});
afterEach(() => t.close());

const makeDue = () => t.db.update(outbox).set({ availableAt: sql`now() - interval '1 second'` });
const row = async () => (await t.db.select().from(outbox))[0];

describe("outbox", () => {
  it("delivers an enqueued event to its handler once", async () => {
    await enqueue(t.db, {
      shopId: null,
      topic: "product.changed",
      payload: { product_ids: ["p1"] },
    });
    const seen: unknown[] = [];
    const res = await drainOutbox(t.db, { "product.changed": async (p) => void seen.push(p) });
    expect(res).toEqual({ done: 1, failed: 0 });
    expect(seen).toEqual([{ product_ids: ["p1"] }]);
    expect((await drainOutbox(t.db, { "product.changed": async () => {} })).done).toBe(0);
  });

  it("runs work queued with `after` once the drain has committed, and survives its failure", async () => {
    await enqueue(t.db, { shopId: null, topic: "stock.changed", payload: {} });
    const order: string[] = [];
    const res = await drainOutbox(t.db, {
      "stock.changed": async (_p, { after }) => {
        after?.(async () => {
          order.push(`after (done=${(await row())?.doneAt ? "yes" : "no"})`);
          throw new Error("late failure");
        });
        order.push("handler");
      },
    });
    expect(res).toEqual({ done: 1, failed: 0 });
    expect(order).toEqual(["handler", "after (done=yes)"]);
  });

  it("retries a failed delivery with backoff and finishes on success", async () => {
    await enqueue(t.db, { shopId: null, topic: "stock.changed", payload: {} });
    let calls = 0;
    const handlers = {
      "stock.changed": async () => {
        calls += 1;
        if (calls === 1) throw new Error("storefront down");
      },
    };
    expect(await drainOutbox(t.db, handlers)).toEqual({ done: 0, failed: 1 });
    const failed = await row();
    expect(failed?.attempts).toBe(1);
    expect(failed?.lastError).toBe("storefront down");
    expect(failed?.availableAt.getTime()).toBeGreaterThan(Date.now());
    expect((await drainOutbox(t.db, handlers)).done).toBe(0); // not due yet
    await makeDue();
    expect(await drainOutbox(t.db, handlers)).toEqual({ done: 1, failed: 0 });
    expect((await row())?.doneAt).not.toBeNull();
  });

  it("drops work queued with `after` by a handler that then fails", async () => {
    await enqueue(t.db, { shopId: null, topic: "stock.changed", payload: {} });
    const ran: string[] = [];
    const res = await drainOutbox(t.db, {
      "stock.changed": async (_p, { after: queue }) => {
        queue?.(async () => void ran.push("after"));
        throw new Error("boom");
      },
    });
    expect(res).toEqual({ done: 0, failed: 1 });
    expect(ran).toEqual([]);
  });

  it("logs a failure of work queued with `after`", async () => {
    await enqueue(t.db, { shopId: null, topic: "stock.changed", payload: {} });
    const warned: string[] = [];
    await drainOutbox(
      t.db,
      {
        "stock.changed": async (_p, { after: queue }) =>
          queue?.(async () => {
            throw new Error("late");
          }),
      },
      50,
      { warn: (_o, msg) => void warned.push(msg) }
    );
    expect(warned).toHaveLength(1);
  });

  it("dead-letters an event after 10 failed attempts", async () => {
    await enqueue(t.db, { shopId: null, topic: "stock.changed", payload: {} });
    const handlers = {
      "stock.changed": async () => {
        throw new Error("nope");
      },
    };
    for (let i = 0; i < 10; i += 1) {
      await makeDue();
      await drainOutbox(t.db, handlers);
    }
    const dead = await row();
    expect(dead?.attempts).toBe(10);
    expect(dead?.doneAt).not.toBeNull();
    expect(dead?.lastError).toBe("nope");
  });

  it("marks an event with no handler as done", async () => {
    await enqueue(t.db, { shopId: null, topic: "order.status_changed", payload: {} });
    expect((await drainOutbox(t.db, {})).done).toBe(1);
  });

  it("never runs a handler twice for one row across concurrent drains", async () => {
    for (let i = 0; i < 5; i += 1) {
      await enqueue(t.db, { shopId: null, topic: "stock.changed", payload: { i } });
    }
    const seen: number[] = [];
    const handlers = {
      "stock.changed": async (p: Record<string, unknown>) => void seen.push(p.i as number),
    };
    await Promise.all([drainOutbox(t.db, handlers, 3), drainOutbox(t.db, handlers, 3)]);
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it("respects the batch limit", async () => {
    for (let i = 0; i < 3; i += 1)
      await enqueue(t.db, { shopId: null, topic: "stock.changed", payload: {} });
    expect((await drainOutbox(t.db, {}, 2)).done).toBe(2);
    expect(await t.db.select().from(outbox).where(eq(outbox.attempts, 0))).toHaveLength(3);
  });
});
