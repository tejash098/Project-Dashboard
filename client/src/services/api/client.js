import axios from "axios";
import {
  isServerAwake,
  markServerAnswered,
  waitForServer,
} from "./serverWaker";
import { startRequest, endRequest } from "./slowRequestMonitor";

/**
 * How long to wait before giving up on a request, re-sends included.
 *
 * Deliberately generous. The API runs on a free instance that spins down when
 * idle, and a cold start can take about a minute, so a conventional 10-30s
 * ceiling would abort exactly the requests the cold-start toast exists to sit
 * through. 90s clears the worst case while still letting a genuinely dead server
 * fail with a real error, which axios's default (no timeout at all) never does:
 * it just hangs forever.
 */
const REQUEST_TIMEOUT_MS = 90_000;

/**
 * Least time a re-sent GET gets to answer, however late the server woke up.
 * Without it, a server that wakes at 88s would be given two seconds to reply.
 */
const MIN_RESEND_TIMEOUT_MS = 15_000;

/**
 * How many times one GET is re-sent. Each re-send follows a successful check, so
 * one is normally enough. The cap stops a request that fails on its own, while
 * the server is up, from looping until the time runs out.
 */
const MAX_RESENDS = 3;

/** Shown when a page's data never arrived. Pages print `err.message` as is. */
const LOAD_FAILED_MESSAGE =
  "The server didn't respond. Refresh the page to try again.";

/** Shown when a write failed: a refresh would throw away what was typed. */
const WRITE_FAILED_MESSAGE = "The server didn't respond. Please try again.";

/**
 * Whether a failed request should be re-sent. Only GETs (safe to repeat) that
 * got no response at all: connection refused, DNS, network down, or the host's
 * own error page during a cold start, which carries no CORS headers and so
 * reaches us as a network error. Excluded: timeouts, which already waited 90s;
 * cancellations, which aren't failures; and any HTTP status, since the server
 * answered and repeating won't change that (our 503 means "GitHub rate limit,
 * try in an hour").
 * @param {import("axios").AxiosError} error - The rejected request.
 * @returns {boolean} True when another attempt is worthwhile.
 */
const shouldRetry = (error) =>
  error.config?.method === "get" &&
  !error.response &&
  !axios.isCancel(error) &&
  error.code !== "ECONNABORTED" &&
  error.code !== "ETIMEDOUT" &&
  (error.config.resends ?? 0) < MAX_RESENDS;

/**
 * Shared axios instance for the whole API. The base URL comes from
 * SERVER_BASE_URL, exposed to the client via the `SERVER_` envPrefix in
 * vite.config.js. The API wraps payloads as `{ status, data }`, and axios nests
 * the HTTP body under `res.data` — so the payload lives at `res.data.data`.
 *
 * Resource modules (project.js, auth.js, feedback.js) import this instance so
 * the interceptors below apply uniformly to every request.
 */
const api = axios.create({
  baseURL: import.meta.env.SERVER_BASE_URL,
  timeout: REQUEST_TIMEOUT_MS,
});

/** localStorage keys for the persisted auth session. */
export const AUTH_TOKEN_KEY = "auth_token";
export const AUTH_ADMIN_KEY = "auth_admin";

/**
 * Request interceptor: attach the bearer token to every outgoing request, and
 * hold writes until the server is awake.
 * We read the token from localStorage (not React state) so this module stays free
 * of React imports and avoids a circular dependency with AuthContext: the context
 * writes the token to storage, this interceptor reads it back.
 */
