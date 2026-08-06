/**
 * In-DM email capture — the unlock gate.
 *
 * Once a commenter is being asked for their email, their reveal link is
 * "locked". It unlocks only when BOTH conditions hold:
 *   1. the email has been captured, and
 *   2. if the campaign gates on a follow, that follow is verified.
 *
 * Kept as a pure function so the branching rule can be unit-tested without a
 * live Meta / database. The worker computes `followVerified` from
 * `getUserFollowStatus` (fail-open, like the existing follow gate) and feeds it
 * in here.
 */
export interface UnlockParams {
  /** True once the lead's email address has been captured. */
  emailCaptured: boolean;
  /** Whether the campaign requires a follow before revealing the link. */
  requireFollow: boolean;
  /** Whether the follow has been verified (ignored when `requireFollow` is false). */
  followVerified: boolean;
}

/**
 * Whether the reveal link may be delivered to a lead now.
 *
 * @returns true only when the email is captured and — for follow-gated
 *          campaigns — the follow is verified.
 */
export function isUnlockAllowed({
  emailCaptured,
  requireFollow,
  followVerified,
}: UnlockParams): boolean {
  if (!emailCaptured) return false;
  return requireFollow ? followVerified : true;
}
