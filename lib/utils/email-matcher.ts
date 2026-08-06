/**
 * Email Matcher
 *
 * Validates free-form DM text as a single email address during in-DM email
 * capture. Deliberately strict: a multi-word sentence or a bare URL is
 * rejected rather than scraped for an email — the caller re-prompts the
 * commenter for a valid address instead of guessing at intent.
 */

// Local part: RFC 5322 "unquoted" atoms joined by single dots (no leading,
// trailing, or consecutive dots). Domain: dot-separated labels of 1-63
// alphanumeric-or-hyphen characters, each starting/ending alphanumeric, with
// at least two labels so a bare "user@localhost" is rejected.
const EMAIL_REGEX =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Check whether `text` is exactly one valid email address.
 *
 * @param text - The raw DM message text to check
 * @returns The trimmed, lowercased email if `text` is a single valid email
 *          token, otherwise null. Empty/whitespace-only text, multi-word
 *          sentences (any internal whitespace), and URLs (no valid email
 *          shape) all return null.
 */
export function validateEmail(text: string): string | null {
  if (!text) return null;

  const trimmed = text.trim();
  if (!trimmed) return null;

  // A single email token has no internal whitespace — reject sentences
  // ("my email is foo@bar.com") rather than trying to extract one.
  if (/\s/.test(trimmed)) return null;

  const normalized = trimmed.toLowerCase();
  return EMAIL_REGEX.test(normalized) ? normalized : null;
}
