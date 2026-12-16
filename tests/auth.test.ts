import { expect, test } from "vitest";
import { bearerToken, identify } from "../src/auth.js";
import type { Config } from "../src/config.js";

const config = {
  adminToken: "admin-token-aaaaaaaaaaaaaaaaaaaa",
  bots: [{ name: "vagas", token: "vagas-token-bbbbbbbbbbbbbbbbbbbb" }],
} as Config;

test("reads the bearer token from the header", () => {
  expect(bearerToken("Bearer abc")).toBe("abc");
  expect(bearerToken("bearer abc ")).toBe("abc");
  expect(bearerToken("Basic abc")).toBeUndefined();
  expect(bearerToken(undefined)).toBeUndefined();
});

test("tells admin, bot and stranger apart", () => {
  expect(identify(config, "admin-token-aaaaaaaaaaaaaaaaaaaa")).toEqual({ kind: "admin" });
  expect(identify(config, "vagas-token-bbbbbbbbbbbbbbbbbbbb")).toEqual({
    kind: "bot",
    bot: "vagas",
  });
  expect(identify(config, "vagas-token-bbbbbbbbbbbbbbbbbbb")).toBeUndefined();
  expect(identify(config, undefined)).toBeUndefined();
});
