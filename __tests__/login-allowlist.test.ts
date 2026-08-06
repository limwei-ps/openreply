import { describe, expect, it } from "vitest";
import {
  isLoginEmailAllowed,
  parseLoginAllowlist,
} from "../lib/utils/login-allowlist";

describe("login allowlist", () => {
  it("allows any email when the allowlist is unset/empty (upstream open sign-in)", () => {
    expect(isLoginEmailAllowed("anyone@example.com", undefined)).toBe(true);
    expect(isLoginEmailAllowed("anyone@example.com", "")).toBe(true);
    expect(isLoginEmailAllowed("anyone@example.com", "  ,  ,")).toBe(true);
  });

  it("allows only allowlisted addresses, case- and whitespace-insensitively", () => {
    const list = "Owner@Example.com, second@team.io";
    expect(isLoginEmailAllowed("owner@example.com", list)).toBe(true);
    expect(isLoginEmailAllowed("  OWNER@EXAMPLE.COM ", list)).toBe(true);
    expect(isLoginEmailAllowed("second@team.io", list)).toBe(true);
  });

  it("blocks a non-allowlisted address so no Resend send is triggered", () => {
    const list = "owner@example.com";
    expect(isLoginEmailAllowed("attacker@evil.com", list)).toBe(false);
    expect(isLoginEmailAllowed(null, list)).toBe(false);
    expect(isLoginEmailAllowed(undefined, list)).toBe(false);
  });

  it("parses a comma-separated list into normalized, de-blanked entries", () => {
    expect(parseLoginAllowlist(" A@b.com , c@D.com ,, ")).toEqual([
      "a@b.com",
      "c@d.com",
    ]);
    expect(parseLoginAllowlist(null)).toEqual([]);
    expect(parseLoginAllowlist(undefined)).toEqual([]);
  });
});
