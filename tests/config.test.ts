import { describe, expect, test } from "vitest";
import { ConfigError, type FileReader, loadConfig as load } from "../src/config.js";

const noFile: FileReader = () => undefined;
const loadConfig = (env: NodeJS.ProcessEnv, read: FileReader = noFile) => load(env, read);

const base = {
  GROKBOT_CREW_BOTS: "vagas, QA",
  GROKBOT_CREW_ADMIN_TOKEN: "a".repeat(24),
  GROKBOT_CREW_BOT_VAGAS_TOKEN: "v".repeat(24),
  GROKBOT_CREW_BOT_QA_TOKEN: "q".repeat(24),
};

describe("loadConfig", () => {
  test("reads bots and stays read-only by default", () => {
    const config = loadConfig(base, noFile);
    expect(config.bots.map((b) => b.name)).toEqual(["vagas", "qa"]);
    expect(config.profile).toBe("readonly");
    expect([...config.tools].sort()).toEqual([
      "get_task",
      "list_bots",
      "list_tasks",
      "wait_for_task",
    ]);
    expect(config.host).toBe("127.0.0.1");
    expect(config.dailyDispatchLimit).toBe(20);
  });

  test("the old ALLOW_DISPATCH switch still means the standard profile", () => {
    expect(loadConfig({ ...base, GROKBOT_CREW_ALLOW_DISPATCH: "1" }, noFile).profile).toBe(
      "standard",
    );
    expect(loadConfig({ ...base, GROKBOT_CREW_ALLOW_DISPATCH: "nope" }, noFile).profile).toBe(
      "readonly",
    );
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

describe("config file", () => {
  const file =
    (json: unknown): FileReader =>
    (path) =>
      path === "grokbot-crew.config.json" ? JSON.stringify(json) : undefined;

  test("sets the profile, limits and tool switches", () => {
    const config = loadConfig(
      base,
      file({
        profile: "full",
        dailyLimit: "unlimited",
        tools: { cancel_task: false },
        bots: { qa: { dispatch: false }, vagas: { dailyLimit: 5 } },
      }),
    );
    expect(config.profile).toBe("full");
    expect(config.dailyDispatchLimit).toBe("unlimited");
    expect(config.tools.has("dispatch_many")).toBe(true);
    expect(config.tools.has("cancel_task")).toBe(false);
    expect(config.bots.find((b) => b.name === "qa")?.dispatch).toBe(false);
    expect(config.bots.find((b) => b.name === "vagas")?.dailyLimit).toBe(5);
    expect(config.configFile).toBe("grokbot-crew.config.json");
  });

  test("a switch can turn one write tool on in read-only", () => {
    const config = loadConfig(base, file({ tools: { dispatch_task: true } }));
    expect(config.profile).toBe("readonly");
    expect(config.tools.has("dispatch_task")).toBe(true);
    expect(config.tools.has("cancel_task")).toBe(false);
  });

  test("env wins over the file for profile and limit", () => {
    const config = loadConfig(
      { ...base, GROKBOT_CREW_PROFILE: "readonly", GROKBOT_CREW_DAILY_LIMIT: "7" },
      file({ profile: "full", dailyLimit: "unlimited" }),
    );
    expect(config.profile).toBe("readonly");
    expect(config.dailyDispatchLimit).toBe(7);
  });

  test("unlimited only when written on purpose", () => {
    expect(loadConfig(base, file({ profile: "full" })).dailyDispatchLimit).toBe(20);
    expect(loadConfig({ ...base, GROKBOT_CREW_DAILY_LIMIT: "unlimited" }).dailyDispatchLimit).toBe(
      "unlimited",
    );
  });

  test("clear errors for a bad file", () => {
    expect(() => loadConfig(base, () => "{ not json")).toThrow(/not valid JSON/);
    expect(() => loadConfig(base, file({ profile: "god" }))).toThrow(/profile/);
    expect(() => loadConfig(base, file({ dailyLimit: 0 }))).toThrow(/dailyLimit/);
    expect(() => loadConfig(base, file({ tools: { rm_rf: true } }))).toThrow(/tools/);
    expect(() => loadConfig(base, file({ extra: 1 }))).toThrow(/Config file/);
    expect(() => loadConfig(base, file({ bots: { ghost: { dispatch: true } } }))).toThrow(
      /not in GROKBOT_CREW_BOTS/,
    );
  });

  test("a named file that is missing is an error, the default one is optional", () => {
    expect(() => loadConfig({ ...base, GROKBOT_CREW_CONFIG: "crew.json" })).toThrow(/not found/);
    expect(loadConfig(base).configFile).toBeUndefined();
  });

  test("refuses a bad profile or limit in env", () => {
    expect(() => loadConfig({ ...base, GROKBOT_CREW_PROFILE: "admin" })).toThrow(/PROFILE/);
    for (const bad of ["0", "-3", "2.5", "lots"]) {
      expect(() => loadConfig({ ...base, GROKBOT_CREW_DAILY_LIMIT: bad })).toThrow(/DAILY_LIMIT/);
    }
  });
});

test("refuses a bad port instead of guessing", () => {
  for (const bad of ["0", "70000", "abc"]) {
    expect(() => loadConfig({ ...base, GROKBOT_CREW_PORT: bad })).toThrow(/GROKBOT_CREW_PORT/);
  }
});

describe("OAuth settings", () => {
  const withOAuth = {
    ...base,
    GROKBOT_CREW_PUBLIC_URL: "https://crew.example.com/",
    GROKBOT_CREW_OWNER_PASSWORD: "p".repeat(16),
  };

  test("with OAuth on, the bot list may start empty (bots come from the setup page)", () => {
    const config = loadConfig({ ...withOAuth, GROKBOT_CREW_BOTS: "" });
    expect(config.bots).toEqual([]);
  });

  test("off unless both the URL and the password are set", () => {
    expect(loadConfig(base).oauth).toBeUndefined();
    expect(() => loadConfig({ ...base, GROKBOT_CREW_PUBLIC_URL: "https://x.dev" })).toThrow(
      ConfigError,
    );
  });

  test("reads URL, fixed client id and the redirect allow list", () => {
    const config = loadConfig({
      ...withOAuth,
      GROKBOT_CREW_OAUTH_REDIRECT_ALLOW: "https://grok.example/cb, http://localhost:4000/cb",
      GROKBOT_CREW_OAUTH_ALLOW_DCR: "1",
    });
    expect(config.oauth).toEqual({
      publicUrl: "https://crew.example.com",
      ownerPassword: "p".repeat(16),
      redirectAllow: ["https://grok.example/cb", "http://localhost:4000/cb"],
      allowDcr: true,
      staticClientId: "grokbot-crew",
    });
  });

  test("refuses a redirect with a query, fragment, user info or plain http", () => {
    for (const bad of [
      "https://grok.example/cb?x=1",
      "https://grok.example/cb#x",
      "https://user:pw@grok.example/cb",
      "http://grok.example/cb",
      "not a url",
    ]) {
      expect(() => loadConfig({ ...withOAuth, GROKBOT_CREW_OAUTH_REDIRECT_ALLOW: bad })).toThrow(
        ConfigError,
      );
    }
  });

  test("a password of spaces does not count", () => {
    expect(() =>
      loadConfig({ ...withOAuth, GROKBOT_CREW_OWNER_PASSWORD: ` ${"a".repeat(10)}      ` }),
    ).toThrow(/16 characters/);
  });

  test("refuses a short password, plain http and a URL with a path", () => {
    expect(() => loadConfig({ ...withOAuth, GROKBOT_CREW_OWNER_PASSWORD: "short" })).toThrow(
      /16 characters/,
    );
    expect(() =>
      loadConfig({ ...withOAuth, GROKBOT_CREW_PUBLIC_URL: "http://crew.example.com" }),
    ).toThrow(/https/);
    expect(() =>
      loadConfig({ ...withOAuth, GROKBOT_CREW_PUBLIC_URL: "https://crew.example.com/mcp" }),
    ).toThrow(/only scheme and host/);
  });

  test("stdio needs no tokens and can start with no bots", () => {
    const config = load({ GROKBOT_CREW_BOTS: "vagas" }, noFile, "stdio");
    expect(config.adminToken).toBe("");
    expect(config.bots).toEqual([{ name: "vagas", dispatch: true }]);
    expect(load({}, noFile, "stdio").bots).toEqual([]);
  });

  test("stdio still checks a token when one is given", () => {
    expect(() => load({ ...base, GROKBOT_CREW_ADMIN_TOKEN: "short" }, noFile, "stdio")).toThrow(
      /at least 24/,
    );
  });

  test("http still needs every token", () => {
    expect(() => loadConfig({ GROKBOT_CREW_BOTS: "vagas" })).toThrow(ConfigError);
  });
});
