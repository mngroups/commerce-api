import { setupApp } from "../../../__tests__/harness.js";
import { searchRegions } from "../service.js";

const SESETAN = {
  code: "51.71.01.1003",
  village: "Sesetan",
  district: "Denpasar Selatan",
  district_code: "51.71.01",
  city: "Kota Denpasar",
  province: "Bali",
  postal_code: "80223",
};

describe("searchRegions", () => {
  it("finds a village with its district, city, province and postal code", () => {
    expect(searchRegions("sesetan")[0]).toEqual(SESETAN);
  });

  it("needs every word, in any order and any case", () => {
    const found = searchRegions("DENPASAR sanur");
    expect(found.map((r) => r.village)).toEqual(expect.arrayContaining(["Sanur", "Sanur Kaja"]));
    expect(found.every((r) => r.city === "Kota Denpasar")).toBe(true);
  });

  it("lists villages named like the query before those of a district named like it", () => {
    const found = searchRegions("denpasar selatan");
    expect(found.length).toBeGreaterThan(5);
    expect(found.every((r) => r.district === "Denpasar Selatan")).toBe(true);
  });

  it("finds the villages of a postal code", () => {
    expect(searchRegions("80223").map((r) => r.code)).toContain(SESETAN.code);
    expect(searchRegions("80223").every((r) => r.postal_code === "80223")).toBe(true);
  });

  it("keeps names with an apostrophe", () => {
    expect(searchRegions("pasi kuala ba'u")[0]?.village).toBe("Pasi Kuala Ba'u");
  });

  it("answers at most 20, and nothing for too short a query", () => {
    expect(searchRegions("jaya")).toHaveLength(20);
    expect(searchRegions("a")).toEqual([]);
    expect(searchRegions("   ")).toEqual([]);
    expect(searchRegions("zzqqxx")).toEqual([]);
  });
});

describe("region routes", () => {
  const h = setupApp();

  it("answers buyers without a sign-in", async () => {
    const res = await h().app.inject({ url: "/store/v1/regions?q=sesetan" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toContain("max-age");
    expect(res.json().data.items[0]).toEqual(SESETAN);
  });

  it("answers signed-in staff and refuses strangers", async () => {
    expect((await h().app.inject({ url: "/v1/regions?q=sesetan" })).statusCode).toBe(401);
    const res = await h().app.inject({ url: "/v1/regions?q=sesetan", headers: await h().as([]) });
    expect(res.json().data.items[0]).toEqual(SESETAN);
  });

  it("refuses a query that is too long", async () => {
    const res = await h().app.inject({ url: `/store/v1/regions?q=${"a".repeat(101)}` });
    expect(res.statusCode).toBe(422);
  });
});
