import { randomBytes } from "node:crypto";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { createManualTransferProvider } from "../../../adapters/payment/manual-transfer.js";
import type { Db } from "../../../db/client.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { GatewayRegistry, PaymentGateway } from "../../../ports/payment.js";
import {
  activeAccount,
  credentialsOf,
  disconnectActive,
  insertAccount,
  resolveGateway,
  sealCredentials,
} from "../accounts.js";

const box = createSecretBox(randomBytes(32).toString("base64"));
const xendit = { method: "xendit" } as PaymentGateway;
const registry: GatewayRegistry = { manual_transfer: createManualTransferProvider(), xendit };
const creds = { secretKey: "xnd_development_abc", callbackToken: "cb-token" };

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Db;
beforeEach(async () => {
  t = await createTestDb();
  db = t.db;
  await seedShop(db, SHOP_A);
});
afterEach(() => t.close());

const connect = () =>
  insertAccount(db, {
    shopId: SHOP_A,
    provider: "xendit",
    credentialsEnc: sealCredentials(box, creds),
  });

describe("resolveGateway", () => {
  it("picks manual transfer for a shop without an account", async () => {
    const r = await resolveGateway(db, SHOP_A, registry, box);
    expect(r.gateway.method).toBe("manual_transfer");
    expect(r.accountId).toBeNull();
  });

  it("picks xendit for a shop with an active account", async () => {
    const account = await connect();
    const r = await resolveGateway(db, SHOP_A, registry, box);
    expect(r.gateway).toBe(xendit);
    expect(r.accountId).toBe(account.id);
  });

  it("ignores a disconnected account", async () => {
    await connect();
    await disconnectActive(db, SHOP_A);
    expect((await resolveGateway(db, SHOP_A, registry, box)).gateway.method).toBe(
      "manual_transfer"
    );
    expect(await activeAccount(db, SHOP_A)).toBeNull();
  });

  it("falls back to manual without a box", async () => {
    await connect();
    expect((await resolveGateway(db, SHOP_A, registry, null)).gateway.method).toBe(
      "manual_transfer"
    );
  });
});

describe("accounts", () => {
  it("a shop cannot hold two active accounts", async () => {
    await connect();
    await expect(connect()).rejects.toThrow();
  });

  it("seals credentials and opens them back", async () => {
    const account = await connect();
    expect(account.credentialsEnc.startsWith("v1:")).toBe(true);
    expect(account.credentialsEnc).not.toContain(creds.secretKey);
    expect(credentialsOf(box, account)).toEqual(creds);
  });
});
