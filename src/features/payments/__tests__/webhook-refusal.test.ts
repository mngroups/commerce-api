import type { ShopPaymentAccountRow } from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import { keyModeOf, notificationShape, refusalReason } from "../webhook-refusal.js";

const box = createSecretBox(Buffer.alloc(32, 1).toString("base64"));
const account = (over: Partial<ShopPaymentAccountRow> = {}) =>
  ({
    provider: "midtrans",
    status: "active",
    credentialsEnc: "v1:x",
    ...over,
  }) as ShopPaymentAccountRow;
const creds = { secretKey: "SB-Mid-server-1", callbackToken: "" };

describe("payment webhook refusal log", () => {
  it("names the first check that failed", () => {
    const base = { gateway: {}, account: account(), name: "midtrans", box, credentials: creds };
    expect(refusalReason({ ...base, gateway: undefined })).toBe("unknown_gateway");
    expect(refusalReason({ ...base, account: null })).toBe("unknown_account");
    expect(refusalReason({ ...base, name: "xendit" })).toBe("provider_mismatch");
    expect(
      refusalReason({ ...base, account: account({ status: "disconnected", credentialsEnc: "" }) })
    ).toBe("keys_purged");
    expect(refusalReason({ ...base, credentials: null })).toBe("keys_unavailable");
    expect(refusalReason({ ...base, box: null })).toBe("keys_unavailable");
    expect(refusalReason(base)).toBe("verification_failed");
  });

  it("tells a Midtrans sandbox key from a production one, and says nothing for others", () => {
    expect(keyModeOf("midtrans", creds)).toBe("sandbox");
    expect(keyModeOf("midtrans", { secretKey: "Mid-server-1", callbackToken: "" })).toBe(
      "production"
    );
    expect(keyModeOf("xendit", creds)).toBeUndefined();
  });

  it("keeps field types and ids, never the signature", () => {
    const shape = notificationShape({
      order_id: "payment_notif_test_G1_abc",
      merchant_id: "G1",
      status_code: "200",
      gross_amount: 10000,
      signature_key: "secret-hash",
    });
    expect(shape).toEqual({
      order_id: "payment_notif_test_G1_abc",
      merchant_id: "G1",
      status_code: "200",
      gross_amount: "number",
      signature_key: "string",
    });
    expect(JSON.stringify(shape)).not.toContain("secret-hash");
    expect(notificationShape(null)).toBe("object");
    expect(notificationShape("x")).toBe("string");
  });
});
