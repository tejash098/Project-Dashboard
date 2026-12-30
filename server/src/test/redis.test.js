import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * Boot starts connectRedis without awaiting it, so nothing handles a rejection:
 * it must settle on its own and never reject or crash the process. These cases
 * pin those edges, plus the reconnect backoff.
 */
const { mockConfig, mockClient } = vi.hoisted(() => ({
  mockConfig: {
    redisHost: "redis.test",
    redisPort: 6379,
    redisUsername: "default",
    redisPassword: "not-a-real-password",
    redisConnectTimeoutMs: 3000,
  },
  mockClient: { on: vi.fn(), connect: vi.fn() },
}));

vi.mock("../config/env.js", () => ({ default: mockConfig }));
vi.mock("redis", () => ({ createClient: () => mockClient }));

const { connectRedis, reconnectDelay } = await import("../config/redis.js");

describe("reconnectDelay", () => {
  it("doubles from one second and levels off at a minute", () => {
    expect([0, 1, 2, 5].map(reconnectDelay)).toEqual([1000, 2000, 4000, 32000]);
    expect(reconnectDelay(6)).toBe(60000);
    // A host gone for days: the exponent overflows, the delay must not.
    expect(reconnectDelay(5000)).toBe(60000);
  });
});

describe("connectRedis", () => {
  let warn;
  let error;

  beforeEach(() => {
    vi.useFakeTimers();
    mockClient.connect.mockReset();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("resolves as soon as Redis is ready", async () => {
    mockClient.connect.mockResolvedValue(mockClient);

    await connectRedis();

    expect(warn).not.toHaveBeenCalled();
  });

  it("stops waiting at the timeout when connect never settles", async () => {
    // node-redis retries a bad host forever, so connect() may never settle.
    mockClient.connect.mockReturnValue(new Promise(() => {}));

    let done = false;
    const waiting = connectRedis().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("not ready after 3000ms"));
  });

  it("handles a connect failure that lands after the timeout", async () => {
    // Nothing awaits connect() once the timeout wins — an unhandled rejection
    // here would crash the process (and fail this test run).
    mockClient.connect.mockReturnValue(
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("WRONGPASS")), 5000);
      }),
    );

    const waiting = connectRedis();
    await vi.advanceTimersByTimeAsync(3000);
    await waiting;
    await vi.advanceTimersByTimeAsync(2000);

    expect(error).toHaveBeenCalledWith("[redis] initial connect failed:", "WRONGPASS");
  });
});
