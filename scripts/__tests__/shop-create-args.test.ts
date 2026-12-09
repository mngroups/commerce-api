import { createShopsBodyParser } from "../shop-create-args.js";

describe("shop:create flags", () => {
  it("accepts a valid shop", () => {
    const id = "00000000-0000-4000-8000-00000000000a";
    expect(createShopsBodyParser({ id, slug: "contoh", name: "Toko Contoh" })).toMatchObject({
      id,
      slug: "contoh",
    });
  });
  it("rejects a missing id", () => {
    expect(() => createShopsBodyParser({ slug: "contoh", name: "x" })).toThrow();
  });
});
