import { createClient } from "redis";
import config from "./env.js";

/**
 * Redis cache client (optional infrastructure).
 *
 * The API must degrade gracefully around Redis: when it's unconfigured,
 * unreachable, or mid-reconnect, every cache call behaves like a miss instead
 * of hanging or crashing. Controllers therefore never touch the client
 * directly — they go through services/cache.js, which adds MongoDB as a second
 * tier on top of the `cacheGet`/`cacheSet` wrappers below.
 */

/** Longest pause between reconnect attempts. */
const MAX_RECONNECT_DELAY_MS = 60_000;

/**
 * Delay before the next reconnect attempt: 1s, doubling up to a minute. The
 * node-redis default settles at ~2s forever, which floods the logs when the
 * host is gone for good.
 * @param {number} retries - Attempts already made (starts at 0).
 * @returns {number} Milliseconds to wait.
 */
export const reconnectDelay = (retries) =>
  Math.min(1_000 * 2 ** retries, MAX_RECONNECT_DELAY_MS);

// null when REDIS_HOST is unset — every Redis read is then a miss.
const client = config.redisHost
  ? createClient({
      username: config.redisUsername,
      password: config.redisPassword,
      socket: {
        host: config.redisHost,
        port: config.redisPort,
        reconnectStrategy: reconnectDelay,
      },
      // Fail commands immediately while disconnected instead of queueing them
      // (a queued command would stall the request until reconnect).
      disableOfflineQueue: true,
    })
  : null;

if (client) {
  // MUST be attached before connect(): node-redis emits an 'error' event on
  // every failed (re)connect attempt, and an unhandled 'error' event crashes
  // the Node process.
  client.on("error", (err) => {
    console.error("[redis] client error:", err.message);
  });
  client.on("ready", () => {
    console.log("[redis] connected");
  });
}

/**
 * Start the Redis connection and wait, at most `timeoutMs`, for it to be ready.
 *
 * Boot starts this without awaiting it; requests served before Redis is ready
 * read from MongoDB instead. The cap still matters: node-redis retries forever,
 * so connect() may never settle, and the timeout is what logs that Redis is not
 * answering. A bad host/password must log, never kill the process.
 * @param {number} [timeoutMs=config.redisConnectTimeoutMs] - Longest wait.
 * @returns {Promise<void>} Resolves when ready, on failure, or at the timeout —
 *   never rejects. Reconnects carry on in the background either way.
 */
export const connectRedis = async (timeoutMs = config.redisConnectTimeoutMs) => {
  if (!client) {
    console.warn("[redis] REDIS_HOST not set — caching in MongoDB only");
    return;
  }

  // Handle the rejection here, not in the await below: if the timeout wins the
  // race, nothing awaits this promise any more, and an unhandled rejection
  // would crash the process.
  const connecting = client.connect().then(
    () => "ready",
    (err) => {
      // Keep serving from the MongoDB cache; reconnects continue in background.
      console.error("[redis] initial connect failed:", err.message);
      return "failed";
    },
  );

  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  const outcome = await Promise.race([connecting, timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    console.warn(
      `[redis] not ready after ${timeoutMs}ms — using the MongoDB cache until it connects`,
    );
  }
};

/**
 * Read a key from the cache. A disconnected/unconfigured Redis (or any Redis
 * error) reads as a cache miss.
 * @param {string} key - Cache key.
 * @returns {Promise<string|null>} The stored string value, or null on miss.
 */
export const cacheGet = async (key) => {
  if (!client?.isReady) return null;
  try {
    return await client.get(key);
  } catch (err) {
    console.warn("[redis] GET failed:", err.message);
    return null;
  }
};

/**
 * Write a key with a TTL. Failures are logged and swallowed — the cache is an
 * optimization, never a requirement.
 * @param {string} key - Cache key.
 * @param {string} value - String value to store (JSON.stringify beforehand).
 * @param {number} ttlSeconds - Expiry in seconds (Redis EX).
 * @returns {Promise<void>}
 */
export const cacheSet = async (key, value, ttlSeconds) => {
  if (!client?.isReady) return;
  try {
    await client.set(key, value, { EX: ttlSeconds });
  } catch (err) {
    console.warn("[redis] SET failed:", err.message);
  }
};

/**
 * Raw Redis client — exported for operations (INCR, EXPIRE) that the
 * cacheGet/cacheSet wrappers don't cover (e.g. rate limiting).
 * Null when REDIS_HOST is unset.
 */
export { client as redisClient };
