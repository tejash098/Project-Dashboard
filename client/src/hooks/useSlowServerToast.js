import { useEffect } from "react";

/**
 * Stable id shared by every stage of the advisory and by the final error, so each
 * one replaces the last in place instead of stacking up. Several requests can
 * fail together, and they should still add up to one toast.
 */
const SLOW_TOAST_KEY = "api-slow";

/** How long (ms) a toast with the Refresh button stays up. */
const REFRESH_TOAST_TTL = 30_000;

/** The server is up but this request is slow, e.g. a screenshot capture. */
const BUSY_MESSAGE = "This is taking longer than usual…";

/** First notice that the server itself is what everyone is waiting for. */
const WAITING_MESSAGE = "The server is taking time to start…";

/** The reason, held to one sentence: it sits in the toast's narrow panel. */
const WAITING_DETAIL =
  "It runs on a free plan that stops when idle. Starting again takes up to a minute.";

/** Still no answer. Says what is wrong, and that nothing has been given up yet. */
const NO_ANSWER_MESSAGE = "Network error: the server hasn't responded yet.";
const NO_ANSWER_DETAIL =
  "Still trying in the background. The page will fill in by itself when it answers.";

/** Closes the loop, so a long wait ends with something rather than a blank gap. */
const SERVER_AWAKE_MESSAGE = "Server's awake, thanks for waiting.";

/** Fallback copy if the interceptor sends no message with `api:unreachable`. */
const UNREACHABLE_MESSAGE = "The server didn't respond. Please try again.";

/** The button on both error toasts. */
const REFRESH_ACTION = {
  label: "Refresh page",
  onClick: () => window.location.reload(),
};

/**
 * Turn the slow-request events broadcast by the axios interceptors into a single
 * escalating toast, so a cold start is explained instead of looking like a hang.
 *
 * The dispatchers are passed in rather than pulled from `useToast()` because
 * this runs inside ToastProvider itself, which cannot consume the context it is
 * in the middle of supplying.
 *
 * @param {(toast: Object) => string} addToast - Queue or update a toast.
 * @param {(id: string) => void} dismissToast - Remove a toast by id.
 * @returns {void}
 */
export const useSlowServerToast = (addToast, dismissToast) => {
  useEffect(() => {
    /** Show the current stage of the wait, replacing the previous one. */
    const onSlow = (e) => {
      const { stage, since } = e.detail ?? {};

      if (stage === "unreachable") {
        addToast({
          key: SLOW_TOAST_KEY,
          type: "error",
          message: NO_ANSWER_MESSAGE,
          detail: NO_ANSWER_DETAIL,
          action: REFRESH_ACTION,
          duration: REFRESH_TOAST_TTL,
        });
        return;
      }

      const isBusy = stage === "busy";
      addToast({
        key: SLOW_TOAST_KEY,
        type: "loading",
        message: isBusy ? BUSY_MESSAGE : WAITING_MESSAGE,
        detail: isBusy ? undefined : WAITING_DETAIL,
        // Drives the ticking counter: visible evidence of progress, which a
        // static message can't give during a 50-second wait.
        since,
        // Pinned: it goes when the wait ends or the next stage replaces it.
        duration: null,
      });
    };

    /** End the advisory once every request has settled. */
    const onResolved = (e) => {
      const { stage, reached } = e.detail ?? {};

      // Nothing woke up: either the server never answered (`api:unreachable`
      // follows with the error) or it was up all along and just slow.
      if (!reached || stage === "busy") {
        dismissToast(SLOW_TOAST_KEY);
        return;
      }

      // Same key, so this replaces the waiting toast in place and then
      // auto-dismisses on the default TTL.
      addToast({
        key: SLOW_TOAST_KEY,
        type: "success",
        message: SERVER_AWAKE_MESSAGE,
      });
    };

    /** Say so when a request was given up on. */
    const onUnreachable = (e) => {
      const { message, canRefresh } = e.detail ?? {};
      addToast({
        key: SLOW_TOAST_KEY,
        type: "error",
        message: message || UNREACHABLE_MESSAGE,
        // Only for failed loads. After a failed save the form still holds what
        // was typed, and a refresh would throw it away.
        ...(canRefresh && {
          action: REFRESH_ACTION,
          duration: REFRESH_TOAST_TTL,
        }),
      });
    };

    window.addEventListener("api:slow", onSlow);
    window.addEventListener("api:slow-resolved", onResolved);
    window.addEventListener("api:unreachable", onUnreachable);
    return () => {
      window.removeEventListener("api:slow", onSlow);
      window.removeEventListener("api:slow-resolved", onResolved);
      window.removeEventListener("api:unreachable", onUnreachable);
    };
  }, [addToast, dismissToast]);
};
