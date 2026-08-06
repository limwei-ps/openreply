import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockGetContext, mockCanManage } = vi.hoisted(() => ({
  mockPrisma: {
    lead: {
      findMany: vi.fn(),
    },
  },
  mockGetContext: vi.fn(),
  mockCanManage: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: mockGetContext,
  canManageWorkspace: mockCanManage,
}));

import { GET } from "@/app/api/leads/export/route";

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.lead.findMany.mockResolvedValue([]);
  mockCanManage.mockReturnValue(true);
});

describe("GET /api/leads/export", () => {
  it("401s when there is no workspace context", async () => {
    mockGetContext.mockResolvedValue(null);

    const res = await GET();

    expect(res.status).toBe(401);
    expect(mockPrisma.lead.findMany).not.toHaveBeenCalled();
  });

  it("403s a member who cannot manage the workspace (PII gate)", async () => {
    mockGetContext.mockResolvedValue({ workspaceId: "ws_1", role: "MEMBER" });
    mockCanManage.mockReturnValue(false);

    const res = await GET();

    expect(res.status).toBe(403);
    expect(mockCanManage).toHaveBeenCalledWith("MEMBER");
    // Never touches the database once the role check fails.
    expect(mockPrisma.lead.findMany).not.toHaveBeenCalled();
  });

  it("scopes to the workspace and exports only leads that captured an email", async () => {
    mockGetContext.mockResolvedValue({ workspaceId: "ws_1", role: "ADMIN" });
    mockPrisma.lead.findMany.mockResolvedValue([
      {
        email: "lead@example.com",
        igUsername: "commenter_user",
        igUserId: "ig_user_1",
        state: "CAPTURED",
        capturedAt: new Date("2026-05-02T00:00:00.000Z"),
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        automation: { keywords: ["LINK", "PRICE"] },
      },
    ]);

    const res = await GET();

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    // Workspace-scoped, email-only filter, with a stable secondary sort.
    expect(mockPrisma.lead.findMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws_1", email: { not: null } },
      orderBy: [{ capturedAt: "desc" }, { createdAt: "desc" }],
      include: { automation: { select: { keywords: true } } },
    });

    const body = await res.text();
    const lines = body.split("\n");
    expect(lines[0]).toBe(
      "email,igUsername,igUserId,keyword,state,capturedAt,createdAt"
    );
    expect(lines[1]).toContain("lead@example.com");
    expect(lines[1]).toContain("commenter_user");
    // The comma-joined keyword list is RFC-4180 quoted.
    expect(lines[1]).toContain('"LINK, PRICE"');
  });
});
