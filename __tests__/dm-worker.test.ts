import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockPrisma,
  mockSendPrivateReply,
  mockSendPrivateReplyWithLinkButton,
  mockSendPrivateReplyWithButton,
  mockGetUserFollowStatus,
  mockSendDirectMessageWithButton,
  mockSendDirectMessage,
  mockSendDirectMessageWithLinkButton,
  mockDecryptToken,
  mockMatchKeywords,
  mockReserveDMSlot,
  mockQueueAdd,
  mockReserveWorkspaceDMSend,
  mockReleaseWorkspaceDMReservation,
} = vi.hoisted(() => ({
  mockPrisma: {
    automation: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    dmLog: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    lead: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    instagramAccount: {
      findUnique: vi.fn(),
    },
    operationalEvent: {
      create: vi.fn(),
    },
  },
  mockSendPrivateReply: vi.fn(),
  mockSendPrivateReplyWithLinkButton: vi.fn(),
  mockSendPrivateReplyWithButton: vi.fn(),
  mockGetUserFollowStatus: vi.fn(),
  mockSendDirectMessageWithButton: vi.fn(),
  mockSendDirectMessage: vi.fn(),
  mockSendDirectMessageWithLinkButton: vi.fn(),
  mockDecryptToken: vi.fn(),
  mockMatchKeywords: vi.fn(),
  mockReserveDMSlot: vi.fn(),
  mockQueueAdd: vi.fn(),
  mockReserveWorkspaceDMSend: vi.fn(),
  mockReleaseWorkspaceDMReservation: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/meta/client", () => ({
  sendPrivateReply: mockSendPrivateReply,
  sendPrivateReplyWithLinkButton: mockSendPrivateReplyWithLinkButton,
  sendPrivateReplyWithButton: mockSendPrivateReplyWithButton,
  getUserFollowStatus: mockGetUserFollowStatus,
  sendDirectMessageWithButton: mockSendDirectMessageWithButton,
  sendDirectMessage: mockSendDirectMessage,
  sendDirectMessageWithLinkButton: mockSendDirectMessageWithLinkButton,
  sendCommentReply: vi.fn(),
  MetaApiError: class MetaApiError extends Error {
    code: number;
    constructor(
      code: number,
      _subcode: number | undefined,
      _fbTraceId: string | undefined,
      message: string
    ) {
      super(message);
      this.code = code;
      this.name = "MetaApiError";
    }
  },
  TokenExpiredError: class TokenExpiredError extends Error {
    name = "TokenExpiredError";
  },
  RateLimitError: class RateLimitError extends Error {
    name = "RateLimitError";
  },
}));

vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: mockDecryptToken,
}));

vi.mock("@/lib/utils/keyword-matcher", () => ({
  matchKeywords: mockMatchKeywords,
}));

vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: mockReserveDMSlot,
}));

vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: mockReserveWorkspaceDMSend,
  releaseWorkspaceDMReservation: mockReleaseWorkspaceDMReservation,
}));

vi.mock("@/lib/ops/worker-health", () => ({
  recordWorkerAlert: vi.fn(),
}));

vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({
    add: mockQueueAdd,
  }),
  getRedisConnection: vi.fn(),
  POSTBACK_JOB_NAME: "process-postback",
  FOLLOWUP_JOB_NAME: "process-followup",
  MESSAGE_JOB_NAME: "process-message",
}));

vi.mock("bullmq", () => {
  function MockWorker(_name: string, processor: unknown) {
    (global as Record<string, unknown>).__dmWorkerProcessor = processor;
    return {
      on: vi.fn(),
      close: vi.fn(),
    };
  }
  return {
    Worker: MockWorker,
  };
});

import { createDMWorker } from "../lib/queue/dm-worker";

const usagePeriodStart = new Date("2026-05-01T00:00:00.000Z");

const mockAutomation = {
  id: "auto_789",
  workspaceId: "workspace_123",
  instagramAccountId: "ig_account_row_1",
  postId: "media_101",
  keywords: ["LINK", "PRICE"],
  dmMessage: "Hey {username}! Here is the link: https://example.com",
  isActive: true,
  wholeWordMatch: true,
  matchAnyPost: false,
  matchAnyWord: false,
  openingDmEnabled: false,
  openingDmMessage: null,
  openingDmButtonLabel: null,
  linkButtonLabel: null,
  publicReplyEnabled: false,
  publicReplyMessage: null,
  publicReplyMessages: [],
  instagramAccount: {
    id: "ig_account_row_1",
    instagramId: "ig_456",
    accessToken: "encrypted_token_abc",
  },
  workspace: {
    id: "workspace_123",
  },
  trackedLinks: [],
};

