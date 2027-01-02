import axios from "axios";

/**
 * Finds out when the API is awake.
 *
 * The API runs on a free instance that stops after 15 idle minutes and takes
 * about a minute to start again. Until then requests fail or hang, so the client
 * asks the cheapest endpoint (`/status`) every few seconds and re-sends its real
 * requests once that answers.
 *
 * Uses bare `axios` rather than the shared client on purpose: that client's
 * interceptors call into this module, and a check is not a request the visitor is
 * waiting for, so it must not drive the slow-server toast.
 */

/** Pause after a failed check before the next one. */
const CHECK_INTERVAL_MS = 3_000;

/** Give up on one check after this long, in case the connection just hangs. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * How long one answer counts as proof that the server is up. Shorter than the 15
 * idle minutes after which the instance stops, so "recently" never means "asleep".
 */
const AWAKE_FOR_MS = 10 * 60_000;

/** When the server last answered anything (epoch ms); 0 until it first does. */
let lastAnswerAt = 0;

/** The check in progress, shared by every caller; null when none is running. */
let runningCheck = null;

/**
 * Record that the server answered, whatever it said.
 * @returns {void}
 */
export const markServerAnswered = () => {
  lastAnswerAt = Date.now();
};

/**
 * Whether the server has answered recently enough to assume it is still up.
 * @returns {boolean} True when nothing needs checking before a request.
 */
export const isServerAwake = () => Date.now() - lastAnswerAt < AWAKE_FOR_MS;

/**
 * Ask `/status` once. A failed check only settles after the pause, so callers can
 * loop on this without spacing the checks out themselves.
 * @returns {Promise<boolean>} True once the server has answered.
 */
const checkOnce = async () => {
  try {
    await axios.get("/status", {
      baseURL: import.meta.env.SERVER_BASE_URL,
      timeout: CHECK_TIMEOUT_MS,
      // Anything below 500 came from our app (a 429 included), so it is running.
      // A 5xx can be the host's own "not ready yet" page.
      validateStatus: (status) => status < 500,
    });
    markServerAnswered();
    return true;
  } catch (error) {
    console.warn(`[serverWaker] not up yet: ${error.message}`);
    // Whatever it answered earlier, it isn't answering now.
    lastAnswerAt = 0;
    await new Promise((resolve) => setTimeout(resolve, CHECK_INTERVAL_MS));
    return false;
  }
};

/**
 * Wait until the server answers, or until `deadline`.
 *
 * A page load fires several requests and a cold start fails all of them. They
 * share one check at a time, which keeps the traffic (and the per-IP rate limit)
 * independent of how many requests are waiting.
 * @param {number} deadline - Epoch ms at which to give up.
 * @returns {Promise<boolean>} True when the server is up, false when time ran out.
 */
export const waitForServer = (deadline) =>
  new Promise((resolve) => {
    // Its own timer, so a hanging check can't hold a caller past its deadline.
    const expiry = setTimeout(() => resolve(false), deadline - Date.now());

    (async () => {
      while (Date.now() < deadline) {
        runningCheck ??= checkOnce().finally(() => {
          runningCheck = null;
        });
        if (await runningCheck) {
          clearTimeout(expiry);
          resolve(true);
          return;
        }
      }
    })();
  });

/**
 * Clear all module state. Exists for tests, which share this module across cases.
 * @returns {void}
 */
export const resetServerWaker = () => {
  lastAnswerAt = 0;
  runningCheck = null;
};
