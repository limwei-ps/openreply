import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSet } = vi.hoisted(() => ({ mockSet: vi.fn() }));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ set: mockSet }),
}));

import { shouldRecordClick } from "../lib/tracking/click-throttle";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("shouldRecordClick", () => {
  it("records the first click in a window (SET NX succeeds)", async () => {
    mockSet.mockResolvedValue("OK");

    expect(await shouldRecordClick("link_1", "iphash_1")).toBe(true);
    expect(mockSet).toHaveBeenCalledWith(
      "clickdedup:link_1:iphash_1",
      "1",
      "EX",
      60,
      "NX"
    );
  });

  it("throttles a repeat click within the window (SET NX returns null)", async () => {
    mockSet.mockResolvedValue(null);
    expect(await shouldRecordClick("link_1", "iphash_1")).toBe(false);
  });

  it("fails open (records) when there is no IP to key on", async () => {
    expect(await shouldRecordClick("link_1", null)).toBe(true);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("fails open (records) when Redis errors", async () => {
    mockSet.mockRejectedValue(new Error("redis down"));
    expect(await shouldRecordClick("link_1", "iphash_1")).toBe(true);
  });
});
