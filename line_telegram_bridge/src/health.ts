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
  status: LineStatus | "unknown" = "unknown";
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
    if (status === "disconnected") {
      // A dead session also disconnects; keep reporting it as the session problem.
      if (previous === "session_lost") return;
      this.status = status;
      if (previous !== "disconnected" && !this.#notified) {
        this.#timer = this.#clock.setTimeout(() => {
          this.#notified = true;
          this.#notify("⚠️ การเชื่อมต่อ LINE หลุดมาเกิน 5 นาทีแล้ว กำลังพยายามต่อใหม่");
        }, DISCONNECT_NOTICE_MS);
      }
      return;
    }
    this.status = status;
    this.stop();
    if (status === "session_lost") {
      if (previous !== "session_lost") {
        this.#notified = true;
        this.#notify("⚠️ เซสชัน LINE หลุด ใช้ /login เพื่อเข้าสู่ระบบใหม่");
      }
      return;
    }
    if (this.#notified) {
      this.#notified = false;
      this.#notify("✅ เชื่อมต่อ LINE ได้อีกครั้งแล้ว");
    }
  }

  /** A login replaced the dead session: from here on this is an ordinary connection. */
  loggedIn(): void {
    if (this.status !== "session_lost") return;
    this.status = "unknown";
    this.#notified = false;
  }

  stop(): void {
    this.#clock.clearTimeout(this.#timer);
  }
}
