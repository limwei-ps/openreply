/**
 * Magic-link sign-in allowlist.
 *
 * OpenReply's email/magic-link login is for workspace owners and admins only —
 * end users (leads) are captured over the Instagram webhook and never sign in.
 * Left open, the sign-in endpoint is an unauthenticated way to make the server
 * send a Resend email to any address on demand (`POST /api/auth/signin/resend`),
 * which a bot can abuse to run up the Resend bill and burn the sending domain's
 * reputation (a denial-of-wallet vector, made easier now the source is public).
 *
 * Gating sign-in to a fixed allowlist closes that: NextAuth's `signIn` callback
 * rejects any non-allowlisted address BEFORE the provider sends its verification
 * email, so a stranger's request never costs a send.
 *
 * The allowlist is read from `LOGIN_ALLOWLIST` (comma-separated emails). When it
 * is unset the behaviour is unchanged — open sign-in — so this is safe to ship
 * without breaking existing single-user setups; set it in production to lock the
 * instance down. Kept as a pure function so it can be unit-tested without
 * booting NextAuth or a database.
 */
export function parseLoginAllowlist(raw: string | undefined | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function isLoginEmailAllowed(
  email: string | null | undefined,
  raw: string | undefined | null = process.env.LOGIN_ALLOWLIST
): boolean {
  const allowlist = parseLoginAllowlist(raw);
  // No allowlist configured → preserve upstream open sign-in.
  if (allowlist.length === 0) return true;
  if (!email) return false;
  return allowlist.includes(email.trim().toLowerCase());
}
