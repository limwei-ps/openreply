import { getRedisConnection } from "@/lib/queue/client";

/**
 * Per-(link, IP) click-record throttle.
 *
 * `/r/<slug>` is public and writes a `LinkClick` row on every hit. Left
 * unthrottled, an anonymous flood of a known slug grows the clicks table without
 * bound (storage / DB-row-billing denial-of-wallet) and inflates a campaign's
 * click count (click fraud). This caps *recorded* clicks to one per IP per
 * window; the redirect itself is never blocked, so real users are unaffected.
 *
 * Fails OPEN: with no resolvable IP, or if Redis is unavailable, the click is
 * recorded — analytics integrity is preferred over silently dropping clicks on
 * an infra blip, and the abuse case (a sustained flood) is still throttled
 * whenever Redis is healthy and an IP is present (behind the Cloudflare Tunnel
 * it always is).
 */
const CLICK_DEDUP_TTL_SECONDS = 60;

export async function shouldRecordClick(
  trackedLinkId: string,
  ipHash: string | null
): Promise<boolean> {
  if (!ipHash) return true;
  try {
    const key = `clickdedup:${trackedLinkId}:${ipHash}`;
    // SET NX EX: succeeds ("OK") only for the first click this window; a repeat
    // within the TTL returns null → skip the insert but still redirect.
    const result = await getRedisConnection().set(
      key,
      "1",
      "EX",
      CLICK_DEDUP_TTL_SECONDS,
      "NX"
    );
    return result === "OK";
  } catch {
    return true;
  }
}
