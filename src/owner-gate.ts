import { createHash, timingSafeEqual } from "node:crypto";

const LOCK_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

/** Compares hashes so the check takes the same time whatever the length. */
export function sameText(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

export type GateResult = "ok" | "wrong" | "locked";

/**
 * The owner password check, shared by the OAuth approval page and the setup page.
 * Five wrong passwords in 15 minutes lock both pages for the next 15 minutes.
 */
export class OwnerGate {
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(
    private password: string,
    private now: () => number = Date.now,
  ) {}

  check(typed: string): GateResult {
    const now = this.now();
    if (now < this.lockedUntil) return "locked";
    if (!sameText(typed, this.password)) {
      this.failures = this.failures.filter((at) => at > now - LOCK_WINDOW_MS);
      this.failures.push(now);
      if (this.failures.length >= MAX_FAILURES) {
        this.lockedUntil = now + LOCK_WINDOW_MS;
        this.failures = [];
      }
      return "wrong";
    }
    this.failures = [];
    return "ok";
  }
}
