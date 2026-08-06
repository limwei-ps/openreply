import { Worker, type Job } from "bullmq";
import {
  getDMQueue,
  getRedisConnection,
  MESSAGE_JOB_NAME,
  POSTBACK_JOB_NAME,
  FOLLOWUP_JOB_NAME,
  type DmQueueJob,
  type ProcessCommentJob,
  type ProcessMessageJob,
  type ProcessPostbackJob,
  type ProcessFollowUpJob,
} from "./client";
import { prisma } from "@/lib/db/client";
import {
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
  getUserFollowStatus,
  sendCommentReply,
  sendDirectMessage,
  sendDirectMessageWithButton,
  sendDirectMessageWithLinkButton,
  sendPrivateReply,
  sendPrivateReplyWithButton,
  sendPrivateReplyWithLinkButton,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { validateEmail } from "@/lib/utils/email-matcher";
import { isUnlockAllowed } from "@/lib/utils/lead-unlock";
import { reserveDMSlot } from "@/lib/utils/rate-limiter";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { recordWorkerAlert } from "@/lib/ops/worker-health";
import {
  buildTrackedUrl,
  renderMessageWithTracking,
  renderMessageWithoutLink,
} from "@/lib/tracking/message";

const BACKOFF_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000];

// In-DM email capture guardrails. A lead only actively "owns" a sender's
// inbound DMs (intercepting them as the email answer) while it is fresh and
// under the retry cap; past either bound the message falls through to the
// normal keyword logic so a stalled capture can never black-hole a user's DMs.
const EMAIL_CAPTURE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const EMAIL_CAPTURE_MAX_RETRIES = 3;
// A CAPTURED lead can recover its undelivered link on later inbound DMs, but
// only a bounded number of times — otherwise a captured-but-never-follows
// sender could drive an unbounded stream of metered follow-status Graph calls +
// follow-prompt DMs just by messaging repeatedly (denial-of-wallet).
const EMAIL_CAPTURE_MAX_RECOVERIES = 3;

// A lead still "actively owns" its capture flow while it is AWAITING_EMAIL,
// under the retry cap, AND inside the TTL window. Past either bound it is
// stale. Single-sourced so both callers agree on the exact TTL/retry rule:
//   - processMessage: a stale awaiting lead stops intercepting the sender's
//     DMs (so a stalled capture can't black-hole future messages), and
//   - processComment: a re-comment on a stale awaiting lead re-opens capture
//     from scratch, while an active one keeps its progress.
function isAwaitingLeadActive(lead: {
  state: string;
  retryCount: number;
  updatedAt: Date;
}): boolean {
  return (
    lead.state === "AWAITING_EMAIL" &&
    lead.retryCount < EMAIL_CAPTURE_MAX_RETRIES &&
    Date.now() - lead.updatedAt.getTime() < EMAIL_CAPTURE_TTL_MS
  );
}

// A CAPTURED lead still "recovers" its undelivered link on a later inbound DM
// only while fresh AND under the recovery cap. Past either bound it stops
// intercepting (the message falls through to the normal keyword logic), so a
// never-following lead can't drive unbounded Graph calls / DMs. The TTL is
// anchored on `capturedAt` — which is set once and never changes — because each
// recovery attempt bumps `updatedAt`; anchoring on updatedAt would let repeated
// nudges keep resetting the window and defeat the bound.
function isCapturedRecoverable(lead: {
  state: string;
  retryCount: number;
  capturedAt: Date | null;
  updatedAt: Date;
}): boolean {
  if (lead.state !== "CAPTURED") return false;
  if (lead.retryCount >= EMAIL_CAPTURE_MAX_RECOVERIES) return false;
  const anchor = lead.capturedAt ?? lead.updatedAt;
  return Date.now() - anchor.getTime() < EMAIL_CAPTURE_TTL_MS;
}

