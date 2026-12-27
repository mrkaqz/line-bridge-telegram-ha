import type { LineStatus } from "./line/port.ts";

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export const DISCONNECT_NOTICE_MS = 5 * 60_000;

export class Health {
  status: LineStatus | "unknown" | "logged_out" = "unknown";
  #clock: Clock;
  #notify: (text: string) => void;
  #timer: unknown;
  #notified = false;

  constructor(clock: Clock, notify: (text: string) => void) {
    this.#clock = clock;
    this.#notify = notify;
  }

  update(status: LineStatus): void {
    const previous = this.status;
    // after a logout only a new connection is news
    if (previous === "logged_out" && status !== "connected") return;
    if (status === "disconnected") {
      // A dead session also disconnects; keep reporting it as the session problem.
      if (previous === "session_lost") return;
      this.status = status;
      if (previous !== "disconnected" && !this.#notified) {
        this.#timer = this.#clock.setTimeout(() => {
          this.#notified = true;
          this.#notify("⚠️ LINE has been disconnected for over 5 minutes. Still trying to reconnect");
        }, DISCONNECT_NOTICE_MS);
      }
      return;
    }
    this.status = status;
    this.stop();
    if (status === "session_lost") {
      if (previous !== "session_lost") {
        this.#notified = true;
        this.#notify("⚠️ LINE session lost. Use /login to log in again");
      }
      return;
    }
    if (this.#notified) {
      this.#notified = false;
      this.#notify("✅ LINE is connected again");
    }
  }

  /** A login replaced the dead session: from here on this is an ordinary connection. */
  loggedIn(): void {
    if (this.status !== "session_lost" && this.status !== "logged_out") return;
    this.status = "unknown";
    this.#notified = false;
  }

  /** The owner asked for it, so there is nothing to report. */
  loggedOut(): void {
    this.stop();
    this.#notified = false;
    this.status = "logged_out";
  }

  stop(): void {
    this.#clock.clearTimeout(this.#timer);
  }
}
