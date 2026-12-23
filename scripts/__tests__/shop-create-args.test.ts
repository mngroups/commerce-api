import { CLI_NO_OWNER, createShopsBodyParser } from "../shop-create-args.js";

describe("shop:create flags", () => {
  const org = "00000000-0000-4000-8000-00000000000a";
  it("accepts a valid shop in an org", () => {
    expect(createShopsBodyParser({ org, slug: "contoh", name: "Toko Contoh" })).toMatchObject({
      org_id: org,
      slug: "contoh",
    });
  });
  it("rejects a missing org", () => {
    expect(() => createShopsBodyParser({ slug: "contoh", name: "x" })).toThrow();
  });
  it("rejects an owner: auth needs a signed-in person to add one", () => {
    expect(() =>
      createShopsBodyParser({ org, slug: "contoh", name: "x", "owner-email": "a@b.id" })
    ).toThrow(CLI_NO_OWNER);
  });
});