function formatError(error: unknown): string {
  if (error instanceof MetaApiError) {
    return `Meta API Error ${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}

// Meta rejections that a plain-text retry cannot fix: the send was refused for
// the conversation, not for the button template. Retrying as text just burns
// the attempt and — worse — overwrites the real error with a misleading one
// ("invalid for a private reply", because the first attempt already used up the
// comment's single allowed private reply).
const NON_TEMPLATE_REJECTIONS = [
  /outside of allowed window/i,
  /invalid for a private reply/i,
  /requested user cannot be found/i,
];

function isTemplateRejection(error: unknown): boolean {
  if (error instanceof TokenExpiredError || error instanceof RateLimitError) {
    return false;
  }
  const message = error instanceof Error ? error.message : "";
  return !NON_TEMPLATE_REJECTIONS.some((pattern) => pattern.test(message));
}

type WorkerTrackedLink = {
  slug: string;
  label: string | null;
  destinationUrl: string;
};

/**
 * Build the tappable link buttons for a DM. The first link uses the campaign's
 * `linkButtonLabel`; each additional link uses its own stored `label`. Capped at
 * Meta's 3-button limit for a button template.
 */
function buildLinkButtons(
  trackedLinks: WorkerTrackedLink[],
  primaryLabel: string | null
): { title: string; url: string }[] {
  return trackedLinks.slice(0, 3).map((link, index) => ({
    url: buildTrackedUrl(link.slug),
    title: (index === 0 ? primaryLabel : link.label) || link.label || "Open link",
  }));
}

/**
 * Fallback text when Meta rejects the button template: render the primary link
 * inline, then append any extra tracked URLs on their own lines so no link is
 * lost.
 */
function buildInlineLinkFallback(
  message: string,
  commenterName: string | null | undefined,
  trackedLinks: WorkerTrackedLink[],
  bodyText: string
): string {
  const base =
    renderMessageWithTracking({ message, commenterName, trackedLinks }) ||
    bodyText;
  const extraUrls = trackedLinks.slice(1).map((link) => buildTrackedUrl(link.slug));
  return extraUrls.length > 0 ? `${base}\n${extraUrls.join("\n")}` : base;
}

type RevealAutomation = {
  dmMessage: string;
  linkButtonLabel: string | null;
  trackedLinks: WorkerTrackedLink[];
  instagramAccount: { instagramId: string };
};

/**
 * Deliver a campaign's reveal message as a direct message. Shared by the
 * button-tap (postback) path and the DM keyword-trigger path — both already
 * have an open conversation with the user, so neither uses a private reply.
 */
async function sendRevealDirectMessage(
  accessToken: string,
  automation: RevealAutomation,
  userId: string,
  commenterName: string | null,
  context: string
): Promise<void> {
  if (automation.trackedLinks.length === 0) {
    await sendDirectMessage(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      renderMessageWithTracking({
        message: automation.dmMessage,
        commenterName,
        trackedLinks: automation.trackedLinks,
      })
    );
    return;
  }

  // Try button template first; if Meta rejects it, fall back to inline links.
  const bodyText =
    renderMessageWithoutLink({
      message: automation.dmMessage,
      commenterName,
    }) || "Here's your link:";
  const buttons = buildLinkButtons(
    automation.trackedLinks,
    automation.linkButtonLabel
  );

  try {
    await sendDirectMessageWithLinkButton(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      bodyText,
      buttons
    );
  } catch (buttonError) {
    // A closed messaging window rejects the text retry too, so don't let it
    // overwrite the original error with a misleading one.
    if (!isTemplateRejection(buttonError)) throw buttonError;

    console.log(
      `[DM Worker] Button template rejected in ${context}, falling back to inline link:`,
      formatError(buttonError)
    );
    try {
      await sendDirectMessage(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        buildInlineLinkFallback(
          automation.dmMessage,
          commenterName,
          automation.trackedLinks,
          bodyText
        )
      );
    } catch {
      throw buttonError;
    }
  }
}

// The extra automation fields the email-capture unlock needs on top of what
// sendRevealDirectMessage already requires.
type UnlockAutomation = RevealAutomation & {
  id: string;
  requireFollow: boolean;
  postCaptureMessage: string | null;
  followPromptMessage: string | null;
  followPromptButtonLabel: string | null;
};

/**
 * Finish an email-capture unlock delivery: flip the lead CAPTURED → DELIVERED
 * and, once, send the optional post-capture note. The transition is a guarded
 * `updateMany` keyed on the unique (automationId, igUserId) so concurrent
 * workers / repeat button taps / BullMQ retries never mark it twice or send the
 * post-capture note twice. Assumes the reveal itself has already been delivered
 * by the caller. Returns true when THIS call is the one that delivered it.
 */
async function finishUnlockDelivery(
  accessToken: string,
  automation: {
    id: string;
    postCaptureMessage: string | null;
    instagramAccount: { instagramId: string };
  },
  userId: string,
  commenterName: string | null
): Promise<boolean> {
  const claimed = await prisma.lead.updateMany({
    where: {
      automationId: automation.id,
      igUserId: userId,
      state: "CAPTURED",
    },
    data: { state: "DELIVERED" },
  });
  if (claimed.count === 0) return false;

  if (automation.postCaptureMessage?.trim()) {
    try {
      await sendDirectMessage(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        renderMessageWithoutLink({
          message: automation.postCaptureMessage,
          commenterName,
        })
      );
    } catch (error) {
      console.log(
        "[DM Worker] Failed to send post-capture message:",
        formatError(error)
      );
    }
  }
  return true;
}

/**
 * Run the unlock once a lead's email has been captured. Delivers the reveal
 * (and marks DELIVERED) when the follow requirement is satisfied; otherwise
 * sends the follow button so the tap can finish the unlock in processPostback.
 *
 * Secondary sends are best-effort: the user's 24-hour messaging window is open
 * (they just DMed us their email), and a transient send failure must not fail
 * the whole job — a retry would re-run the interception, and after CAPTURED it
 * no longer finds an awaiting lead, so re-throwing would strand the delivery.
 */
async function runLeadUnlock(
  accessToken: string,
  automation: UnlockAutomation,
  userId: string,
  commenterName: string | null,
  followVerified: boolean,
  context: string
): Promise<void> {
  const allowed = isUnlockAllowed({
    emailCaptured: true,
    requireFollow: automation.requireFollow,
    followVerified,
  });

  if (!allowed) {
    // Follow required but not yet verified: send the follow button. Tapping it
    // routes to processPostback's `followcheck:` handler, which finishes the
    // unlock (finishUnlockDelivery) instead of the generic reveal.
    try {
      await sendDirectMessageWithButton(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        renderMessageWithoutLink({
          message:
            automation.followPromptMessage ||
            "almost there — follow me, then tap the button and i'll send your link",
          commenterName,
        }),
        automation.followPromptButtonLabel || "i'm following",
        `followcheck:${automation.id}`
      );
    } catch (error) {
      console.log(
        `[DM Worker] Failed to send follow prompt in ${context}:`,
        formatError(error)
      );
    }
    return;
  }

  try {
    await sendRevealDirectMessage(
      accessToken,
      automation,
      userId,
      commenterName,
      context
    );
  } catch (error) {
    console.log(
      `[DM Worker] Failed to deliver reveal in ${context}:`,
      formatError(error)
    );
    return;
  }
  await finishUnlockDelivery(accessToken, automation, userId, commenterName);
}

async function processComment(job: Job<ProcessCommentJob>): Promise<void> {
  const {
    instagramAccountId,
    commentId,
    commentText,
    commenterId,
    commenterName,
    mediaId,
  } = job.data;
  const requeueAttempt = job.data.requeueAttempt ?? 0;

  const automations = await prisma.automation.findMany({
    where: {
      // Match campaigns bound to this specific post, plus any-post campaigns.
      OR: [{ postId: mediaId }, { matchAnyPost: true }],
      isActive: true,
      instagramAccount: {
        instagramId: instagramAccountId,
      },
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

  for (const automation of automations) {
    // "Any word" campaigns fire on every comment; otherwise require a keyword hit.
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          commentText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) {
      continue;
    }

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId,
        },
      },
    });

    const alreadyDmd = existingLog?.status === "SENT";
    const alreadyPublicReplied = Boolean(existingLog?.publicReplySentAt);
    const needsDm = !alreadyDmd;

    // Skip only when there is genuinely nothing left to do. A comment whose DM
    // already sent but whose public reply never posted (e.g. it hit a rate
    // limit) must still come back so the public reply can be retried.
    if (existingLog?.status === "SKIPPED_PLAN_LIMIT") continue;
    if (alreadyDmd && (alreadyPublicReplied || !automation.publicReplyEnabled)) {
      continue;
    }

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Ensure a log row exists before the public reply leg (which updates it).
    // Only (re)set PENDING when the DM will actually be attempted, so a prior
    // SENT is never clobbered while we come back just to retry the public reply.
    if (!existingLog) {
      await prisma.dmLog.create({
        data: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "PENDING",
          attempts: job.attemptsMade + 1,
        },
      });
    } else if (needsDm) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "PENDING",
          attempts: job.attemptsMade + 1,
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: null,
        },
      });
    }

    // Public reply leg — decoupled from the DM and posted first so a DM failure
    // (e.g. a non-follower whose messaging is restricted) never suppresses it.
    // Idempotent across retries via publicReplySentAt.
    const replyPool =
      automation.publicReplyMessages.length > 0
        ? automation.publicReplyMessages
        : automation.publicReplyMessage
          ? [automation.publicReplyMessage]
          : [];
    if (
      automation.publicReplyEnabled &&
      replyPool.length > 0 &&
      !existingLog?.publicReplySentAt
    ) {
      try {
        const chosen = replyPool[Math.floor(Math.random() * replyPool.length)];
        const publicReply = renderMessageWithTracking({
          message: chosen,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await sendCommentReply(accessToken, commentId, publicReply);
        await prisma.dmLog.update({
          where: {
            automationId_commentId: { automationId: automation.id, commentId },
          },
          data: { publicReplySentAt: new Date(), publicReplyError: null },
        });
      } catch (error) {
        console.error(
          "[DM Worker] Public comment reply failed:",
          formatError(error)
        );
        await prisma.dmLog
          .update({
            where: {
              automationId_commentId: { automationId: automation.id, commentId },
            },
            data: { publicReplyError: formatError(error) },
          })
          .catch(() => {});
      }
    }

    // DM already sent on an earlier pass; the public reply retry above was all
    // this run needed. Don't re-send the DM.
    if (!needsDm) continue;

    // Meta allows exactly ONE private reply per comment, ever — across every
    // campaign. When several campaigns match the same comment (duplicated
    // campaigns, or an any-post campaign overlapping a post-specific one), only
    // the first can deliver; the rest would fail with "The comment is invalid
    // for a private reply". Skip them explicitly instead of burning an API call
    // and logging a failure the user can do nothing about. The public reply
    // above still goes out per campaign — only the DM leg is deduped.
    const privateReplyUsedBy = await prisma.dmLog.findFirst({
      where: {
        commentId,
        status: "SENT",
        automationId: { not: automation.id },
      },
      select: { automation: { select: { name: true } } },
    });
    if (privateReplyUsedBy) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "SKIPPED_DEDUP",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Another campaign (${privateReplyUsedBy.automation?.name ?? "unknown"}) already sent the one private reply Instagram allows for this comment`,
        },
      });
      continue;
    }

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SKIPPED_PLAN_LIMIT",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    let rateLimit;
    try {
      rateLimit = await reserveDMSlot(instagramAccountId, requeueAttempt);
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }

    if (!rateLimit.allowed) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      if (rateLimit.shouldSkip) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "SKIPPED_RATE_LIMIT",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly Instagram DM rate limit reached",
          },
        });
        continue;
      }

      if (rateLimit.shouldRequeue) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "PENDING",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly rate limit hit; retry scheduled",
          },
        });

        await getDMQueue().add(
          "process-comment",
          {
            ...job.data,
            requeueAttempt: requeueAttempt + 1,
          },
          {
            delay: rateLimit.requeueDelayMs,
            jobId: `comment_${instagramAccountId}_${commentId}_retry_${requeueAttempt + 1}`,
          }
        );
        continue;
      }
    }

    // With an opening DM, the private reply is a button message; tapping it
    // fires a postback that delivers the reveal (see processPostback). Without
    // one, we send the reveal text directly as today.
    const useOpeningDm =
      automation.openingDmEnabled &&
      Boolean(automation.openingDmMessage) &&
      Boolean(automation.openingDmButtonLabel);

    // Email capture takes precedence over every other send branch: the comment's
    // single allowed private reply becomes the email prompt, and the link/reveal
    // is withheld until the commenter DMs their address back (see processMessage's
    // interception + runLeadUnlock). The follow gate, if any, is re-applied at
    // unlock time — after the email is in — not here.
    const captureEmail =
      automation.captureEmailEnabled && Boolean(automation.emailPromptMessage);

    // Follow-gating: the link is revealed only after a follow. When an opening
    // DM is enabled it comes FIRST, and its button routes into the follow check
    // (opening DM → follow gate → link). Without an opening DM, we check follow
    // status at comment time: confirmed followers get the link now, everyone
    // else gets the "follow me first" prompt (re-verified on tap).
    let sendFollowPrompt = false;
    if (automation.requireFollow && !useOpeningDm && !captureEmail) {
      const alreadyFollows = await getUserFollowStatus(accessToken, commenterId);
      sendFollowPrompt = alreadyFollows !== true;
    }

    try {
      if (captureEmail) {
        // ── EMAIL CAPTURE (start) ──────────────────────────────────────────
        // Decide (and persist) the lead's next state BEFORE sending anything.
        // Order matters: the comment's private reply is a single-use resource,
        // so a failed DB write must not consume it and leave the state machine
        // inconsistent (finding #9).
        //
        // A blanket `upsert.update` here is WRONG: it would reset
        // state/retryCount/email/capturedAt on EVERY re-comment, clobbering a
        // lead that already progressed — wiping a CAPTURED/DELIVERED lead's
        // captured email back to AWAITING_EMAIL and desyncing the DB from what
        // was actually delivered. Branch on the current state instead.
        const existingLead = await prisma.lead.findUnique({
          where: {
            automationId_igUserId: {
              automationId: automation.id,
              igUserId: commenterId,
            },
          },
        });

        if (
          existingLead &&
          (existingLead.state === "CAPTURED" ||
            existingLead.state === "DELIVERED")
        ) {
          // Email already in (and possibly already delivered). Preserve
          // email/state/capturedAt untouched and do NOT re-prompt. Best-effort
          // re-deliver the link so a re-commenter still gets it: runLeadUnlock
          // is the same idempotent/guarded path used elsewhere — its state
          // transitions are keyed on state:CAPTURED, so a DELIVERED lead just
          // re-sends the reveal without re-marking or re-sending the
          // post-capture note. The workspace DM send was already reserved
          // above, covering this one outbound message.
          const followVerified = automation.requireFollow
            ? (await getUserFollowStatus(accessToken, commenterId)) !== false
            : true;
          await runLeadUnlock(
            accessToken,
            automation,
            commenterId,
            commenterName ?? null,
            followVerified,
            "re-comment re-deliver"
          );
        } else if (!existingLead || !isAwaitingLeadActive(existingLead)) {
          // No lead yet, OR a STALE awaiting lead (retry cap hit or past the
          // TTL): (re)open capture from scratch — back to AWAITING_EMAIL,
          // retryCount cleared, any stale email/capturedAt wiped — then prompt.
          await prisma.lead.upsert({
            where: {
              automationId_igUserId: {
                automationId: automation.id,
                igUserId: commenterId,
              },
            },
            create: {
              workspaceId: automation.workspaceId,
              automationId: automation.id,
              instagramAccountId: automation.instagramAccountId,
              igUserId: commenterId,
              igUsername: commenterName,
              state: "AWAITING_EMAIL",
            },
            update: {
              state: "AWAITING_EMAIL",
              retryCount: 0,
              email: null,
              capturedAt: null,
              igUsername: commenterName,
            },
          });
          await sendPrivateReply(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            renderMessageWithoutLink({
              message: automation.emailPromptMessage as string,
              commenterName,
            })
          );
        } else {
          // Still-active awaiting lead re-triggered: they re-commented before
          // answering. Leave retryCount/email/capturedAt intact (don't punish
          // progress); only refresh the username. Re-send the prompt so they
          // get a fresh nudge.
          await prisma.lead.update({
            where: {
              automationId_igUserId: {
                automationId: automation.id,
                igUserId: commenterId,
              },
            },
            data: { igUsername: commenterName },
          });
          await sendPrivateReply(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            renderMessageWithoutLink({
              message: automation.emailPromptMessage as string,
              commenterName,
            })
          );
        }
        // ── EMAIL CAPTURE (end) ────────────────────────────────────────────
      } else if (useOpeningDm) {
        const openingText = renderMessageWithTracking({
          message: automation.openingDmMessage as string,
          commenterName,
          trackedLinks: [],
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          openingText,
          automation.openingDmButtonLabel as string,
          automation.requireFollow
            ? `followcheck:${automation.id}`
            : `reveal:${automation.id}`
        );
      } else if (sendFollowPrompt) {
        const promptText = renderMessageWithoutLink({
          message:
            automation.followPromptMessage ||
            "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over",
          commenterName,
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          promptText,
          automation.followPromptButtonLabel || "i'm following",
          `followcheck:${automation.id}`
        );
      } else if (automation.trackedLinks.length > 0) {
        // Try button template first; if Meta rejects it, fall back to inline links.
        const bodyText =
          renderMessageWithoutLink({
            message: automation.dmMessage,
            commenterName,
          }) || "Here's your link:";
        const buttons = buildLinkButtons(
          automation.trackedLinks,
          automation.linkButtonLabel
        );

        try {
          await sendPrivateReplyWithLinkButton(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            bodyText,
            buttons
          );
        } catch (buttonError) {
          // Only a template rejection is worth retrying as text. Anything else
          // (closed window, comment already replied to) fails the same way and
          // would replace the real error with a misleading one.
          if (!isTemplateRejection(buttonError)) throw buttonError;

          console.log(
            "[DM Worker] Button template rejected, falling back to inline link:",
            formatError(buttonError)
          );
          const fallbackMessage = buildInlineLinkFallback(
            automation.dmMessage,
            commenterName,
            automation.trackedLinks,
            bodyText
          );
          try {
            await sendPrivateReply(
              accessToken,
              automation.instagramAccount.instagramId,
              commentId,
              fallbackMessage
            );
          } catch {
            // The first attempt consumed the comment's single private reply, so
            // this one reports "invalid for a private reply" no matter what the
            // underlying problem was. Surface the original rejection instead.
            throw buttonError;
          }
        }
      } else {
        const dmMessage = renderMessageWithTracking({
          message: automation.dmMessage,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await sendPrivateReply(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          dmMessage
        );
      }

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }
  }
}

/**
 * Deliver the reveal message after a user taps an opening DM's button.
 * The postback payload is `reveal:<automationId>`; the sender is the user's
 * IGSID (same id as their comment author id), which we DM directly.
 */
async function processPostback(job: Job<ProcessPostbackJob>): Promise<void> {
  const { instagramAccountId, userId, payload, fallback } = job.data;

  const isFollowCheck = payload.startsWith("followcheck:");
  if (!isFollowCheck && !payload.startsWith("reveal:")) return;
  const automationId = payload.slice(
    isFollowCheck ? "followcheck:".length : "reveal:".length
  );

  const automation = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (
    !automation ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  // Duplicate sends are enabled: every button tap re-sends the reveal
  // instead of only firing once per person.
  const dedupeId = `reveal:${userId}`;

  if (fallback) {
    const existingReveal = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });
    if (existingReveal?.status === "SENT") return;
  }

  // Personalize {username} from the opening DM log for this user, if present.
  const openingLog = await prisma.dmLog.findFirst({
    where: { automationId: automation.id, commenterId: userId },
    select: { commenterName: true },
  });
  const commenterName = openingLog?.commenterName ?? null;

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  // Follow-gate: before revealing the link, verify the user follows. On a
  // `followcheck:` tap a non-follower gets the prompt again (no quota spent);
  // on a read fallback a non-follower is silently skipped — the gate must not
  // be bypassable by just reading the DM and waiting. Following, or
  // unverifiable (null), falls through and delivers the link — fail-open so a
  // real follower is never trapped.
  if ((isFollowCheck || fallback) && automation.requireFollow) {
    const follows = await getUserFollowStatus(accessToken, userId);
    if (follows === false) {
      if (fallback) return;
      const promptText = renderMessageWithoutLink({
        message:
          automation.followPromptMessage ||
          "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over",
        commenterName,
      });
      try {
        await sendDirectMessageWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          promptText,
          automation.followPromptButtonLabel || "i'm following",
          `followcheck:${automation.id}`
        );
      } catch (error) {
        console.log(
          "[DM Worker] Failed to re-send follow prompt:",
          formatError(error)
        );
      }
      return;
    }
  }

  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) {
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
      update: { status: "SKIPPED_PLAN_LIMIT" },
    });
    return;
  }

  try {
    await sendRevealDirectMessage(
      accessToken,
      automation,
      userId,
      commenterName,
      "postback"
    );
    // Email-capture unlock on follow: when this tap belongs to a lead that has
    // already handed over their email, the reveal above IS their unlock
    // delivery, so finish it (post-capture note + CAPTURED → DELIVERED). A
    // guarded no-op for every non-capture tap, which finds no CAPTURED lead.
    await finishUnlockDelivery(accessToken, automation, userId, commenterName);
    // Optional appreciation follow-up: once the link has been delivered, send a
    // short thank-you. It is scheduled as its own delayed job so it can go out
    // some minutes later (followUpDelayMinutes) rather than immediately. The
    // deterministic job id dedupes repeat button taps to one follow-up per user.
    if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
      const delayMs =
        Math.max(0, automation.followUpDelayMinutes ?? 0) * 60_000;
      await getDMQueue().add(
        FOLLOWUP_JOB_NAME,
        {
          instagramAccountId: automation.instagramAccount.instagramId,
          userId,
          automationId: automation.id,
          commenterName,
        },
        {
          delay: delayMs,
          jobId: `followup_${automation.id}_${userId}`,
        }
      );
    }
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SENT",
        dmSentAt: new Date(),
      },
      update: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
    });
  } catch (error) {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);

    // The read fallback is speculative: it only runs when the user read the
    // opening DM and never tapped the button, which means they never messaged
    // us, which means the 24-hour window is closed and Meta rejects the send
    // ("outside of allowed window"). That is the expected outcome here, not a
    // failure the user can act on — so don't log it as FAILED and don't retry
    // it against a window that cannot reopen on its own. It still delivers in
    // the case that does work: the user replied by typing instead of tapping.
    if (fallback) {
      console.log(
        "[DM Worker] Read fallback not delivered (messaging window closed):",
        formatError(error)
      );
      return;
    }

    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "FAILED",
        errorMessage: formatError(error),
      },
      update: { status: "FAILED", errorMessage: formatError(error) },
    });
    throw error;
  }
}

