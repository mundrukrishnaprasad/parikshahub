import { createClient } from "redis";
import { env } from "@parikshahub/platform";

type ResultCacheClient = ReturnType<typeof createClient>;

/**
 * Public result lookups are the only read path expected to absorb result-day
 * traffic. Results are immutable per revision, so a short-lived cache is safe
 * and a new revision naturally moves readers to fresh keys.
 *
 * Redis is an optimisation, never a dependency: if it is unavailable the
 * gateway falls back to PostgreSQL and keeps serving.
 */
let client: ResultCacheClient | null = null;
let connecting: Promise<ResultCacheClient | null> | null = null;
let warned = false;

async function getClient(): Promise<ResultCacheClient | null> {
  if (client?.isReady) {
    return client;
  }
  if (!connecting) {
    connecting = (async () => {
      try {
        const next = createClient({ url: env.REDIS_URL });
        next.on("error", (error: Error) => {
          if (!warned) {
            warned = true;
            console.warn(`[cache] redis error: ${error.message}`);
          }
        });
        await next.connect();
        client = next;
        return next;
      } catch (error) {
        if (!warned) {
          warned = true;
          console.warn(
            `[cache] redis unavailable, continuing without cache: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
        return null;
      } finally {
        connecting = null;
      }
    })();
  }
  return connecting;
}

export async function readResultCache(key: string): Promise<unknown | null> {
  try {
    const redis = await getClient();
    if (!redis) {
      return null;
    }
    const raw = await redis.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function writeResultCache(
  key: string,
  value: unknown,
  ttlSeconds = 60
): Promise<void> {
  try {
    const redis = await getClient();
    if (!redis) {
      return;
    }
    await redis.set(key, JSON.stringify(value), { EX: ttlSeconds });
  } catch {
    // Cache writes must never fail a public request.
  }
}

export async function resultCacheHealth(): Promise<"up" | "down"> {
  try {
    const redis = await getClient();
    if (!redis) {
      return "down";
    }
    await redis.ping();
    return "up";
  } catch {
    return "down";
  }
}

export async function closeResultCache(): Promise<void> {
  const current = client;
  client = null;
  if (current) {
    await current.quit().catch(() => undefined);
  }
}
