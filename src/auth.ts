import { createHash, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.js";

export type Principal = { kind: "admin" } | { kind: "bot"; bot: string };

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Compares hashes so the check takes the same time whatever the token length. */
function same(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export function bearerToken(header: string | null | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1];
}

/** Checks every token (no early return) and says who is calling, or undefined. */
export function identify(config: Config, token: string | undefined): Principal | undefined {
  if (!token) return undefined;
  let found: Principal | undefined;
  if (same(token, config.adminToken)) found = { kind: "admin" };
  for (const bot of config.bots) {
    if (bot.token && same(token, bot.token)) found = { kind: "bot", bot: bot.name };
  }
  return found;
}
