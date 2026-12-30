import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

/**
 * The two-tier cache exists so losing Redis costs a MongoDB read, not a full
 * GitHub fan-out — and so losing either store never fails a request. Redis is
 * stubbed at its wrapper (which already turns every failure into a miss);
 * MongoDB is real, because the expiry filter and upsert are what need testing.
 */
const { mockGet, mockSet } = vi.hoisted(() => ({ mockGet: vi.fn(), mockSet: vi.fn() }));

vi.mock("../config/redis.js", () => ({ cacheGet: mockGet, cacheSet: mockSet }));

const { readCache, writeCache } = await import("../services/cache.js");
const CacheEntry = (await import("../models/CacheEntry.js")).default;

const KEY = "github:lang-stats:someone";

/** Store an entry directly in MongoDB, expiring `seconds` from now. */
const seed = (value, seconds) =>
  CacheEntry.create({ key: KEY, value, expiresAt: new Date(Date.now() + seconds * 1000) });

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await CacheEntry.init(); // indexes built before any test relies on them
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await CacheEntry.deleteMany({});
  // Redis down by default: reads miss, writes are no-ops.
  mockGet.mockReset().mockResolvedValue(null);
  mockSet.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readCache", () => {
  it("answers from Redis without touching MongoDB", async () => {
    mockGet.mockResolvedValue("from-redis");
    const findOne = vi.spyOn(CacheEntry, "findOne");

    expect(await readCache(KEY)).toBe("from-redis");
    expect(findOne).not.toHaveBeenCalled();
  });

  it("falls back to MongoDB when Redis misses", async () => {
    await seed("from-mongo", 3600);

    expect(await readCache(KEY)).toBe("from-mongo");
  });

  it("copies a MongoDB hit back to Redis with only its remaining lifetime", async () => {
    await seed("from-mongo", 100);

    await readCache(KEY);

    expect(mockSet).toHaveBeenCalledTimes(1);
    const [key, value, ttl] = mockSet.mock.calls[0];
    expect([key, value]).toEqual([KEY, "from-mongo"]);
    expect(ttl).toBeGreaterThan(90);
    expect(ttl).toBeLessThanOrEqual(100);
  });

  it("ignores an expired entry the TTL sweep has not removed yet", async () => {
    await seed("stale", -5);

    expect(await readCache(KEY)).toBeNull();
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("reads as a miss when MongoDB fails too", async () => {
    vi.spyOn(CacheEntry, "findOne").mockImplementation(() => {
      throw new Error("mongo down");
    });

    expect(await readCache(KEY)).toBeNull();
  });
});

describe("writeCache", () => {
  it("stores in both tiers and replaces the previous value", async () => {
    await writeCache(KEY, "old", 60);
    await writeCache(KEY, "new", 60);

    expect(mockSet).toHaveBeenLastCalledWith(KEY, "new", 60);
    const entries = await CacheEntry.find({ key: KEY });
    expect(entries.map((entry) => entry.value)).toEqual(["new"]);
  });

  it("still writes Redis, and does not reject, when MongoDB fails", async () => {
    vi.spyOn(CacheEntry, "updateOne").mockRejectedValue(new Error("mongo down"));

    await expect(writeCache(KEY, "value", 60)).resolves.toBeUndefined();
    expect(mockSet).toHaveBeenCalledWith(KEY, "value", 60);
  });
});

describe("with MongoDB disconnected", () => {
  // Mongoose would otherwise queue these for 10s before failing.
  it("skips it instead of waiting for a connection", async () => {
    vi.spyOn(mongoose.connection, "readyState", "get").mockReturnValue(0);
    const findOne = vi.spyOn(CacheEntry, "findOne");
    const updateOne = vi.spyOn(CacheEntry, "updateOne");

    expect(await readCache(KEY)).toBeNull();
    await writeCache(KEY, "value", 60);

    expect(findOne).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
  });
});