api.interceptors.request.use(async (config) => {
  // First send only. A re-sent GET comes through here again, but it is still the
  // same wait: restarting the clock would keep the toast from ever appearing.
  if (config.startedAt === undefined) {
    config.startedAt = Date.now();
    startRequest();
  }

  // A write can't be re-sent after a failure: it may have arrived before the
  // connection dropped, and repeating it could create a duplicate. So if the
  // server may be asleep, make sure it is up first, then send exactly once.
  if (config.method !== "get" && !isServerAwake()) {
    const awake = await waitForServer(config.startedAt + REQUEST_TIMEOUT_MS);
    if (!awake) {
      // Lands in the response interceptor below, like any other failure.
      throw new axios.AxiosError(
        "Server did not wake up",
        axios.AxiosError.ERR_NETWORK,
        config,
      );
    }
  }

  const token = localStorage.getItem(AUTH_TOKEN_KEY);
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  // Trace every outgoing request + whether it carries auth (never log the token).
  console.log(
    `[api] → ${config.method?.toUpperCase()} ${config.url} ${token ? "(auth)" : "(anon)"}`,
  );
  return config;
});

/**
 * Response interceptor: once the server is up, re-sends GETs that never reached
 * it (see shouldRetry). On a 401 (missing/expired/invalid token) it clears the
 * persisted session and broadcasts `auth:unauthorized` so AuthContext can flip
 * the app back to a logged-out state. The rejection still propagates so the
 * calling code can handle the error too.
 */
api.interceptors.response.use(
  (res) => {
    markServerAnswered();
    endRequest({ reached: true });
    console.log(`[api] ← ${res.status} ${res.config.url}`);
    return res;
  },
  async (error) => {
    const status = error.response?.status;
    if (error.response) markServerAnswered();
    console.error(
      `[api] ✕ ${status ?? "network"} ${error.config?.url ?? ""}: ${error.message}`,
    );

    // Server not reachable yet: wait until it is, then re-send. Returning the
    // re-sent request makes it the caller's result, so a page just keeps showing
    // "Loading…" and then its data. The wait is still running, so endRequest is
    // left to whichever attempt settles last.
    if (shouldRetry(error)) {
      const deadline = error.config.startedAt + REQUEST_TIMEOUT_MS;
      if (await waitForServer(deadline)) {
        const resends = (error.config.resends ?? 0) + 1;
        console.warn(`[api] server is up, re-sending ${error.config.url} (${resends})`);
        return api({
          ...error.config,
          resends,
          timeout: Math.max(MIN_RESEND_TIMEOUT_MS, deadline - Date.now()),
        });
      }
    }

    // Settled for good. A failure ends the wait too, so this runs before any of
    // the status branches below.
    endRequest({ reached: Boolean(error.response) });

    if (status === 401) {
      console.warn("[api] 401 → clearing session, broadcasting auth:unauthorized");
      localStorage.removeItem(AUTH_TOKEN_KEY);
      localStorage.removeItem(AUTH_ADMIN_KEY);
      window.dispatchEvent(new Event("auth:unauthorized"));
    }
    // Rate-limited — broadcast so ToastProvider can show the server's message
    // without every page needing its own 429 handler.
    if (status === 429) {
      const message =
        error.response?.data?.message || "Too many requests. Please slow down.";
      console.warn(`[api] 429 → rate limited: ${message}`);
      window.dispatchEvent(
        new CustomEvent("api:rate-limited", { detail: { message } }),
      );
    }
    // Timed out, or no response at all: the server is unreachable rather than
    // refusing us, so there is no status and no server message to surface. Say
    // so in plain language, in the toast and in the error itself, because pages
    // fall back to `err.message` and would otherwise print axios's raw "Network
    // Error". A cancelled request is excluded: it also carries no response, but
    // nothing went wrong.
    if (
      !axios.isCancel(error) &&
      (error.code === "ECONNABORTED" || !error.response)
    ) {
      const isLoad = error.config?.method === "get";
      error.message = isLoad ? LOAD_FAILED_MESSAGE : WRITE_FAILED_MESSAGE;
      console.warn("[api] unreachable → broadcasting api:unreachable");
      window.dispatchEvent(
        new CustomEvent("api:unreachable", {
          detail: { message: error.message, canRefresh: isLoad },
        }),
      );
    }
    return Promise.reject(error);
  },
);

export default api;