/**
 * Send the scheduled appreciation follow-up. Runs after its delay elapses.
 * Best-effort: if the message can't be delivered (e.g. the 24-hour messaging
 * window closed because the delay was long), it is logged, not retried forever.
 */
async function processFollowUp(job: Job<ProcessFollowUpJob>): Promise<void> {
  const { instagramAccountId, userId, automationId, commenterName } = job.data;

  const automation = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true },
    include: { instagramAccount: true },
  });

  if (
    !automation ||
    !automation.followUpEnabled ||
    !automation.followUpMessage?.trim() ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  try {
    await sendDirectMessage(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      renderMessageWithoutLink({
        message: automation.followUpMessage,
        commenterName: commenterName ?? null,
      })
    );
  } catch (error) {
    console.log(
      "[DM Worker] Failed to send follow-up message:",
      formatError(error)
    );
  }
}

/**
 * Reply to an inbound DM whose text matches a campaign's keywords.
 *
 * The user has messaged us, so the conversation is already open: this path
 * skips the opening DM (which exists to work around private-reply limits from
 * comments) and delivers the reveal directly, honouring the follow gate.
 * Dedup is per inbound message id, so each message triggers at most one reply.
 */
async function processMessage(job: Job<ProcessMessageJob>): Promise<void> {
  const { instagramAccountId, messageId, messageText, senderId } = job.data;

  // ── IN-DM EMAIL CAPTURE — interception (start) ──────────────────────────────
  // Runs BEFORE the keyword gate and INDEPENDENT of dmTriggerEnabled. If this
  // sender has a lead mid-capture on any of this account's campaigns, this
  // inbound message belongs to that flow: either their email answer
  // (AWAITING_EMAIL) or a nudge to re-deliver a link that was captured but
  // never reached them (CAPTURED). Otherwise fall through to the normal keyword
  // logic, unchanged.
  //
  // NOTE (known gap, not fixed here): when a campaign has BOTH captureEmail and
  // dmTriggerEnabled, a "DM-first" user who never commented has no lead yet, so
  // this interception is skipped and the keyword path below hands out the link
  // directly — bypassing capture. Capture only engages via the comment path
  // that opens the lead.
  // NOTE (known gap): the sends on this interception path are NOT written to
  // DmLog, so the dashboard undercounts capture-flow DMs (re-prompts + unlock).
  // Plan usage IS still reserved below, so billing/volume stays correct.
  //
  // When a user has leads on several campaigns, the most-recently-updated one
  // wins (orderBy updatedAt desc).
  const lead = await prisma.lead.findFirst({
    where: {
      igUserId: senderId,
      state: { in: ["AWAITING_EMAIL", "CAPTURED"] },
      instagramAccount: { instagramId: instagramAccountId },
    },
    orderBy: { updatedAt: "desc" },
    include: {
      automation: {
        include: {
          instagramAccount: true,
          trackedLinks: {
            select: { slug: true, label: true, destinationUrl: true },
            orderBy: { createdAt: "asc" },
          },
        },
      },
    },
  });

  // A lead only intercepts the message when it is either a recoverable CAPTURED
  // lead (recover the undelivered link, bounded by TTL + a recovery cap) or a
  // still-fresh AWAITING_EMAIL under the retry cap. A stale/exhausted lead of
  // either kind falls through so it can never black-hole the user's future DMs
  // or drive unbounded metered sends.
  const isCaptured = !!lead && isCapturedRecoverable(lead);
  const isActivelyAwaiting = !!lead && isAwaitingLeadActive(lead);

  if (lead && (isCaptured || isActivelyAwaiting)) {
    const automation = lead.automation;
    const commenterName = lead.igUsername ?? null;

    // Campaign paused or token unusable since the prompt went out: leave the
    // lead untouched rather than error, so it can resume if the campaign
    // returns.
    if (!automation.isActive || !automation.instagramAccount.accessToken) return;
    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      return;
    }

    // Shared unlock delivery for both the fresh-capture and recovery paths.
    // runLeadUnlock's transitions are all guarded on state:CAPTURED, so calling
    // it is idempotent (a repeat delivers/finishes without double-marking).
    // Plan accounting: reserve ONE workspace DM send for the unlock's outbound
    // message, mirroring the other paths. We deliberately do NOT call
    // reserveDMSlot here: that limiter is Meta's 750/hr private-reply cap for
    // COMMENT replies, and its shouldRequeue/shouldSkip semantics assume a
    // requeueable comment job — neither fits a live, mid-conversation DM. This
    // matches processPostback, the comparable open-conversation path, which
    // also reserves plan usage only.
    const deliverUnlock = async (context: string) => {
      // Reserve the workspace DM send FIRST, before the metered follow-status
      // Graph call, so an over-the-limit lead never triggers a paid Graph
      // request (denial-of-wallet). Over the plan limit: leave the lead
      // CAPTURED so a later DM (or the follow-button tap) can still deliver it —
      // don't strand the link.
      const usage = await reserveWorkspaceDMSend(automation.workspaceId);
      if (!usage.allowed) return;
      const followVerified = automation.requireFollow
        ? (await getUserFollowStatus(accessToken, senderId)) !== false
        : true;
      // runLeadUnlock is best-effort and swallows send failures, so there is no
      // reliable signal to release the reservation on; the single reserved send
      // stands for the unlock attempt (post-capture/follow-up notes stay
      // unmetered, like processFollowUp).
      await runLeadUnlock(
        accessToken,
        automation,
        senderId,
        commenterName,
        followVerified,
        context
      );
    };

    // Recovery: email already captured but the link never reached them (the
    // reveal send failed, or they DMed again instead of tapping the follow
    // button). Re-run the unlock; do NOT treat this message as an email.
    //
    // ACCEPTED TRADE-OFF (send-before-claim): deliverUnlock sends the reveal
    // BEFORE finishUnlockDelivery flips CAPTURED → DELIVERED, so two
    // near-simultaneous DMs from the same sender can each pass the CAPTURED
    // gate and double-*send* the reveal. This is deliberate: claiming
    // (flipping state) before sending would reintroduce the lost-lead hole —
    // a claim followed by a failed send would strand the link with the lead
    // marked delivered. We prefer a delivery guarantee over dedup. The blast
    // radius is contained: the state flip and the one-time post-capture note
    // are single-fire (guarded updateMany on state:CAPTURED), and each send
    // reserves its own workspace-DM quota, so billing stays correct. The only
    // artifact is a rare, harmless duplicate reveal message.
    if (isCaptured) {
      // Count this recovery nudge before delivering (guarded on state so a
      // concurrent DELIVERED flip isn't clobbered). Combined with the TTL in
      // isCapturedRecoverable, this caps how many metered follow-status checks +
      // follow-prompt DMs a captured-but-never-follows sender can trigger — once
      // retryCount hits EMAIL_CAPTURE_MAX_RECOVERIES the lead stops intercepting.
      await prisma.lead.updateMany({
        where: { id: lead.id, state: "CAPTURED" },
        data: { retryCount: { increment: 1 } },
      });
      await deliverUnlock("email recovery");
      return;
    }

    const email = validateEmail(messageText);

    if (!email) {
      // Invalid address: atomically bump the retry counter (guarded on state so
      // a concurrent capture can't be clobbered), then re-prompt only while
      // under the retry cap. Best-effort send — never re-throw, or a BullMQ
      // retry would re-increment the counter for the same message.
      const bumped = await prisma.lead.updateMany({
        where: { id: lead.id, state: "AWAITING_EMAIL" },
        data: { retryCount: { increment: 1 } },
      });
      if (bumped.count === 0) return; // captured by another worker in between
      const fresh = await prisma.lead.findUnique({
        where: { id: lead.id },
        select: { retryCount: true },
      });
      if ((fresh?.retryCount ?? 0) < EMAIL_CAPTURE_MAX_RETRIES) {
        // Plan accounting for the re-prompt (no reserveDMSlot — see the note in
        // deliverUnlock above). Skip the send if over the plan limit.
        const usage = await reserveWorkspaceDMSend(automation.workspaceId);
        if (usage.allowed) {
          try {
            await sendDirectMessage(
              accessToken,
              automation.instagramAccount.instagramId,
              senderId,
              renderMessageWithoutLink({
                message:
                  automation.emailInvalidMessage ||
                  "hmm, that doesn't look like an email — mind sending just the address again?",
                commenterName,
              })
            );
          } catch (error) {
            await releaseWorkspaceDMReservation(
              automation.workspaceId,
              usage.periodStart
            );
            console.log(
              "[DM Worker] Failed to send email re-prompt:",
              formatError(error)
            );
          }
        }
      }
      return; // do NOT fall through to keyword logic
    }

    // Valid address: atomic capture transition. Losing the transition (0 rows)
    // means another worker already captured this message — stop. retryCount is
    // reset here so it can be reused to bound post-capture recovery nudges (see
    // isCapturedRecoverable) with a full budget, independent of any invalid-
    // email retries spent while awaiting.
    const captured = await prisma.lead.updateMany({
      where: { id: lead.id, state: "AWAITING_EMAIL" },
      data: { email, state: "CAPTURED", capturedAt: new Date(), retryCount: 0 },
    });
    if (captured.count === 0) return;

    await deliverUnlock("email capture");
    return;
  }
  // ── IN-DM EMAIL CAPTURE — interception (end) ────────────────────────────────

  const automations = await prisma.automation.findMany({
    where: {
      dmTriggerEnabled: true,
      isActive: true,
      instagramAccount: { instagramId: instagramAccountId },
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const dedupeId = `dm:${messageId}`;

  for (const automation of automations) {
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          messageText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) continue;

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });

    // Already replied to this message (or deliberately skipped it) — a retry
    // of the job must not send a second DM.
    if (
      existingLog?.status === "SENT" ||
      existingLog?.status === "SKIPPED_PLAN_LIMIT"
    ) {
      continue;
    }

    const logBase = {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      commenterId: senderId,
      commentText: messageText,
      commentId: dedupeId,
      matchedKeyword: matchResult.matchedKeyword,
    };

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Reuse a name captured on an earlier interaction so {username} still
    // renders — the messages webhook carries only the sender's IGSID.
    const priorLog = await prisma.dmLog.findFirst({
      where: { automationId: automation.id, commenterId: senderId },
      select: { commenterName: true },
    });
    const commenterName = priorLog?.commenterName ?? null;

    // Follow gate: anyone not confirmed as a follower gets the prompt instead of
    // the link, with the same `followcheck:` button that re-verifies on tap.
    // `null` (unverifiable) prompts too — this is first contact, exactly like a
    // comment, so it follows processComment's fail-closed rule rather than the
    // postback path's fail-open one. Fail-open is only safe after a tap, where
    // the user has already claimed to follow; here it would hand the link to
    // anyone whose status the API happens not to resolve.
    let sendFollowPrompt = false;
    if (automation.requireFollow) {
      const follows = await getUserFollowStatus(accessToken, senderId);
      sendFollowPrompt = follows !== true;
    }

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
        update: {
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    try {
      if (sendFollowPrompt) {
        const promptText = renderMessageWithoutLink({
          message:
            automation.followPromptMessage ||
            "Almost there! Follow me and tap the button below to grab your link 💛",
          commenterName,
        });
        await sendDirectMessageWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          senderId,
          promptText,
          automation.followPromptButtonLabel || "I'm following ✅",
          `followcheck:${automation.id}`
        );
      } else {
        await sendRevealDirectMessage(
          accessToken,
          automation,
          senderId,
          commenterName,
          "message trigger"
        );

        // The link has been delivered, so the appreciation follow-up applies
        // here exactly as it does after a button tap. Not scheduled behind the
        // follow prompt — no link went out yet in that branch.
        if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
          await getDMQueue().add(
            FOLLOWUP_JOB_NAME,
            {
              instagramAccountId: automation.instagramAccount.instagramId,
              userId: senderId,
              automationId: automation.id,
              commenterName,
            },
            {
              delay: Math.max(0, automation.followUpDelayMinutes ?? 0) * 60_000,
              jobId: `followup_${automation.id}_${senderId}`,
            }
          );
        }
      }

      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "SENT",
          dmSentAt: new Date(),
        },
        update: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
        update: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }
  }
}