const mockJobData = {
  instagramAccountId: "ig_456",
  commentId: "comment_555",
  commentText: "I want the LINK!",
  commenterId: "commenter_999",
  commenterName: "commenter_user",
  mediaId: "media_101",
};

function getProcessor(): (job: {
  name?: string;
  data: typeof mockJobData | Record<string, unknown>;
  id: string;
  attemptsMade: number;
}) => Promise<void> {
  createDMWorker();
  return (global as Record<string, unknown>).__dmWorkerProcessor as (job: {
    name?: string;
    data: typeof mockJobData | Record<string, unknown>;
    id: string;
    attemptsMade: number;
  }) => Promise<void>;
}

function createMockJob(data = mockJobData) {
  return {
    data,
    id: "job_001",
    attemptsMade: 0,
  };
}

function createMockPostbackJob(
  data: Record<string, unknown> = {
    instagramAccountId: "ig_456",
    userId: "commenter_999",
    payload: "reveal:auto_789",
  }
) {
  return {
    name: "process-postback",
    data,
    id: "postback_job_001",
    attemptsMade: 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();

  mockPrisma.automation.findMany.mockResolvedValue([mockAutomation]);
  mockPrisma.automation.findFirst.mockResolvedValue(null);
  mockPrisma.dmLog.findUnique.mockResolvedValue(null);
  mockPrisma.dmLog.create.mockResolvedValue({});
  // Two different lookups share findFirst: the cross-campaign private-reply
  // check (keyed on status SENT) and the postback's name lookup. Only the
  // latter should resolve by default, or every comment would look like a
  // duplicate of an already-answered one.
  mockPrisma.dmLog.findFirst.mockImplementation(
    async (args: { where?: { status?: string } } = {}) =>
      args.where?.status === "SENT" ? null : { commenterName: "commenter_user" }
  );
  mockPrisma.dmLog.upsert.mockResolvedValue({});
  mockPrisma.dmLog.update.mockResolvedValue({});
  // Email-capture defaults: no lead in flight, and transitions are no-ops so
  // the existing (non-capture) tests are untouched.
  mockPrisma.lead.findFirst.mockResolvedValue(null);
  mockPrisma.lead.findUnique.mockResolvedValue(null);
  mockPrisma.lead.upsert.mockResolvedValue({});
  mockPrisma.lead.update.mockResolvedValue({});
  mockPrisma.lead.updateMany.mockResolvedValue({ count: 0 });
  mockPrisma.instagramAccount.findUnique.mockResolvedValue({
    workspaceId: "workspace_123",
  });
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockDecryptToken.mockReturnValue("decrypted_token");
  mockMatchKeywords.mockReturnValue({ matched: true, matchedKeyword: "LINK" });
  mockReserveWorkspaceDMSend.mockResolvedValue({
    allowed: true,
    reserved: true,
    remaining: 100,
    limit: 2000,
    periodStart: usagePeriodStart,
  });
  mockReserveDMSlot.mockResolvedValue({
    allowed: true,
    currentCount: 11,
    remainingDMs: 179,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  });
  mockReleaseWorkspaceDMReservation.mockResolvedValue({ count: 1 });
  mockSendPrivateReply.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_001",
  });
  mockSendPrivateReplyWithLinkButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_002",
  });
  mockSendPrivateReplyWithButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_003",
  });
  mockSendDirectMessageWithButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_004",
  });
  mockSendDirectMessage.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_005",
  });
  mockSendDirectMessageWithLinkButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_006",
  });
  mockGetUserFollowStatus.mockResolvedValue(true);
});

