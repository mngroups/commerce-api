import { slugify, uniqueSlug } from "../slug.js";

describe("slugify", () => {
  it.each([
    ["Kaos Polos Hitam!", "kaos-polos-hitam"],
    ["  Batik   Tulis -- Solo ", "batik-tulis-solo"],
    ["Café Ü", "cafe-u"],
    ["!!!", "produk"],
  ])("%s → %s", (input, slug) => {
    expect(slugify(input)).toBe(slug);
  });
  it("caps the length at 60", () => {
    expect(slugify("a".repeat(80))).toHaveLength(60);
  });
});

describe("uniqueSlug", () => {
  it("appends -2, -3 until free", async () => {
    const taken = new Set(["kaos", "kaos-2"]);
    expect(await uniqueSlug(async (s) => taken.has(s), "kaos")).toBe("kaos-3");
    expect(await uniqueSlug(async () => false, "kaos")).toBe("kaos");
  });
});
