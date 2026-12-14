import { toPrefixQuery } from "../search.js";

describe("toPrefixQuery", () => {
  it("turns words into prefix terms", () => {
    expect(toPrefixQuery("Kaos Polos")).toBe("kaos:* & polos:*");
    expect(toPrefixQuery("Kaos  kaki-anak")).toBe("kaos:* & kaki:* & anak:*");
  });

  it("drops tsquery syntax", () => {
    expect(toPrefixQuery("kaos & | ! ':*")).toBe("kaos:*");
    expect(toPrefixQuery("(kaos) <-> polos")).toBe("kaos:* & polos:*");
  });

  it.each(["-", "", "🙂", "& | !", "   "])("nothing left in %j gives null", (raw) => {
    expect(toPrefixQuery(raw)).toBeNull();
  });

  it("keeps at most 8 words", () => {
    const long = Array.from({ length: 20 }, (_, i) => `kata${i}`).join(" ");
    expect(toPrefixQuery(long)?.split(" & ")).toHaveLength(8);
  });

  it("keeps letters beyond ASCII", () => {
    expect(toPrefixQuery("Café Müller")).toBe("café:* & müller:*");
  });
});
