import { isServerAwake } from "./serverWaker";

/**
 * Tracks how long the app has had API traffic in flight, so the UI can explain a
 * cold start rather than showing a silent "Loading…" for the better part of a
 * minute. The API runs on a free instance that spins down after ~15 minutes idle
 * and takes 30-60s to wake; nothing else in the app tells a visitor that this is
 * what they are waiting for, so a slow first load reads as a broken app.
 *
 * Framework-free by design: the axios interceptors that drive it run outside
 * React, so progress is broadcast as CustomEvents on `window` and picked up by
 * useSlowServerToast — the same bridge pattern as `api:rate-limited`.
 */

/**
 * What the visitor is told, and when, counted from the first waiting request.
 * "waiting" explains the delay; "unreachable" says it is taking too long and
 * offers a refresh. Its toast lasts until the third step, which goes back to
 * "waiting" so that the page is never silent while requests are still out.
 *
 * When the server is known to be up, every step is announced as "busy" instead:
 * a screenshot capture or a chat answer can take this long on a healthy server,
 * and calling that a network error would invite a refresh that cancels it.
 */
const STAGES = [
  { afterMs: 15_000, stage: "waiting" },
  { afterMs: 30_000, stage: "unreachable" },
  { afterMs: 60_000, stage: "waiting" },
];

/** Requests currently waiting for an answer. */
let pending = 0;

/** Last stage announced during the current run of traffic; null before the first. */
let announced = null;

/** Handles for the scheduled stages; empty whenever nothing is scheduled. */
let timers = [];

/** When the current run of continuous traffic began (epoch ms). */
let slowSince = 0;

/** Cancel every stage that has not been announced yet. */
const clearTimers = () => {
  timers.forEach(clearTimeout);
  timers = [];
};

/**
 * Announce a stage, or "busy" in its place when the server is up.
 *
 * @param {"waiting"|"unreachable"} asleepStage - Stage to announce otherwise.
 */
const emitSlow = (asleepStage) => {
  const stage = isServerAwake() ? "busy" : asleepStage;
  announced = stage;
  console.warn(`[api] slow request → stage: ${stage}`);
  window.dispatchEvent(
    new CustomEvent("api:slow", { detail: { stage, since: slowSince } }),
  );
};

/**
 * Record a request leaving the client. Call once per request: a re-send after a
 * failed attempt continues the same wait.
 *
 * @returns {void}
 */
export const startRequest = () => {
  pending += 1;
  // Only the 0 -> 1 transition starts the clock. A page load fires several
  // requests at once and a cold start stalls all of them, so the wait is
  // measured from the first — re-anchoring on each new request would keep
  // pushing the deadline out and the toast would never appear.
  if (pending > 1) return;

  slowSince = Date.now();
  timers = STAGES.map(({ afterMs, stage }) =>
    setTimeout(() => emitSlow(stage), afterMs),
  );
};

/**
 * Record a request settling for good, successfully or not. An error still ends
 * the wait.
 *
 * @param {Object} result
 * @param {boolean} result.reached - Whether the server answered (an error status
 *   counts), so the toast only announces "awake" when that is true.
 * @returns {void}
 */
export const endRequest = ({ reached }) => {
  // Floor at zero: an `endRequest` without a matching `startRequest` would
  // otherwise drive the counter negative and wedge the clock permanently off.
  pending = Math.max(0, pending - 1);
  if (pending > 0) return;

  clearTimers();

  // Nothing was ever announced: everything settled before the first stage, so
  // stay silent rather than flashing a toast nobody had time to read.
  if (announced === null) return;

  const stage = announced;
  announced = null;
  const durationMs = Date.now() - slowSince;
  console.log(`[api] slow request resolved after ${durationMs}ms`);
  window.dispatchEvent(
    new CustomEvent("api:slow-resolved", {
      detail: { stage, reached, durationMs },
    }),
  );
};

/**
 * Clear all module state. Exists for tests, which share this module across cases
 * and would otherwise leak a pending count or a live timer between them.
 *
 * @returns {void}
 */
export const resetSlowRequestMonitor = () => {
  clearTimers();
  pending = 0;
  announced = null;
  slowSince = 0;
};
