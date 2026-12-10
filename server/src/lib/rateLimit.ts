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

const DAY = 24 * 60 * 60_000;

/** A whole number from the environment, or the default when it is unset or unusable. */
function limitFrom(name: string, fallback: number): number {
  const set = Number(process.env[name]);
  return Number.isInteger(set) && set > 0 ? set : fallback;
}

/**
 * The built-in coach runs on quota that everyone shares (and that the server's owner may be paying
 * for). The per-action limits above are per account, and accounts are free to create, so the
 * built-in coach also has a daily allowance: one per person and one for everybody together. A
 * linked account spends its owner's quota and is not counted here.
 *
 * Records the call when it fits and returns null; otherwise says whose allowance has run out.
 */
export function builtInAllowance(userId: string): "person" | "everyone" | null {
  if (!allow(`app-day-user:${userId}`, limitFrom("AI_DAILY_LIMIT_PER_PERSON", 100), DAY)) return "person";
  if (!allow("app-day-all", limitFrom("AI_DAILY_LIMIT", 1000), DAY)) return "everyone";
  return null;
}
