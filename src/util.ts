import { ConnectorError } from "./types.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits between lease polls: grows from 60 ms towards 500 ms, with jitter so waiting callers don't move in step. */
export const pollDelay = (attempt: number) => Math.min(500, 60 * 1.5 ** Math.min(attempt, 12)) * (0.5 + Math.random());

/** Rejects when `p` takes longer than `ms`. `p` itself is not cancelled. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), ms)))]).finally(() => clearTimeout(timer));
}

/** Rejects as soon as `signal` aborts, so a store call inside a deadline can't outlive it. */
export function raceSignal<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ConnectorError("timeout", "The server took too long.", true));
  let onAbort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new ConnectorError("timeout", "The server took too long.", true));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}
