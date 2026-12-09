import { createTestDb } from "../../__tests__/db.js";
import { sweepExpired } from "../sweep.js";

describe("sweepExpired", () => {
  it("does nothing when no order is pending", async () => {
    const t = await createTestDb();
    expect(await sweepExpired(t.db, new Date())).toEqual({
      expiredOrders: 0,
      releasedReservations: 0,
    });
    await t.close();
  });
});
