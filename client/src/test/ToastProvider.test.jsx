import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import ToastProvider from "../context/ToastProvider.jsx";

/** Mirrors TOAST_TTL in ToastProvider — how long a normal toast lives. */
const TOAST_TTL = 3500;

/**
 * Fire one of the CustomEvents the axios interceptors broadcast. Wrapped in
 * `act` because the listener sets state synchronously.
 *
 * @param {string} type - Event name, e.g. "api:slow".
 * @param {Object} [detail] - Event detail payload.
 */
const emit = (type, detail) => {
  act(() => {
    window.dispatchEvent(new CustomEvent(type, { detail }));
  });
};

/** Advance fake timers inside `act` so React flushes the resulting renders. */
const advance = (ms) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

/**
 * The cold-start advisory is the one toast in the app that changes while it is
 * on screen: it explains the wait, turns into an error with a Refresh button, and
 * ends in a sign-off. Each of those transitions has a way to look broken, such as
 * stacking a second toast, auto-dismissing mid-wait, or leaving a stale one
 * behind, and none of it is visible from the monitor's unit tests, which only
 * check timings.
 */
describe("ToastProvider — cold-start advisory", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <div />
      </ToastProvider>,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("explains the wait and stays up past the normal auto-dismiss", () => {
    emit("api:slow", { stage: "waiting", since: Date.now() });
    expect(screen.getByRole("status")).toHaveTextContent("The server is taking time to start");
    expect(screen.getByRole("status")).toHaveTextContent("free plan that stops when idle");

    // `duration: null`: a toast that vanished mid-wait would leave the visitor
    // back where they started, staring at a silent "Loading…".
    advance(TOAST_TTL * 3);
    expect(screen.getByRole("status")).toHaveTextContent("The server is taking time to start");
  });

  it("ticks the elapsed counter while the wait continues", () => {
    emit("api:slow", { stage: "waiting", since: Date.now() - 15_000 });

    // Seeded from the real elapsed time, not zero: the counter appears partway
    // into the wait and would understate it by restarting the clock.
    expect(screen.getByRole("status")).toHaveTextContent("(15s)");

    advance(3000);
    expect(screen.getByRole("status")).toHaveTextContent("(18s)");
  });

  it("hides the counter from assistive tech so it isn't re-announced", () => {
    emit("api:slow", { stage: "waiting", since: Date.now() });

    // Each toast is a role=status live region. An exposed per-second counter
    // would make a screen reader repeat the toast for the whole cold start.
    // Matched by its text rather than the attribute, so the spinner — which
    // lucide already marks aria-hidden — can't satisfy this by accident.
    expect(screen.getByText(/\(\d+s\)/)).toHaveAttribute("aria-hidden", "true");
  });

  it("turns into an error with a Refresh button for 30 seconds", () => {
    const since = Date.now();
    emit("api:slow", { stage: "waiting", since });
    emit("api:slow", { stage: "unreachable", since });

    // One slot, not two: every stage shares a key, so each replaces the last.
    const toasts = screen.getAllByRole("status");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toHaveTextContent("Network error");
    expect(toasts[0]).toHaveTextContent("Still trying in the background");

    advance(29_999);
    expect(screen.getByRole("button", { name: "Refresh page" })).toBeInTheDocument();
    advance(1);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("reloads the page from the Refresh button", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    emit("api:slow", { stage: "unreachable", since: Date.now() });

    fireEvent.click(screen.getByRole("button", { name: "Refresh page" }));

    expect(reload).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("swaps to a sign-off that then dismisses itself", () => {
    emit("api:slow", { stage: "waiting", since: Date.now() });
    emit("api:slow-resolved", { stage: "waiting", reached: true });

    const toasts = screen.getAllByRole("status");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toHaveTextContent("Server's awake");

    // Reusing the key must not inherit the waiting toast's pinned-open state.
    advance(TOAST_TTL + 100);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("calls a slow request on a healthy server slow, with no error or sign-off", () => {
    emit("api:slow", { stage: "busy", since: Date.now() });
    expect(screen.getByRole("status")).toHaveTextContent("longer than usual");
    expect(screen.queryByRole("button", { name: "Refresh page" })).not.toBeInTheDocument();

    // The server never slept, so "Server's awake" would make no sense.
    emit("api:slow-resolved", { stage: "busy", reached: true });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("ends on one error toast when several loads give up together", () => {
    emit("api:slow", { stage: "waiting", since: Date.now() });
    emit("api:unreachable", { message: "No answer.", canRefresh: true });
    emit("api:slow-resolved", { stage: "waiting", reached: false });
    emit("api:unreachable", { message: "No answer.", canRefresh: true });

    const toasts = screen.getAllByRole("status");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toHaveTextContent("No answer.");
    expect(screen.getByRole("button", { name: "Refresh page" })).toBeInTheDocument();
  });

  it("offers no Refresh after a failed save, which would lose the form", () => {
    emit("api:unreachable", { message: "Please try again.", canRefresh: false });

    expect(screen.getByRole("status")).toHaveTextContent("Please try again.");
    expect(screen.queryByRole("button", { name: "Refresh page" })).not.toBeInTheDocument();
  });

  it("still auto-dismisses ordinary keyless toasts on the default TTL", () => {
    // Regression guard for the timer rework: the 18 existing call sites pass
    // neither a key nor a duration and must behave exactly as they always have.
    emit("api:rate-limited", { message: "Too many requests." });
    expect(screen.getByRole("status")).toHaveTextContent("Too many requests.");

    advance(TOAST_TTL + 100);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