describe("DM Worker — Full Pipeline", () => {
  it("should send a private reply for a matching comment", async () => {
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith({
      where: {
        OR: [{ postId: "media_101" }, { matchAnyPost: true }],
        isActive: true,
        instagramAccount: { instagramId: "ig_456" },
      },
      include: {
        instagramAccount: true,
        workspace: true,
        trackedLinks: {
          select: {
            slug: true,
            label: true,
            destinationUrl: true,
          },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "asc" },
    });
    expect(mockMatchKeywords).toHaveBeenCalledWith(
      "I want the LINK!",
      ["LINK", "PRICE"],
      true
    );
    expect(mockReserveWorkspaceDMSend).toHaveBeenCalledWith("workspace_123");
    expect(mockReserveDMSlot).toHaveBeenCalledWith("ig_456", 0);
    expect(mockDecryptToken).toHaveBeenCalledWith("encrypted_token_abc");
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "comment_555",
        },
      },
      data: expect.objectContaining({ status: "SENT" }),
    });
  });

  it("should skip when no automations match the media", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.upsert).not.toHaveBeenCalled();
  });

  it("should skip when keywords do not match", async () => {
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should skip duplicate comments already sent", async () => {
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_log",
      status: "SENT",
    });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should skip when monthly plan limit is reached", async () => {
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 100,
      periodStart: usagePeriodStart,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReserveDMSlot).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_PLAN_LIMIT" }),
      })
    );
  });

  it("should requeue and release monthly usage when rate limited", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 190,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: 1800000,
      shouldSkip: false,
      reserved: false,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-comment",
      expect.objectContaining({
        commentId: "comment_555",
        requeueAttempt: 1,
      }),
      expect.objectContaining({
        delay: 1800000,
        jobId: "comment_ig_456_comment_555_retry_1",
      })
    );
  });

  it("should skip with SKIPPED_RATE_LIMIT after max requeue attempts", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 190,
      remainingDMs: 0,
      shouldRequeue: false,
      requeueDelayMs: 0,
      shouldSkip: true,
      reserved: false,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_RATE_LIMIT" }),
      })
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should log FAILED, release usage, and re-throw when private reply sending fails", async () => {
    const error = new Error("API Error");
    mockSendPrivateReply.mockRejectedValue(error);

    const processor = getProcessor();

    await expect(processor(createMockJob())).rejects.toThrow("API Error");
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "comment_555",
        },
      },
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: "API Error",
      }),
    });
  });

  it("should handle missing access token", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        instagramAccount: {
          ...mockAutomation.instagramAccount,
          accessToken: null,
        },
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        }),
      })
    );
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should use 'there' when commenter name is not available", async () => {
    const processor = getProcessor();
    const jobDataWithoutName = {
      instagramAccountId: mockJobData.instagramAccountId,
      commentId: mockJobData.commentId,
      commentText: mockJobData.commentText,
      commenterId: mockJobData.commenterId,
      mediaId: mockJobData.mediaId,
    };

    await processor(createMockJob(jobDataWithoutName as typeof mockJobData));

    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey there! Here is the link: https://example.com"
    );
  });

  it("should deliver tracked links as web_url buttons (one or two)", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Here is the offer: {link}",
        linkButtonLabel: "Get offer",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
          {
            slug: "def456",
            label: "Book a call",
            destinationUrl: "https://example.com/book",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Primary button title comes from linkButtonLabel; the second from its
    // own stored label. Both point at their tracked /r/<slug> URLs.
    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the offer:",
      [
        { title: "Get offer", url: "http://localhost:3000/r/abc123" },
        { title: "Book a call", url: "http://localhost:3000/r/def456" },
      ]
    );
  });

  it("should send a follow-gate prompt when a non-follower comments", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false); // not following yet
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        requireFollow: true,
        followPromptMessage: "Follow me first {username}, then tap 👇",
        followPromptButtonLabel: "I'm following ✅",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // The follow prompt goes out with a `followcheck:` postback button; the
    // link is NOT delivered yet.
    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Follow me first commenter_user, then tap 👇",
      "I'm following ✅",
      "followcheck:auto_789"
    );
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should skip the prompt and send the link when the commenter already follows", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true); // already following
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        requireFollow: true,
        followPromptMessage: "Follow me first, then tap 👇",
        followPromptButtonLabel: "I'm following ✅",
        dmMessage: "Hey {username}! Here is the offer: {link}",
        linkButtonLabel: "Get offer",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Confirmed follower: no prompt, link delivered right away.
    expect(mockSendPrivateReplyWithButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the offer:",
      [{ title: "Get offer", url: "http://localhost:3000/r/abc123" }]
    );
  });

  it("should send the opening DM first (routing to the follow check) when both opening DM and follow-gate are on", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        openingDmEnabled: true,
        openingDmMessage: "Hey {username}, welcome!",
        openingDmButtonLabel: "Get the link",
        requireFollow: true,
        followPromptButtonLabel: "I'm following ✅",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Opening DM goes out first; its button routes into the follow check.
    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user, welcome!",
      "Get the link",
      "followcheck:auto_789"
    );
    // Follow status is verified on the tap, not at comment time.
    expect(mockGetUserFollowStatus).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
  });

  it("should deliver the next DM from a read fallback when no button tap has sent it yet", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockPrisma.dmLog.findUnique).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "reveal:commenter_999",
        },
      },
    });
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });

  it("should not deliver a read fallback when the button tap already sent the reveal", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_reveal",
      status: "SENT",
    });

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should not let a read fallback bypass the follow gate", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      requireFollow: true,
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(false); // still not following

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    // Non-follower on a read fallback: no link, and no re-prompt spam either.
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should deliver a follow-gated read fallback once the user follows", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      requireFollow: true,
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(true);

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });

  it("should not log a failure when a read fallback hits a closed messaging window", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });
    mockSendDirectMessage.mockRejectedValue(
      new Error("This message is sent outside of allowed window.")
    );

    const processor = getProcessor();
    // The window cannot reopen on its own, so this must not throw (no retries)
    // and must not leave a FAILED row the user can do nothing about.
    await expect(
      processor(
        createMockPostbackJob({
          instagramAccountId: "ig_456",
          userId: "commenter_999",
          payload: "reveal:auto_789",
          fallback: true,
        })
      )
    ).resolves.toBeUndefined();

    expect(mockPrisma.dmLog.upsert).not.toHaveBeenCalled();
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalled();
  });

  it("should still log a failure for a real button tap that fails", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });
    mockSendDirectMessage.mockRejectedValue(new Error("boom"));

    const processor = getProcessor();
    await expect(
      processor(
        createMockPostbackJob({
          instagramAccountId: "ig_456",
          userId: "commenter_999",
          payload: "reveal:auto_789",
        })
      )
    ).rejects.toThrow("boom");

    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ status: "FAILED" }),
      })
    );
  });
});

