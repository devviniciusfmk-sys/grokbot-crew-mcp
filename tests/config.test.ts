import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const base = {
  GROKBOT_CREW_BOTS: "vagas, QA",
  GROKBOT_CREW_ADMIN_TOKEN: "a".repeat(24),
  GROKBOT_CREW_BOT_VAGAS_TOKEN: "v".repeat(24),
  GROKBOT_CREW_BOT_QA_TOKEN: "q".repeat(24),
};

describe("loadConfig", () => {
  test("reads bots and keeps dispatch off by default", () => {
    const config = loadConfig(base);
    expect(config.bots.map((b) => b.name)).toEqual(["vagas", "qa"]);
    expect(config.allowDispatch).toBe(false);
    expect(config.host).toBe("127.0.0.1");
    expect(config.dailyDispatchLimit).toBe(20);
  });

  test("turns dispatch on only with an explicit flag", () => {
    expect(loadConfig({ ...base, GROKBOT_CREW_ALLOW_DISPATCH: "1" }).allowDispatch).toBe(true);
    expect(loadConfig({ ...base, GROKBOT_CREW_ALLOW_DISPATCH: "nope" }).allowDispatch).toBe(false);
  });

  test("needs at least one bot", () => {
    expect(() => loadConfig({ ...base, GROKBOT_CREW_BOTS: " " })).toThrow(ConfigError);
  });

  test("refuses short or missing tokens", () => {
    expect(() => loadConfig({ ...base, GROKBOT_CREW_ADMIN_TOKEN: "short" })).toThrow(/at least 24/);
    expect(() => loadConfig({ ...base, GROKBOT_CREW_BOT_QA_TOKEN: undefined })).toThrow(/QA_TOKEN/);
  });

  test("refuses the same token twice", () => {
    expect(() => loadConfig({ ...base, GROKBOT_CREW_BOT_QA_TOKEN: "v".repeat(24) })).toThrow(
      /different token/,
    );
  });

  test("refuses odd bot names and repeated bots", () => {
    expect(() => loadConfig({ ...base, GROKBOT_CREW_BOTS: "vagas,qa bot" })).toThrow(/lowercase/);
    expect(() => loadConfig({ ...base, GROKBOT_CREW_BOTS: "vagas,qa,vagas" })).toThrow(/twice/);
  });

  test("webhook needs https and a key", () => {
    const withHook = { ...base, GROKBOT_CREW_BOT_VAGAS_WEBHOOK_KEY: "k".repeat(24) };
    expect(() =>
      loadConfig({ ...withHook, GROKBOT_CREW_BOT_VAGAS_WEBHOOK_URL: "http://example.com/hook" }),
    ).toThrow(/https/);
    expect(
      loadConfig({ ...withHook, GROKBOT_CREW_BOT_VAGAS_WEBHOOK_URL: "https://example.com/hook" })
        .bots[0]?.webhookUrl,
    ).toBe("https://example.com/hook");
    expect(() =>
      loadConfig({ ...base, GROKBOT_CREW_BOT_VAGAS_WEBHOOK_URL: "https://example.com/hook" }),
    ).toThrow(/WEBHOOK_KEY/);
  });

  test("allows plain http only on localhost", () => {
    const config = loadConfig({
      ...base,
      GROKBOT_CREW_BOT_VAGAS_WEBHOOK_URL: "http://127.0.0.1:9999/hook",
      GROKBOT_CREW_BOT_VAGAS_WEBHOOK_KEY: "k".repeat(24),
    });
    expect(config.bots[0]?.webhookUrl).toBe("http://127.0.0.1:9999/hook");
  });
});
