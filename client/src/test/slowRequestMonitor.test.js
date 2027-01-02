import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  startRequest,
  endRequest,
  resetSlowRequestMonitor,
} from "../services/api/slowRequestMonitor.js";
import { markServerAnswered, resetServerWaker } from "../services/api/serverWaker.js";

/**
 * Pull the slow-request CustomEvents out of a dispatchEvent spy, so assertions
 * read as "what did the user's toast see" rather than poking at call indices.
 * Ignores anything else the app might broadcast on window.
 *
 * @param {import("vitest").MockInstance} spy - The dispatchEvent spy.
 * @returns {{ type: string, detail: Object }[]} Events in dispatch order.
 */
const slowEvents = (spy) =>
  spy.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type.startsWith("api:slow"))
    .map((event) => ({ type: event.type, detail: event.detail }));

/**
 * The monitor is what decides whether a visitor is told the server is waking up.
 * Its whole job is timing, and the timings are invisible in the UI until they
 * are wrong — a clock that re-anchors on every request never fires at all, and
 * one that fires too eagerly nags on every ordinary page load. These cases pin
 * both edges.
 */
describe("slowRequestMonitor", () => {
  let dispatch;

  beforeEach(() => {
    vi.useFakeTimers();
    // Module state is shared across cases; a leaked pending count or live timer
    // would silently corrupt the next test.
    resetSlowRequestMonitor();
    resetServerWaker();
    dispatch = vi.spyOn(window, "dispatchEvent");
  });

  afterEach(() => {
    vi.useRealTimers();
    dispatch.mockRestore();
  });

  it("stays silent for a request that settles before the first stage", () => {
    startRequest();
    vi.advanceTimersByTime(14_000);
    endRequest({ reached: true });
    vi.advanceTimersByTime(60_000);

    // A toast that flashes up after the page has already loaded is worse than
    // no toast, so nothing at all should be broadcast here.
    expect(slowEvents(dispatch)).toEqual([]);
  });

  it("announces the wait at 15s, the missing answer at 30s, the wait again at 60s", () => {
    startRequest();
    const stages = () => slowEvents(dispatch).map((e) => e.detail.stage);

    vi.advanceTimersByTime(14_999);
    expect(stages()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(stages()).toEqual(["waiting"]);
    vi.advanceTimersByTime(15_000);
    expect(stages()).toEqual(["waiting", "unreachable"]);
    vi.advanceTimersByTime(30_000);
    expect(stages()).toEqual(["waiting", "unreachable", "waiting"]);
  });

  it("only calls it busy when the server is known to be up", () => {
    // e.g. a 35-second screenshot capture: slow, but nothing is wrong, and
    // "network error" with a Refresh button would invite cancelling it.
    markServerAnswered();
    startRequest();
    vi.advanceTimersByTime(30_000);

    expect(slowEvents(dispatch).map((e) => e.detail.stage)).toEqual(["busy", "busy"]);
  });

  it("sends the start timestamp so the toast can show elapsed time", () => {
    startRequest();
    vi.advanceTimersByTime(60_000);

    // Same anchor for every stage: the counter measures the whole wait, not the
    // time since the message changed.
    const since = Date.now() - 60_000;
    expect(slowEvents(dispatch).map((e) => e.detail.since)).toEqual([since, since, since]);
  });

  it("anchors the clock to the first request, not the most recent one", () => {
    startRequest();
    vi.advanceTimersByTime(10_000);
    // A second request joining a stalled batch must not push the deadline out;
    // on a cold start every page load does exactly this.
    startRequest();
    vi.advanceTimersByTime(5_000);

    expect(slowEvents(dispatch).map((e) => e.detail.stage)).toEqual(["waiting"]);
  });

  it("resolves once traffic drains, and says whether the server answered", () => {
    startRequest();
    startRequest();
    vi.advanceTimersByTime(20_000);
    const resolved = () =>
      slowEvents(dispatch).filter((e) => e.type === "api:slow-resolved");

    // Still one request outstanding, so the wait isn't over yet.
    endRequest({ reached: true });
    expect(resolved()).toEqual([]);

    endRequest({ reached: false });
    expect(resolved().map((e) => e.detail)).toEqual([
      { stage: "waiting", reached: false, durationMs: 20_000 },
    ]);
  });

  it("never trips on back-to-back requests that each finish quickly", () => {
    // Sequential fast calls drop the in-flight count to zero in between, which
    // resets the clock: six of them spanning 60s must not look like a stall.
    for (let i = 0; i < 6; i += 1) {
      startRequest();
      vi.advanceTimersByTime(10_000);
      endRequest({ reached: true });
    }

    expect(slowEvents(dispatch)).toEqual([]);
  });

  it("ignores an unmatched endRequest instead of wedging the counter", () => {
    // A stray end would otherwise drive the count negative, leaving the next
    // startRequest at zero-plus-one but the clock never armed.
    endRequest({ reached: true });
    startRequest();
    vi.advanceTimersByTime(15_000);

    expect(slowEvents(dispatch).map((e) => e.detail.stage)).toEqual(["waiting"]);
  });
});
