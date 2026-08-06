import { describe, it, expect } from "vitest";
import { isUnlockAllowed } from "@/lib/utils/lead-unlock";

describe("isUnlockAllowed", () => {
  it("blocks the unlock until the email is captured", () => {
    expect(
      isUnlockAllowed({
        emailCaptured: false,
        requireFollow: false,
        followVerified: false,
      })
    ).toBe(false);
    // A verified follow is not enough on its own — the email is the gate.
    expect(
      isUnlockAllowed({
        emailCaptured: false,
        requireFollow: true,
        followVerified: true,
      })
    ).toBe(false);
  });

  it("unlocks on capture when no follow is required", () => {
    expect(
      isUnlockAllowed({
        emailCaptured: true,
        requireFollow: false,
        followVerified: false,
      })
    ).toBe(true);
  });

  it("requires a verified follow when the campaign gates on follow", () => {
    expect(
      isUnlockAllowed({
        emailCaptured: true,
        requireFollow: true,
        followVerified: false,
      })
    ).toBe(false);
    expect(
      isUnlockAllowed({
        emailCaptured: true,
        requireFollow: true,
        followVerified: true,
      })
    ).toBe(true);
  });
});
