import { CSV_BOM, csvCell, csvRow } from "../csv.js";

describe("the CSV writer", () => {
  it.each(["=", "+", "-", "@", "\t", "\r"])("defuses a text cell starting with %j", (lead) => {
    expect(csvCell(`${lead}x`).replace(/^"/, "").startsWith(`'${lead}x`)).toBe(true);
  });

  it("leaves numbers as plain numbers, negative ones too", () => {
    expect(csvRow([0, 1500, -1500])).toBe("0,1500,-1500\r\n");
  });

  it("quotes commas, quotes and new lines, and writes null as empty", () => {
    expect(csvRow(['a,"b"', "c\nd", null, "e"])).toBe('"a,""b""","c\nd",,e\r\n');
  });

  it("quotes a semicolon, the list separator of many Indonesian spreadsheets", () => {
    expect(csvRow(["x;=1+1", "y"])).toBe('"x;=1+1",y\r\n');
  });

  it("has a UTF-8 byte order mark", () => {
    expect([...Buffer.from(CSV_BOM, "utf8")]).toEqual([0xef, 0xbb, 0xbf]);
  });
});