describe("DM Worker — one private reply per comment", () => {
  it("should skip a campaign when another already used the comment's private reply", async () => {
    mockPrisma.dmLog.findFirst.mockImplementation(
      async (args: { where?: { status?: string } } = {}) =>
        args.where?.status === "SENT"
          ? { automation: { name: "openreply 1" } }
          : { commenterName: "commenter_user" }
    );

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "SKIPPED_DEDUP",
          errorMessage: expect.stringContaining("openreply 1"),
        }),
      })
    );
  });

  it("should not fall back to a plain-text private reply when the window is the problem", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        trackedLinks: [
          { slug: "abc123", label: null, destinationUrl: "https://example.com" },
        ],
      },
    ]);
    mockSendPrivateReplyWithLinkButton.mockRejectedValue(
      new Error("The comment is invalid for a private reply")
    );

    const processor = getProcessor();
    await expect(processor(createMockJob())).rejects.toThrow(
      "The comment is invalid for a private reply"
    );

    // A text retry on the same comment would fail identically and overwrite the
    // real reason, so it must not be attempted.
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "FAILED",
          errorMessage: "The comment is invalid for a private reply",
        }),
      })
    );
  });

  it("should still fall back to plain text when the button template itself is rejected", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        trackedLinks: [
          { slug: "abc123", label: null, destinationUrl: "https://example.com" },
        ],
      },
    ]);
    mockSendPrivateReplyWithLinkButton.mockRejectedValue(
      new Error("Unsupported message template")
    );

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReply).toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT" }),
      })
    );
  });
});

