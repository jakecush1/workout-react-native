// Small in-memory sliding-window rate limiter for the AI endpoints.
//
// It lives in this process only: enough to stop one account from burning through a shared free
// tier, not a substitute for a real limiter if the API ever runs on several instances.

interface Bucket {
  /** Times of the calls that were let through, oldest first. */
  hits: number[];
  /** Kept per bucket so pruning knows when its calls have aged out. */
  windowMs: number;
}

const buckets = new Map<string, Bucket>();

const PRUNE_EVERY_MS = 60_000;
let lastPrune = 0;

/** Drop buckets whose calls have all aged out, so the map can't grow forever. */
function prune(now: number) {
  if (now - lastPrune < PRUNE_EVERY_MS) return;
  lastPrune = now;
  for (const [key, bucket] of buckets) {
    const newest = bucket.hits[bucket.hits.length - 1];
    if (newest === undefined || newest <= now - bucket.windowMs) buckets.delete(key);
  }
}

/**
 * Record a call and say whether it fits: at most `limit` calls per `windowMs` for this key.
 * Keys are per user and per action, for example "chat:" + userId. A refused call is not
 * recorded, so capacity returns as older calls leave the window.
 */
export function allow(key: string, limit: number, windowMs: number): boolean {
  // Read on every call so tests (and an operator in a pinch) can switch it without a restart.
  if (process.env.AI_RATE_LIMIT === "off") return true;

  const now = Date.now();
  prune(now);

  const cutoff = now - windowMs;
  const hits = (buckets.get(key)?.hits ?? []).filter((at) => at > cutoff);
  const allowed = hits.length < limit;
  if (allowed) hits.push(now);
  if (hits.length) buckets.set(key, { hits, windowMs });
  else buckets.delete(key);
  return allowed;
}
