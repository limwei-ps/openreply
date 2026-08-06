import { describe, it, expect } from "vitest";
import { parseCsv, instagramShortcode, toCsv } from "../lib/utils/csv";

describe("parseCsv", () => {
  it("parses a simple file keyed by lowercased headers", () => {
    const rows = parseCsv("post,keywords,dm_message\nabc,LINK,Hello");
    expect(rows).toEqual([
      { post: "abc", keywords: "LINK", dm_message: "Hello" },
    ]);
  });

  it("keeps commas inside quoted fields", () => {
    const rows = parseCsv('post,keywords\nabc,"LINK,SHOP,BUY"');
    expect(rows[0].keywords).toBe("LINK,SHOP,BUY");
  });

  it("handles escaped quotes and newlines inside quotes", () => {
    const rows = parseCsv('post,dm_message\nabc,"Say ""hi""\nand bye"');
    expect(rows[0].dm_message).toBe('Say "hi"\nand bye');
  });

  it("skips blank lines and trims cells", () => {
    const rows = parseCsv("post,keywords\n\n  abc  , LINK \n");
    expect(rows).toEqual([{ post: "abc", keywords: "LINK" }]);
  });

  it("returns an empty array for empty input", () => {
    expect(parseCsv("")).toEqual([]);
  });

  it("tolerates CRLF line endings", () => {
    const rows = parseCsv("post,keywords\r\nabc,LINK\r\n");
    expect(rows[0]).toEqual({ post: "abc", keywords: "LINK" });
  });
});

describe("instagramShortcode", () => {
  it("extracts the shortcode from reel and post URLs", () => {
    expect(instagramShortcode("https://instagram.com/reel/ABC123")).toBe("ABC123");
    expect(instagramShortcode("https://www.instagram.com/p/xyz_9/")).toBe("xyz_9");
    expect(instagramShortcode("https://instagram.com/reels/QQ-1/?x=1")).toBe("QQ-1");
  });

  it("returns null for non-post values", () => {
    expect(instagramShortcode("12345")).toBeNull();
    expect(instagramShortcode("https://example.com/foo")).toBeNull();
  });
});

describe("toCsv", () => {
  it("builds a header from the union of keys and serializes rows", () => {
    const csv = toCsv([
      { name: "Alice", age: 30 },
      { name: "Bob", age: 25 },
    ]);
    expect(csv).toBe("name,age\nAlice,30\nBob,25");
  });

  it("uses an explicit column list for header and order, filling missing keys blank", () => {
    const csv = toCsv([{ b: "2", a: "1" }, { a: "3" }], ["a", "b"]);
    expect(csv).toBe("a,b\n1,2\n3,");
  });

  it("quotes fields containing a comma", () => {
    expect(toCsv([{ keywords: "LINK,SHOP,BUY" }])).toBe(
      'keywords\n"LINK,SHOP,BUY"'
    );
  });

  it("quotes and escapes fields containing double quotes", () => {
    expect(toCsv([{ note: 'Say "hi"' }])).toBe('note\n"Say ""hi"""');
  });

  it("quotes fields containing a newline", () => {
    expect(toCsv([{ note: "line1\nline2" }])).toBe('note\n"line1\nline2"');
  });

  it("does not quote fields without commas, quotes, or newlines", () => {
    expect(toCsv([{ email: "foo@bar.com" }])).toBe("email\nfoo@bar.com");
  });

  it("neutralizes formula-injection cells beginning with = + - or @", () => {
    // A leading =/+/-/@ is prefixed with a single quote so spreadsheets show
    // the value literally instead of evaluating it as a formula.
    expect(toCsv([{ v: "=1+2" }])).toBe("v\n'=1+2");
    expect(toCsv([{ v: "+1" }])).toBe("v\n'+1");
    expect(toCsv([{ v: "-1" }])).toBe("v\n'-1");
    expect(toCsv([{ v: "@SUM(A1)" }])).toBe("v\n'@SUM(A1)");
  });

  it("still RFC-4180 quotes a neutralized cell that also needs quoting", () => {
    // The single-quote prefix happens before quoting, so an embedded comma
    // still forces the field to be wrapped in double quotes.
    expect(toCsv([{ v: "=HYPERLINK(1,2)" }])).toBe('v\n"\'=HYPERLINK(1,2)"');
  });

  it("leaves a safe leading character untouched", () => {
    expect(toCsv([{ v: "hello@x.com" }])).toBe("v\nhello@x.com");
  });

  it("renders null and undefined cells as empty fields", () => {
    expect(toCsv([{ a: null, b: undefined }])).toBe("a,b\n,");
  });

  it("formats Date cells as ISO strings", () => {
    const date = new Date("2026-01-15T10:00:00.000Z");
    expect(toCsv([{ createdAt: date }])).toBe(
      "createdAt\n2026-01-15T10:00:00.000Z"
    );
  });

  it("returns an empty string for an empty array with no column list", () => {
    expect(toCsv([])).toBe("");
  });

  it("returns a header-only row for an empty array with an explicit column list", () => {
    expect(toCsv([], ["a", "b"])).toBe("a,b");
  });
});