async function processJob(job: Job<DmQueueJob>): Promise<void> {
  if (job.name === POSTBACK_JOB_NAME) {
    return processPostback(job as Job<ProcessPostbackJob>);
  }
  if (job.name === FOLLOWUP_JOB_NAME) {
    return processFollowUp(job as Job<ProcessFollowUpJob>);
  }
  if (job.name === MESSAGE_JOB_NAME) {
    return processMessage(job as Job<ProcessMessageJob>);
  }
  return processComment(job as Job<ProcessCommentJob>);
}

async function recordWorkerFailure(
  job: Job<DmQueueJob> | undefined,
  error: Error
) {
  try {
    const instagramAccountId = job?.data.instagramAccountId;
    const commentId =
      job && "commentId" in job.data ? job.data.commentId : null;
    const account = instagramAccountId
      ? await prisma.instagramAccount.findUnique({
          where: { instagramId: instagramAccountId },
          select: { workspaceId: true },
        })
      : null;

    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "ERROR",
        message: `DM worker job ${job?.id ?? "unknown"} failed: ${error.message}`,
        payload: {
          jobId: job?.id ?? null,
          attemptsMade: job?.attemptsMade ?? null,
          instagramAccountId: instagramAccountId ?? null,
          commentId,
        },
      },
    });

    await recordWorkerAlert({
      level: "error",
      message: error.message,
      jobId: job?.id,
      instagramAccountId,
      commentId: commentId ?? undefined,
    });
  } catch (recordError) {
    console.error(
      "[DM Worker] Failed to record worker failure:",
      formatError(recordError)
    );
  }
}

export function createDMWorker(): Worker<DmQueueJob> {
  const worker = new Worker<DmQueueJob>(
    "dm-processing",
    processJob,
    {
      connection: getRedisConnection(),
      concurrency: 5,
      settings: {
        backoffStrategy: (attemptsMade: number) =>
          BACKOFF_DELAYS[Math.min(attemptsMade - 1, BACKOFF_DELAYS.length - 1)],
      },
    }
  );

  worker.on("completed", (job) => {
    console.log(`[DM Worker] Job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(
      `[DM Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`,
      err.message
    );
    void recordWorkerFailure(job, err);
  });

  worker.on("error", (err) => {
    console.error("[DM Worker] Worker error:", err.message);
    void prisma.operationalEvent
      .create({
        data: {
          source: "WORKER",
          level: "ERROR",
          message: `DM worker process error: ${err.message}`,
          payload: { name: err.name },
        },
      })
      .catch((recordError) => {
        console.error(
          "[DM Worker] Failed to record worker process error:",
          formatError(recordError)
        );
      });
  });

  return worker;
}

