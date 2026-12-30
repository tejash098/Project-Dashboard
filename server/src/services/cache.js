import mongoose from "mongoose";
import { cacheGet, cacheSet } from "../config/redis.js";
import CacheEntry from "../models/CacheEntry.js";

/**
 * Two-tier cache: Redis first, MongoDB second.
 *
 * Redis is optional and can disappear (a free instance is deleted when idle),
 * which used to turn every request into a full refetch from the source.
 * Writes go to both tiers, so MongoDB already holds the value when Redis fails.
 *
 * Neither tier may fail a request: any error reads as a miss.
 */

/**
 * Whether MongoDB can answer right now. Checked first because Mongoose queues
 * operations while disconnected, which would stall the request for 10s.
 * @returns {boolean} True when the connection is open.
 */
const isMongoReady = () =>
  mongoose.connection.readyState === mongoose.ConnectionStates.connected;

/**
 * Read an unexpired entry from the MongoDB tier.
 * @param {string} key - Cache key.
 * @returns {Promise<{ value: string, expiresAt: Date }|null>} The entry, or null on a miss.
 */
const mongoGet = async (key) => {
  if (!isMongoReady()) return null;
  try {
    // Filter on the date too: the TTL sweep can lag expiry by a minute.
    return await CacheEntry.findOne({ key, expiresAt: { $gt: new Date() } }).lean();
  } catch (err) {
    console.warn("[cache] MongoDB read failed:", err.message);
    return null;
  }
};

/**
 * Write an entry to the MongoDB tier, replacing any previous value. Failures
 * are logged and swallowed.
 * @param {string} key - Cache key.
 * @param {string} value - String value to store.
 * @param {number} ttlSeconds - Lifetime in seconds.
 * @returns {Promise<void>}
 */
const mongoSet = async (key, value, ttlSeconds) => {
  if (!isMongoReady()) return;
  try {
    await CacheEntry.updateOne(
      { key },
      { $set: { value, expiresAt: new Date(Date.now() + ttlSeconds * 1000) } },
      { upsert: true },
    );
  } catch (err) {
    console.warn("[cache] MongoDB write failed:", err.message);
  }
};

/**
 * Read a key from Redis, falling back to MongoDB. A MongoDB hit is copied back
 * to Redis with only its remaining lifetime, so moving between tiers never
 * extends how long a value is served.
 * @param {string} key - Cache key.
 * @returns {Promise<string|null>} The stored string, or null when both miss.
 */
export const readCache = async (key) => {
  const fromRedis = await cacheGet(key);
  if (fromRedis !== null) return fromRedis;

  const entry = await mongoGet(key);
  if (!entry) return null;

  console.log(`[cache] served from MongoDB (${key})`);
  // Redis rejects EX 0, so skip the copy in the entry's final second.
  const remainingSeconds = Math.floor((entry.expiresAt.getTime() - Date.now()) / 1000);
  if (remainingSeconds > 0) await cacheSet(key, entry.value, remainingSeconds);
  return entry.value;
};

/**
 * Write a key to both tiers. Never rejects.
 * @param {string} key - Cache key.
 * @param {string} value - String value to store (JSON.stringify beforehand).
 * @param {number} ttlSeconds - Lifetime in seconds.
 * @returns {Promise<void>}
 */
export const writeCache = async (key, value, ttlSeconds) => {
  await Promise.all([cacheSet(key, value, ttlSeconds), mongoSet(key, value, ttlSeconds)]);
};
