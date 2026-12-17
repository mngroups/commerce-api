import type { ShopShippingAccountRow } from "../../../db/schema/index.js";
import { codOffer } from "../cod.js";

const account = { codEnabled: true, codLimit: 1_000_000 } as ShopShippingAccountRow;
const normal = {
  account,
  serviceCod: true,
  total: 250_000,
  phoneE164: "+6281234567890",
  refused: 0,
};

describe("codOffer", () => {
  it("offers COD for a normal order", () => {
    expect(codOffer(normal)).toBe(true);
  });

  it.each([
    ["no account", { account: null }],
    ["COD off", { account: { ...account, codEnabled: false } }],
    ["a service without COD", { serviceCod: false }],
    ["a total over the limit", { total: 1_000_001 }],
    ["a total of zero", { total: 0 }],
    ["an unknown phone", { phoneE164: null }],
    ["two refusals", { refused: 2 }],
  ])("refuses with %s", (_, over) => {
    expect(codOffer({ ...normal, ...over } as typeof normal)).toBe(false);
  });

  it("offers COD at exactly the limit", () => {
    expect(codOffer({ ...normal, total: 1_000_000 })).toBe(true);
  });

  it("offers COD after one refusal", () => {
    expect(codOffer({ ...normal, refused: 1 })).toBe(true);
  });
});
