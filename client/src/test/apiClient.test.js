import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import axios, { AxiosError } from "axios";
import api from "../services/api/client.js";
import { markServerAnswered, resetServerWaker } from "../services/api/serverWaker.js";
import { resetSlowRequestMonitor } from "../services/api/slowRequestMonitor.js";

/** Epoch ms at which the simulated server comes up; Infinity: never. */
let upAt = Infinity;

/** Throw what the browser gives us while the server is asleep: no response. */
const failWhileAsleep = (config) => {
  if (Date.now() < upAt) {
    throw new AxiosError("Network Error", AxiosError.ERR_NETWORK, config);
  }
};

/**
 * Per-request axios adapter that fails with a network error until `upAt`, then
 * answers. Passed as request config, so every re-send hits it too.
 * @returns {import("vitest").Mock} The adapter, for counting attempts.
 */
const sleepyAdapter = () =>
  vi.fn(async (config) => {
    failWhileAsleep(config);
    return { data: { data: "ok" }, status: 200, statusText: "OK", headers: {}, config };
  });

/**
 * Events of one type seen by a dispatchEvent spy.
 * @param {import("vitest").MockInstance} spy - The dispatchEvent spy.
 * @param {string} type - Event name, e.g. "api:unreachable".
 * @returns {Object[]} Their `detail` payloads, in order.
 */
const details = (spy, type) =>
  spy.mock.calls.filter(([event]) => event.type === type).map(([event]) => event.detail);

/**
 * Pages fetch once on mount, so a page that loaded while the API was starting
 * used to end on "Network Error" after about 15 seconds of retries, although the
 * server needs up to a minute. These cases pin the wait: how long it lasts, what
 * is re-sent, and that the visitor gets one continuous explanation.
 */
describe("api client on a sleeping server", () => {
  let dispatch;
  let statusCheck;

  beforeEach(() => {
    vi.useFakeTimers();
    resetSlowRequestMonitor();
    resetServerWaker();
    upAt = Infinity;
    dispatch = vi.spyOn(window, "dispatchEvent");
    // The `/status` check uses bare axios, which is why it can be stubbed apart.
    statusCheck = vi.spyOn(axios, "get").mockImplementation(async () => {
      failWhileAsleep();
      return { status: 200 };
    });
    // Silence the interceptors' tracing.
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("delivers a page's data after a 50-second start, re-sending each GET once", async () => {
    upAt = Date.now() + 50_000;
    const projects = sleepyAdapter();
    const languages = sleepyAdapter();

    const pending = Promise.all([
      api.get("/projects", { adapter: projects }),
      api.get("/github/language-stats", { adapter: languages }),
    ]);
    await vi.advanceTimersByTimeAsync(53_000);
    const [first, second] = await pending;

    expect(first.data.data).toBe("ok");
    expect(second.data.data).toBe("ok");
    expect(projects).toHaveBeenCalledTimes(2);
    expect(languages).toHaveBeenCalledTimes(2);
    expect(details(dispatch, "api:unreachable")).toEqual([]);
  });

  it("keeps one clock running through the failed attempts", async () => {
    upAt = Date.now() + 50_000;
    const pending = api.get("/projects", { adapter: sleepyAdapter() });
    await vi.advanceTimersByTimeAsync(53_000);
    await pending;

    // A clock restarted by each failure would never reach its first stage.
    expect(details(dispatch, "api:slow").map((d) => d.stage)).toEqual([
      "waiting",
      "unreachable",
    ]);
    expect(details(dispatch, "api:slow-resolved")).toEqual([
      expect.objectContaining({ reached: true }),
    ]);
  });

  it("gives up after 90 seconds with a readable message", async () => {
    const adapter = sleepyAdapter();
    const pending = api.get("/projects", { adapter });
    // Attach the assertion before advancing, so the rejection is never unhandled.
    const assertion = expect(pending).rejects.toThrow(
      "The server didn't respond. Refresh the page to try again.",
    );

    await vi.advanceTimersByTimeAsync(89_999);
    expect(details(dispatch, "api:unreachable")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;

    expect(adapter).toHaveBeenCalledTimes(1);
    expect(details(dispatch, "api:unreachable")).toEqual([
      expect.objectContaining({ canRefresh: true }),
    ]);
    expect(details(dispatch, "api:slow-resolved")).toEqual([
      expect.objectContaining({ reached: false }),
    ]);
  });

  it("stops re-sending a GET that keeps failing while the server is up", async () => {
    statusCheck.mockResolvedValue({ status: 200 });
    const adapter = sleepyAdapter();

    await expect(api.get("/projects", { adapter })).rejects.toThrow("didn't respond");

    // One send plus three re-sends, not a tight loop until the 90s run out.
    expect(adapter).toHaveBeenCalledTimes(4);
  });

  it("holds a POST until the server is up, then sends it once", async () => {
    upAt = Date.now() + 20_000;
    const adapter = sleepyAdapter();

    const pending = api.post("/auth/login", {}, { adapter });
    await vi.advanceTimersByTimeAsync(19_000);
    expect(adapter).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3_000);
    await pending;
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it("never sends a POST to a server that did not wake up", async () => {
    const adapter = sleepyAdapter();
    const assertion = expect(api.post("/feedback", {}, { adapter })).rejects.toThrow(
      "The server didn't respond. Please try again.",
    );
    await vi.advanceTimersByTimeAsync(90_000);
    await assertion;

    expect(adapter).not.toHaveBeenCalled();
    // No Refresh button: it would throw away what was typed in the form.
    expect(details(dispatch, "api:unreachable")).toEqual([
      expect.objectContaining({ canRefresh: false }),
    ]);
  });

  it("sends a POST straight away when the server answered recently", async () => {
    upAt = 0;
    markServerAnswered();

    await api.post("/feedback", {}, { adapter: sleepyAdapter() });

    expect(statusCheck).not.toHaveBeenCalled();
  });

  it("never re-sends a POST that failed", async () => {
    // It may have reached the server before the connection dropped; repeating it
    // could create a duplicate.
    markServerAnswered();
    const adapter = sleepyAdapter();

    await expect(api.post("/feedback", {}, { adapter })).rejects.toThrow("didn't respond");

    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it("does not retry when the server answered with an error status", async () => {
    // Our 503 means "GitHub rate limit, try in an hour": repeating it in a few
    // seconds would only delay the message.
    const adapter = vi.fn(async (config) => {
      throw new AxiosError(
        "Request failed with status code 503",
        AxiosError.ERR_BAD_RESPONSE,
        config,
        null,
        { status: 503, data: { message: "rate limited" }, headers: {}, config },
      );
    });

    await expect(api.get("/github/language-stats", { adapter })).rejects.toThrow("503");

    expect(adapter).toHaveBeenCalledTimes(1);
    expect(statusCheck).not.toHaveBeenCalled();
  });
});