describe("DM Worker — DM keyword trigger", () => {
  const dmTriggerAutomation = {
    ...mockAutomation,
    dmTriggerEnabled: true,
    requireFollow: false,
    followPromptMessage: null,
    followPromptButtonLabel: null,
  };

  function createMockMessageJob(data: Record<string, unknown> = {}) {
    return {
      name: "process-message",
      data: {
        instagramAccountId: "ig_456",
        messageId: "mid_abc",
        messageText: "can I get the LINK?",
        senderId: "commenter_999",
        ...data,
      },
      id: "message_job_001",
      attemptsMade: 0,
    };
  }

  beforeEach(() => {
    mockPrisma.automation.findMany.mockResolvedValue([dmTriggerAutomation]);
  });

  it("should reply to a DM whose text matches the campaign keywords", async () => {
    const processor = getProcessor();
    await processor(createMockMessageJob());

    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          dmTriggerEnabled: true,
          isActive: true,
        }),
      })
    );
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    // Never a private reply — there is no comment to reply to.
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should not reply when the DM text matches no keyword", async () => {
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });

    const processor = getProcessor();
    await processor(createMockMessageJob({ messageText: "hello there" }));

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("should log the reply against the inbound message id for dedup", async () => {
    const processor = getProcessor();
    await processor(createMockMessageJob());

    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          automationId_commentId: {
            automationId: "auto_789",
            commentId: "dm:mid_abc",
          },
        },
        create: expect.objectContaining({
          commenterId: "commenter_999",
          commentText: "can I get the LINK?",
          matchedKeyword: "LINK",
          status: "SENT",
        }),
      })
    );
  });

  it("should not re-send when this message was already answered", async () => {
    mockPrisma.dmLog.findUnique.mockResolvedValue({ status: "SENT" });

    const processor = getProcessor();
    await processor(createMockMessageJob());

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should send the link as buttons when the campaign has tracked links", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...dmTriggerAutomation,
        linkButtonLabel: "Get it",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Get it",
            destinationUrl: "https://example.com/offer",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockMessageJob());

    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalled();
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });

  it("should send the follow prompt instead of the link to a non-follower", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...dmTriggerAutomation, requireFollow: true },
    ]);
    mockGetUserFollowStatus.mockResolvedValue(false);

    const processor = getProcessor();
    await processor(createMockMessageJob());

    expect(mockSendDirectMessageWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      expect.any(String),
      "I'm following ✅",
      "followcheck:auto_789"
    );
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });

  // First contact, so the gate is fail-closed like processComment: an
  // unverifiable status must not hand out the link.
  it("should send the follow prompt when follow status cannot be verified", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...dmTriggerAutomation, requireFollow: true },
    ]);
    mockGetUserFollowStatus.mockResolvedValue(null);

    const processor = getProcessor();
    await processor(createMockMessageJob());

    expect(mockSendDirectMessageWithButton).toHaveBeenCalled();
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });

  it("should skip and log when the workspace is over its monthly limit", async () => {
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 2000,
      periodStart: usagePeriodStart,
    });

    const processor = getProcessor();
    await processor(createMockMessageJob());

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ status: "SKIPPED_PLAN_LIMIT" }),
      })
    );
  });

  it("should release the usage reservation and rethrow when the send fails", async () => {
    mockSendDirectMessage.mockRejectedValue(new Error("Meta is down"));

    const processor = getProcessor();
    await expect(processor(createMockMessageJob())).rejects.toThrow(
      "Meta is down"
    );

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ status: "FAILED" }),
      })
    );
  });
});

