/**
 * Email Matcher — Unit Tests
 */

import { describe, it, expect } from "vitest";
import { validateEmail } from "../lib/utils/email-matcher";

describe("validateEmail — valid emails", () => {
  it("accepts a simple email", () => {
    expect(validateEmail("foo@bar.com")).toBe("foo@bar.com");
  });

  it("trims surrounding whitespace", () => {
    expect(validateEmail("  foo@bar.com  ")).toBe("foo@bar.com");
  });

  it("lowercases mixed-case input", () => {
    expect(validateEmail("Foo.Bar@Example.COM")).toBe("foo.bar@example.com");
  });

  it("accepts dots, plus tags, and hyphens in the local part", () => {
    expect(validateEmail("first.last+tag@my-domain.co.uk")).toBe(
      "first.last+tag@my-domain.co.uk"
    );
  });

  it("accepts a subdomain", () => {
    expect(validateEmail("user@mail.example.com")).toBe(
      "user@mail.example.com"
    );
  });
});

describe("validateEmail — rejects non-email text", () => {
  it("rejects an empty string", () => {
    expect(validateEmail("")).toBeNull();
  });

  it("rejects whitespace-only text", () => {
    expect(validateEmail("   ")).toBeNull();
  });

  it("rejects a multi-word sentence, even one containing an email", () => {
    expect(validateEmail("my email is foo@bar.com")).toBeNull();
  });

  it("rejects a plain sentence", () => {
    expect(validateEmail("sure, sign me up")).toBeNull();
  });

  it("rejects a bare URL", () => {
    expect(validateEmail("https://example.com")).toBeNull();
  });

  it("rejects a URL containing an @", () => {
    expect(validateEmail("http://foo@bar.com")).toBeNull();
  });

  it("rejects text with no @", () => {
    expect(validateEmail("foobar.com")).toBeNull();
  });

  it("rejects an @ with no domain", () => {
    expect(validateEmail("foo@")).toBeNull();
  });

  it("rejects an @ with no local part", () => {
    expect(validateEmail("@bar.com")).toBeNull();
  });

  it("rejects a domain with no TLD", () => {
    expect(validateEmail("foo@localhost")).toBeNull();
  });

  it("rejects consecutive dots in the local part", () => {
    expect(validateEmail("foo..bar@example.com")).toBeNull();
  });

  it("rejects a leading dot in the local part", () => {
    expect(validateEmail(".foo@example.com")).toBeNull();
  });
});
