import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import axios from "axios";
import {
  isServerAwake,
  resetServerWaker,
  waitForServer,
} from "../services/api/serverWaker.js";

/**
 * The check is what turns "the server is asleep" into "the server is up, re-send".
 * These cases pin that it stops when it should, that a page full of waiting
 * requests costs one check at a time, and that a hanging check can't outlive the
 * caller's deadline.
 */
describe("serverWaker", () => {
  let get;

  beforeEach(() => {
    vi.useFakeTimers();
    resetServerWaker();
    get = vi.spyOn(axios, "get");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("checks every 3s until the server answers", async () => {
    get
      .mockRejectedValueOnce(new Error("Network Error"))
      .mockRejectedValueOnce(new Error("Network Error"))
      .mockResolvedValue({ status: 200 });

    const waiting = waitForServer(Date.now() + 90_000);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(get).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("shares one check between every waiting caller", async () => {
    get.mockRejectedValueOnce(new Error("Network Error")).mockResolvedValue({ status: 200 });

    const deadline = Date.now() + 90_000;
    const all = Promise.all([1, 2, 3].map(() => waitForServer(deadline)));
    await vi.advanceTimersByTimeAsync(3_000);

    await expect(all).resolves.toEqual([true, true, true]);
    // Three callers, two rounds: without sharing this would be six requests.
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("gives up at the deadline and stops checking", async () => {
    get.mockRejectedValue(new Error("Network Error"));

    const waiting = waitForServer(Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(waiting).resolves.toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    const calls = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(calls);
  });

  it("gives up at the deadline even while a check hangs", async () => {
    get.mockReturnValue(new Promise(() => {}));

    const waiting = waitForServer(Date.now() + 8_000);
    await vi.advanceTimersByTimeAsync(8_000);

    await expect(waiting).resolves.toBe(false);
  });

  it("remembers an answer for 10 minutes, and forgets it after a failed check", async () => {
    get.mockResolvedValueOnce({ status: 200 });
    expect(isServerAwake()).toBe(false);

    await waitForServer(Date.now() + 90_000);
    expect(isServerAwake()).toBe(true);
    // The instance sleeps after 15 idle minutes, so this must expire before then.
    vi.advanceTimersByTime(10 * 60_000);
    expect(isServerAwake()).toBe(false);

    get.mockResolvedValueOnce({ status: 200 });
    await waitForServer(Date.now() + 90_000);
    get.mockRejectedValue(new Error("Network Error"));
    waitForServer(Date.now() + 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerAwake()).toBe(false);
  });
});