describe("DM Worker — in-DM email capture", () => {
  const captureAutomation = {
    ...mockAutomation,
    captureEmailEnabled: true,
    emailPromptMessage: "drop your email {username} and i'll send it over",
    emailInvalidMessage: "that's not an email — send just the address",
    postCaptureMessage: null,
    requireFollow: false,
    trackedLinks: [],
  };

  function createCaptureMessageJob(data: Record<string, unknown> = {}) {
    return {
      name: "process-message",
      data: {
        instagramAccountId: "ig_456",
        messageId: "mid_cap",
        messageText: "me@example.com",
        senderId: "commenter_999",
        ...data,
      },
      id: "capture_job_001",
      attemptsMade: 0,
    };
  }

  it("starts capture: sends the prompt as the private reply and opens a lead", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([captureAutomation]);

    const processor = getProcessor();
    await processor(createMockJob());

    // The one private reply is the email prompt; the link is NOT delivered yet.
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "drop your email commenter_user and i'll send it over"
    );
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    expect(mockPrisma.lead.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          automationId_igUserId: {
            automationId: "auto_789",
            igUserId: "commenter_999",
          },
        },
        create: expect.objectContaining({
          state: "AWAITING_EMAIL",
          igUserId: "commenter_999",
          igUsername: "commenter_user",
        }),
      })
    );
  });

  it("captures a valid email reply and delivers the reveal (no follow required)", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 0,
      updatedAt: new Date(),
      automation: captureAutomation,
    });
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "me@example.com" }));

    // Atomic capture transition, guarded on the awaiting state.
    expect(mockPrisma.lead.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "lead_1", state: "AWAITING_EMAIL" },
        data: expect.objectContaining({
          email: "me@example.com",
          state: "CAPTURED",
        }),
      })
    );
    // Reveal delivered as a direct message (no tracked links → plain DM).
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    // The interception never touches the keyword automations.
    expect(mockPrisma.automation.findMany).not.toHaveBeenCalled();
  });

  it("sends the follow button on capture when a follow is still required", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 0,
      updatedAt: new Date(),
      automation: {
        ...captureAutomation,
        requireFollow: true,
        followPromptButtonLabel: "i'm following",
      },
    });
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });
    mockGetUserFollowStatus.mockResolvedValue(false); // not following yet

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "me@example.com" }));

    // Email captured, but the link is withheld behind a follow button.
    expect(mockSendDirectMessageWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      expect.any(String),
      "i'm following",
      "followcheck:auto_789"
    );
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });

  it("re-prompts on an invalid email while under the retry cap", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 0,
      updatedAt: new Date(),
      automation: captureAutomation,
    });
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.lead.findUnique.mockResolvedValue({ retryCount: 1 });

    const processor = getProcessor();
    await processor(
      createCaptureMessageJob({ messageText: "not an email at all" })
    );

    expect(mockPrisma.lead.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { retryCount: { increment: 1 } } })
    );
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "that's not an email — send just the address"
    );
  });

  it("stops re-prompting once the retry cap is exceeded", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 2,
      updatedAt: new Date(),
      automation: captureAutomation,
    });
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.lead.findUnique.mockResolvedValue({ retryCount: 3 });

    const processor = getProcessor();
    await processor(
      createCaptureMessageJob({ messageText: "still not an email" })
    );

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });

  it("falls through to keyword logic when the sender has no awaiting lead", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue(null);
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, dmTriggerEnabled: true, requireFollow: false },
    ]);

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "can I get the LINK?" }));

    // Normal keyword-trigger reply path runs unchanged.
    expect(mockPrisma.automation.findMany).toHaveBeenCalled();
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });

  // (b) requireFollow=true but already following at capture → deliver now.
  it("delivers immediately on capture when a required follow is already satisfied", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 0,
      updatedAt: new Date(),
      automation: {
        ...captureAutomation,
        requireFollow: true,
        followPromptButtonLabel: "i'm following",
      },
    });
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });
    mockGetUserFollowStatus.mockResolvedValue(true); // already following

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "me@example.com" }));

    // Follow already satisfied → reveal delivered directly, no follow button.
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    // Plan usage is reserved for the unlock send, like every other path.
    expect(mockReserveWorkspaceDMSend).toHaveBeenCalledWith("workspace_123");
  });

  // (c) An invalid email must NOT leak into the keyword logic.
  it("does not fall through to keyword logic on an invalid email", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 0,
      updatedAt: new Date(),
      automation: captureAutomation,
    });
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.lead.findUnique.mockResolvedValue({ retryCount: 1 });

    const processor = getProcessor();
    await processor(
      createCaptureMessageJob({ messageText: "definitely not an email" })
    );

    expect(mockPrisma.automation.findMany).not.toHaveBeenCalled();
  });

  // (d) Fix #1: a CAPTURED-but-undelivered lead recovers on the next DM.
  it("recovers a CAPTURED lead whose link never delivered, on the next DM", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "CAPTURED",
      igUsername: "commenter_user",
      retryCount: 0,
      updatedAt: new Date(),
      automation: captureAutomation, // requireFollow: false
    });
    // finishUnlockDelivery claims the CAPTURED → DELIVERED transition.
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });

    const processor = getProcessor();
    // Arbitrary text — recovery must NOT re-validate it as an email.
    await processor(createCaptureMessageJob({ messageText: "hey did it send?" }));

    // Reveal is (re)delivered.
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    // The unlock is finished: CAPTURED → DELIVERED.
    expect(mockPrisma.lead.updateMany).toHaveBeenCalledWith({
      where: {
        automationId: "auto_789",
        igUserId: "commenter_999",
        state: "CAPTURED",
      },
      data: { state: "DELIVERED" },
    });
    // Never validated as an email; never falls through to keyword logic.
    expect(mockPrisma.automation.findMany).not.toHaveBeenCalled();
  });

  // (e) Fix #2: a stale AWAITING_EMAIL lead is abandoned (TTL) and falls through.
  it("abandons a stale AWAITING_EMAIL lead and falls through to keyword logic", async () => {
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000); // > 24h TTL
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 0,
      updatedAt: stale,
      automation: captureAutomation,
    });
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, dmTriggerEnabled: true, requireFollow: false },
    ]);

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "can I get the LINK?" }));

    // Stale lead does not intercept — keyword logic runs and delivers the link.
    expect(mockPrisma.automation.findMany).toHaveBeenCalled();
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    // The capture state machine is never advanced for the abandoned lead.
    expect(mockPrisma.lead.updateMany).not.toHaveBeenCalled();
  });

  // (e') Fix #2: an AWAITING_EMAIL lead over the retry cap also falls through.
  it("abandons an AWAITING_EMAIL lead past the retry cap and falls through", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      igUsername: "commenter_user",
      retryCount: 3, // at the cap → no longer actively awaiting
      updatedAt: new Date(),
      automation: captureAutomation,
    });
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, dmTriggerEnabled: true, requireFollow: false },
    ]);

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "can I get the LINK?" }));

    expect(mockPrisma.automation.findMany).toHaveBeenCalled();
    expect(mockPrisma.lead.updateMany).not.toHaveBeenCalled();
  });

  // (d') Denial-of-wallet bound: a CAPTURED lead that never follows must stop
  // driving metered follow-status checks + follow-prompt DMs once the recovery
  // cap or the TTL is hit. Each recovery nudge is counted, and past the bound
  // the lead stops intercepting and the message falls through to keyword logic.
  it("counts each recovery nudge on a follow-gated CAPTURED lead", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "CAPTURED",
      igUsername: "commenter_user",
      retryCount: 0,
      capturedAt: new Date(),
      updatedAt: new Date(),
      automation: {
        ...captureAutomation,
        requireFollow: true,
        followPromptButtonLabel: "i'm following",
      },
    });
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });
    mockGetUserFollowStatus.mockResolvedValue(false); // never follows → no delivery

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "did it send yet?" }));

    // The nudge is counted toward the recovery cap (guarded on CAPTURED).
    expect(mockPrisma.lead.updateMany).toHaveBeenCalledWith({
      where: { id: "lead_1", state: "CAPTURED" },
      data: { retryCount: { increment: 1 } },
    });
    // Link withheld behind the follow button; the reveal is not delivered.
    expect(mockSendDirectMessageWithButton).toHaveBeenCalled();
  });

  it("abandons a CAPTURED lead past the recovery cap and falls through", async () => {
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "CAPTURED",
      igUsername: "commenter_user",
      retryCount: 3, // at EMAIL_CAPTURE_MAX_RECOVERIES → no longer recoverable
      capturedAt: new Date(),
      updatedAt: new Date(),
      automation: captureAutomation,
    });
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, dmTriggerEnabled: true, requireFollow: false },
    ]);

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "can I get the LINK?" }));

    // Not recovered: no metered follow check, no capture-state transition; the
    // message falls through to the normal keyword logic instead.
    expect(mockGetUserFollowStatus).not.toHaveBeenCalled();
    expect(mockPrisma.lead.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.automation.findMany).toHaveBeenCalled();
  });

  it("abandons a stale CAPTURED lead past the TTL (anchored on capturedAt) and falls through", async () => {
    const staleCapture = new Date(Date.now() - 25 * 60 * 60 * 1000); // > 24h TTL
    mockPrisma.lead.findFirst.mockResolvedValue({
      id: "lead_1",
      state: "CAPTURED",
      igUsername: "commenter_user",
      retryCount: 0,
      capturedAt: staleCapture, // captured > 24h ago → past TTL
      updatedAt: new Date(), // recent activity must NOT keep it recoverable
      automation: captureAutomation,
    });
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, dmTriggerEnabled: true, requireFollow: false },
    ]);

    const processor = getProcessor();
    await processor(createCaptureMessageJob({ messageText: "can I get the LINK?" }));

    expect(mockPrisma.lead.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.automation.findMany).toHaveBeenCalled();
  });

  // (a) Follow-gated completion via the button tap: the followcheck postback for
  // a CAPTURED lead delivers the reveal + post-capture note and sets DELIVERED.
  it("finishes a follow-gated unlock on the followcheck tap", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...captureAutomation,
      requireFollow: true,
      postCaptureMessage: "thanks {username}, you're on the list!",
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(true); // now following
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 }); // CAPTURED claimed

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "followcheck:auto_789",
      })
    );

    // Reveal delivered as a plain DM (no tracked links).
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    // Post-capture note sent once as part of finishing the unlock.
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "thanks commenter_user, you're on the list!"
    );
    // Lead flipped CAPTURED → DELIVERED via the guarded transition.
    expect(mockPrisma.lead.updateMany).toHaveBeenCalledWith({
      where: {
        automationId: "auto_789",
        igUserId: "commenter_999",
        state: "CAPTURED",
      },
      data: { state: "DELIVERED" },
    });
  });

  // ── Re-comment regression: preserve leads that already progressed ─────────
  // A fresh comment must NOT blindly reset the lead. A CAPTURED/DELIVERED lead
  // keeps its captured email + state (and gets a best-effort re-delivery); only
  // a stale awaiting lead is re-opened; an active awaiting lead keeps progress.

  // (f) Re-comment on a CAPTURED lead: NOT reset, NOT re-prompted, link re-sent.
  it("re-comments on a CAPTURED lead: preserves it, no re-prompt, re-delivers the link", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([captureAutomation]);
    mockPrisma.lead.findUnique.mockResolvedValue({
      id: "lead_1",
      state: "CAPTURED",
      email: "me@example.com",
      retryCount: 1,
      capturedAt: new Date(),
      igUsername: "commenter_user",
      updatedAt: new Date(),
    });
    // runLeadUnlock → finishUnlockDelivery claims the CAPTURED → DELIVERED flip.
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 1 });

    const processor = getProcessor();
    await processor(createMockJob());

    // The lead is never reset (no reopen upsert, no username-only update).
    expect(mockPrisma.lead.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.lead.update).not.toHaveBeenCalled();
    // The email prompt is NOT re-sent (no private reply at all on this path).
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    // The link is best-effort re-delivered as the reveal DM (idempotent).
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });

  // (g) Re-comment on a DELIVERED lead: also NOT reset.
  it("re-comments on a DELIVERED lead: not reset, no re-prompt", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([captureAutomation]);
    mockPrisma.lead.findUnique.mockResolvedValue({
      id: "lead_1",
      state: "DELIVERED",
      email: "me@example.com",
      retryCount: 0,
      capturedAt: new Date(),
      igUsername: "commenter_user",
      updatedAt: new Date(),
    });
    // Already DELIVERED: finishUnlockDelivery finds no CAPTURED row → 0 rows.
    mockPrisma.lead.updateMany.mockResolvedValue({ count: 0 });

    const processor = getProcessor();
    await processor(createMockJob());

    // Never wiped back to AWAITING_EMAIL.
    expect(mockPrisma.lead.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.lead.update).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    // Best-effort re-delivery still fires.
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });

  // (h) Re-comment on a STALE AWAITING_EMAIL (retry cap): re-open capture.
  it("re-comments on a stale AWAITING_EMAIL lead (retry cap): resets and re-prompts", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([captureAutomation]);
    mockPrisma.lead.findUnique.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      email: null,
      retryCount: 3, // at the cap → stale, no longer actively awaiting
      capturedAt: null,
      igUsername: "commenter_user",
      updatedAt: new Date(),
    });

    const processor = getProcessor();
    await processor(createMockJob());

    // Reset to a fresh AWAITING_EMAIL via the reopen upsert.
    expect(mockPrisma.lead.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          state: "AWAITING_EMAIL",
          retryCount: 0,
          email: null,
          capturedAt: null,
        }),
      })
    );
    // The email prompt is re-sent as the comment's private reply.
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "drop your email commenter_user and i'll send it over"
    );
  });

  // (i) Re-comment on an ACTIVE AWAITING_EMAIL: keep progress, re-prompt only.
  it("re-comments on an active AWAITING_EMAIL lead: keeps retryCount, re-prompts", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([captureAutomation]);
    mockPrisma.lead.findUnique.mockResolvedValue({
      id: "lead_1",
      state: "AWAITING_EMAIL",
      email: null,
      retryCount: 2, // under the cap and fresh → still actively awaiting
      capturedAt: null,
      igUsername: "commenter_user",
      updatedAt: new Date(),
    });

    const processor = getProcessor();
    await processor(createMockJob());

    // Progress preserved: no reset upsert.
    expect(mockPrisma.lead.upsert).not.toHaveBeenCalled();
    // Only the username is refreshed — retryCount/email/capturedAt untouched.
    expect(mockPrisma.lead.update).toHaveBeenCalledWith({
      where: {
        automationId_igUserId: {
          automationId: "auto_789",
          igUserId: "commenter_999",
        },
      },
      data: { igUsername: "commenter_user" },
    });
    // They re-triggered → the prompt is re-sent.
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "drop your email commenter_user and i'll send it over"
    );
  });
});
