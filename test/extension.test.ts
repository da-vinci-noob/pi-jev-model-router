import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as realOs from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(realOs.tmpdir(), "jev-ext-home-"));
mock.module("node:os", () => ({ ...realOs, homedir: () => home }));
// Dynamic so the homedir mock is in place before config.ts computes its paths.
const { default: extension } = await import("../extensions/pi-jev-model-router/index");

type Handler = (event: unknown, ctx?: unknown) => Promise<unknown>;
type Command = { handler: (args: string, ctx: unknown) => Promise<void> };
const agentDir = join(home, ".pi", "agent");
const scoresFile = join(agentDir, "pi-jev-model-router.scores.json");
const generatedFile = join(agentDir, "pi-jev-model-router.generated.json");

const cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 };
const models = ["quick-a", "std-a", "high-a", "prem-a", "xprem-a"].map((id) => ({ provider: "testprov", id, cost }));
const realFetch = globalThis.fetch;
const savedKey = process.env.TYPESAFE_API_KEY;
const savedContextEnv = Object.fromEntries(
  ["JEV_ROUTER_CONTEXT", "ORCA_STRUCTURED_SESSION", "CTX_OFF"].map((key) => [key, process.env[key]]),
);
let cwd: string;
let fetchCalls: string[];
const shutdowns: Array<() => Promise<unknown>> = [];

function writeProjectConfig(patch: Record<string, unknown>): void {
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "pi-jev-model-router.json"),
    JSON.stringify({
      useDefaultModels: false,
      mode: "auto",
      stateFile: join(cwd, "state.json"),
      cache: { aware: false },
      routes: {
        quick: [{ provider: "testprov", model: "quick-a" }],
        standard: [{ provider: "testprov", model: "std-a", thinkingLevel: "low" }],
        high: [{ provider: "testprov", model: "high-a" }],
        premium: [{ provider: "testprov", model: "prem-a" }],
      },
      ...patch,
    }),
  );
}

function jevAnswers(kind = "implement", score = 1) {
  return {
    answers: {
      task_kind: { choice: kind, confidence: 0.9, probabilities: { [kind]: 0.9 } },
      complexity: { score, confidence: 0.9 },
      capability_deserved: { score, confidence: 0.9 },
      needs_deep_reasoning: { noul: 0.4 },
    },
  };
}

function stubFetch(respond: () => Response): void {
  globalThis.fetch = (async (url: string | URL | Request) => {
    fetchCalls.push(String(url));
    return respond();
  }) as typeof fetch;
}

async function load(options: { minimal?: boolean; answer?: string | undefined; select?: string; current?: { provider: string; id: string }; models?: typeof models; token?: string } = {}) {
  const availableModels = options.models ?? models;
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Command>();
  const setModel: unknown[] = [];
  const thinking: unknown[] = [];
  const dialogs: Array<{ title: string; placeholder?: string; opts?: unknown; options?: string[] }> = [];
  let answer = options.answer;
  const selectAnswer = options.select;
  const fake: Record<string, unknown> = { on: (event: string, handler: Handler) => handlers.set(event, handler) };
  if (!options.minimal) {
    Object.assign(fake, {
      registerCommand: (name: string, command: Command) => commands.set(name, command),
      registerTool: () => {},
      appendEntry: () => {},
      setModel: async (model: unknown) => (setModel.push(model), true),
      setThinkingLevel: (level: unknown) => thinking.push(level),
    });
  }
  // Partial fake: only the surface the extension touches, which is the point of the fork test.
  await extension(fake as unknown as ExtensionAPI);
  const notes: Array<[string, string]> = [];
  const statuses: string[] = [];
  const ctx = {
    cwd,
    model: options.current ?? models[0],
    modelRegistry: {
      getAvailable: () => availableModels,
      find: (provider: string, id: string) => availableModels.find((m) => m.provider === provider && m.id === id),
      getApiKeyForProvider: async () => options.token,
    },
    ui: {
      notify: (text: string, level: string) => notes.push([text, level]),
      setStatus: (_key: string, text: string) => statuses.push(text),
      select: async (title: string, options: string[]) => {
        dialogs.push({ title, options });
        return selectAnswer;
      },
      input: async (title: string, placeholder?: string, opts?: unknown) => {
        dialogs.push({ title, placeholder, opts });
        return answer;
      },
    },
    sessionManager: { buildContextEntries: () => [] },
    getContextUsage: () => ({ tokens: 0 }),
  };
  await handlers.get("session_start")!({}, ctx);
  shutdowns.push(() => handlers.get("session_shutdown")!({}, ctx));
  if (options.token) await new Promise((resolve) => setTimeout(resolve, 0));
  const input = (text: string, source = "interactive") => handlers.get("input")!({ text, source }, ctx);
  const command = (name: string, args = "") => commands.get(name)!.handler(args, ctx);
  const emit = (name: string, event: unknown) => handlers.get(name)?.(event, ctx);
  const settle = async (failure: { entries?: unknown[]; context?: unknown;[key: string]: unknown }) => {
    await emit("turn_end", failure);
    await emit("agent_end", {});
    return emit("agent_before_settle", { entries: failure.entries, context: failure.context, outcome: "error" });
  };
  return { input, command, emit, settle, notes, statuses, setModel, thinking, dialogs, setAnswer: (v: string | undefined) => { answer = v } };
}

beforeEach(() => {
  cwd = mkdtempSync(join(realOs.tmpdir(), "jev-ext-cwd-"));
  fetchCalls = [];
  delete process.env.TYPESAFE_API_KEY;
  delete process.env.JEV_ROUTER_CONTEXT;
  delete process.env.ORCA_STRUCTURED_SESSION;
  delete process.env.CTX_OFF;
  writeProjectConfig({ apiKey: "test-key" });
});

afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  globalThis.fetch = realFetch;
  if (savedKey === undefined) delete process.env.TYPESAFE_API_KEY;
  else process.env.TYPESAFE_API_KEY = savedKey;
  for (const [key, value] of Object.entries(savedContextEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(cwd, { recursive: true, force: true });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("pi extension", () => {
  test("decision rows fit the viewport and retain the visible block reason", async () => {
    let renderer!: Parameters<ExtensionAPI["registerEntryRenderer"]>[1];
    await extension({
      on() { },
      registerEntryRenderer: (_type: string, render: typeof renderer) => { renderer = render; },
    } as unknown as ExtensionAPI);
    const card = renderer(
      { data: { skipReason: "no route available", reason: "\x1b[2Jno eligible route — choose another model", blocked: true } } as Parameters<typeof renderer>[0],
      { expanded: false },
      { fg: (_color: string, text: string) => text } as Parameters<typeof renderer>[2],
    )!;
    const rows = card.render(20);
    expect(rows.join("")).toContain("no eligible route — choose another model");
    expect(rows).toContain("prompt not sent");
    expect(rows.every((row) => row.length <= 20 && !row.includes("\x1b"))).toBe(true);
  });

  test("a routing context caps the tier, names itself and says why", async () => {
    writeProjectConfig({
      apiKey: "test-key",
      contexts: [{ name: "orca", matchEnv: ["ORCA_STRUCTURED_SESSION"], maxTier: "high" }],
    });
    process.env.ORCA_STRUCTURED_SESSION = "1";
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load();
    expect(host.statuses[host.statuses.length - 1]).toContain("ctx orca");
    expect(host.statuses[host.statuses.length - 1]).toContain("max high");
    await host.input("rewrite the routing layer end to end");
    expect(host.setModel).toEqual([models[2]]);
    expect(host.notes.map(([text]) => text).join(" | ")).toContain("context orca → max high");
  });

  test("a context can turn routing off like enabled: false", async () => {
    writeProjectConfig({ apiKey: "test-key", contexts: [{ name: "off", matchEnv: ["CTX_OFF"], enabled: false }] });
    process.env.CTX_OFF = "1";
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load();
    expect(host.statuses[host.statuses.length - 1]).toBe("jev-router:off");
    await host.input("rewrite the routing layer end to end");
    expect(host.setModel).toEqual([]);
    expect(fetchCalls).toHaveLength(0);
  });

  test("a context ceiling never falls open onto an above-ceiling active model", async () => {
    writeProjectConfig({
      apiKey: "test-key",
      contexts: [{ name: "orca", matchEnv: ["ORCA_STRUCTURED_SESSION"], maxTier: "high" }],
      routes: {
        quick: [],
        standard: [],
        high: [],
        premium: [{ provider: "testprov", model: "prem-a" }],
      },
    });
    process.env.ORCA_STRUCTURED_SESSION = "1";
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load({ current: models[3], models: [models[3]] });
    expect(await host.input("rewrite the routing layer end to end")).toEqual({ action: "handled" });
    expect(host.setModel).toEqual([]);
    expect(host.notes.some(([text]) => text.includes("prompt not sent") && text.includes("ceiling"))).toBe(true);
  });

  test("a kept decision keeps the ceiling and context on the status line", async () => {
    writeProjectConfig({
      apiKey: "test-key",
      stickiness: true,
      contexts: [{ name: "orca", matchEnv: ["ORCA_STRUCTURED_SESSION"], maxTier: "high" }],
    });
    process.env.ORCA_STRUCTURED_SESSION = "1";
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load({ current: models[2] });
    await host.input("rewrite the routing layer end to end");
    const last = host.statuses[host.statuses.length - 1];
    expect(last).toContain("max high");
    expect(last).toContain("ctx orca");
    expect(last.endsWith("✓")).toBe(true);
  });

  test("/jev-router status reports the ceiling and the active context", async () => {
    writeProjectConfig({
      apiKey: "test-key",
      contexts: [{ name: "orca", matchEnv: ["ORCA_STRUCTURED_SESSION"], maxTier: "high" }],
    });
    process.env.ORCA_STRUCTURED_SESSION = "1";
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load();
    await host.command("jev-router", "status");
    const status = host.notes.at(-1)?.[0] ?? "";
    expect(status).toContain("max tier: high");
    expect(status).toContain("context: orca");
  });

  test.each(["4", "5"])("ceiling rejects confirmation override %s", async (answer) => {
    writeProjectConfig({
      apiKey: "test-key",
      maxTier: "high",
      confirm: { tiers: ["high"] },
      routes: { high: [{ provider: "testprov", model: "high-a" }], premium: [{ provider: "testprov", model: "prem-a" }], xpremium: [{ provider: "testprov", model: "xprem-a" }] },
    });
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load({ answer });
    await host.input("implement the upload worker changes");
    expect(host.dialogs[0]?.title).not.toMatch(/[45] x?premium/);
    expect(host.setModel).toEqual([]);
  });

  test.each([false, true])("ceiling blocks the active premium model when routing fails (HTTP error: %s)", async (httpError) => {
    writeProjectConfig({ apiKey: "test-key", maxTier: "high" });
    stubFetch(() => httpError ? new Response(null, { status: 400 }) : Response.json(jevAnswers("implement", 3)));
    const host = await load({ current: models[3], models: httpError ? models : [models[3]] });
    expect(await host.input("implement the upload worker changes")).toEqual({ action: "handled" });
    expect(host.setModel).toEqual([]);
    expect(host.notes.some(([text]) => text.includes("prompt not sent") && text.includes("ceiling"))).toBe(true);
  });

  test("ceiling prevents reverting to an above-ceiling model", async () => {
    writeProjectConfig({ apiKey: "test-key", maxTier: "high" });
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load({ current: models[3] });
    await host.input("implement the upload worker changes");
    await host.command("jev-router", "revert");
    expect(host.setModel).toEqual([models[2]]);
    expect(host.notes.at(-1)?.[0]).toContain("above the tier ceiling");
  });

  test("an expired current model reports expiry instead of a quota retry", async () => {
    writeProjectConfig({
      apiKey: "test-key",
      routes: {
        quick: [{ provider: "testprov", model: "quick-a", expiresAt: "2020-01-01T00:00:00Z" }],
        standard: [],
        high: [],
        premium: [],
      },
    });
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load();
    expect(await host.input("plan a migration for the upload client")).toEqual({ action: "handled" });
    const blocked = host.notes.map(([text]) => text).find((text) => text.includes("prompt not sent"));
    expect(blocked).toBeDefined();
    expect(blocked).toContain("expired");
    expect(blocked).not.toContain("quota-ineligible");
  });

  test("status reports an unreadable deadline as unroutable", async () => {
    writeProjectConfig({
      apiKey: "test-key",
      routes: {
        quick: [],
        standard: [{ provider: "testprov", model: "std-a", expiresAt: "2026-02-30T00:00:00Z" }],
        high: [],
        premium: [],
      },
    });
    stubFetch(() => Response.json(jevAnswers("implement", 3)));
    const host = await load();
    await host.command("jev-router", "status");
    const status = host.notes.at(-1)?.[0] ?? "";
    expect(status).toContain("testprov/std-a has an invalid expiresAt 2026-02-30T00:00:00Z; it is treated as expired");
  });

  test("recovers an unavailable model without a second classification and persists its park", async () => {
    writeProjectConfig({ apiKey: "test-key", recovery: { enabled: true } });
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    await host.input("add a retry to the upload client");
    const failure = {
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "error", errorMessage: "model_not_found: std-a" },
      messageEntryId: "failed-entry", entries: [], context: { canContinue: true }, toolResults: [],
    };
    expect(await host.settle(failure)).toEqual({
      entries: [{ type: "context_edit", targetId: "failed-entry", replacement: null }], continue: true,
    });
    expect(host.setModel).toEqual([models[1], models[0]]);
    expect(fetchCalls).toHaveLength(1);
    expect(existsSync(join(cwd, "state.json.recovery.json"))).toBe(true);
    const next = await load();
    await next.input("add a retry to another upload client");
    expect(next.setModel).not.toContainEqual(models[1]);
    await next.command("jev-router", "recovery clear");
    await next.input("add a retry to the original upload client");
    expect(next.setModel).toContainEqual(models[1]);
  });

  test("recovery never replays after a tool in an earlier turn of the submission", async () => {
    writeProjectConfig({ apiKey: "test-key", recovery: { enabled: true } });
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    await host.input("add a retry to the upload client");
    await host.emit("tool_execution_start", { toolName: "write" });
    expect(await host.settle({
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "error", errorMessage: "model_not_found: std-a" },
      messageEntryId: "failed-entry", entries: [], context: { canContinue: true }, toolResults: [],
    })).toBeUndefined();
    expect(host.setModel).toEqual([models[1]]);
  });

  test("a rate-limited model is parked with an escalating ban and the turn reroutes without a second Jev call", async () => {
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    await host.input("add a retry to the upload client");
    const failure = {
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "error", errorMessage: "429 rate limit exceeded" },
      messageEntryId: "failed-entry", entries: [], context: { canContinue: true }, toolResults: [],
    };
    expect(await host.settle(failure)).toEqual({
      entries: [{ type: "context_edit", targetId: "failed-entry", replacement: null }], continue: true,
    });
    expect(host.setModel).toEqual([models[1], models[0]]);
    expect(fetchCalls).toHaveLength(1);
    expect(existsSync(join(cwd, "state.json.recovery.json"))).toBe(true);
    const next = await load();
    await next.input("add a retry to another upload client");
    expect(next.setModel).not.toContainEqual(models[1]);
  });

  test("repeated rate limits escalate the ban and a successful turn resets it", async () => {
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    const fail = (entry: string) => ({
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "error", errorMessage: "429 rate limit exceeded" },
      messageEntryId: entry, entries: [], context: { canContinue: true }, toolResults: [],
    });
    const strikes = () => JSON.parse(readFileSync(join(cwd, "state.json.recovery.json"), "utf8")).parks[0].strikes;
    await host.input("add a retry to the upload client");
    await host.settle(fail("one"));
    expect(strikes()).toBe(1);
    await host.input("add another retry to the upload client");
    await host.settle(fail("two"));
    expect(strikes()).toBe(2);
    await host.emit("turn_end", {
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "aborted" },
      outcome: "aborted",
    });
    expect(strikes()).toBe(2);
    await host.emit("turn_end", {
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "stop" },
      outcome: "completed",
    });
    expect(strikes()).toBe(0);
    await host.input("add a third retry to the upload client");
    await host.settle(fail("three"));
    expect(strikes()).toBe(1);
  });

  test("rate-limit parking can be disabled without affecting ordinary routing", async () => {
    writeProjectConfig({ apiKey: "test-key", rateLimit: { enabled: false } });
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    await host.input("add a retry to the upload client");
    expect(await host.settle({
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "error", errorMessage: "429 rate limit exceeded" },
      messageEntryId: "failed-entry", entries: [], context: { canContinue: true }, toolResults: [],
    })).toBeUndefined();
    expect(host.setModel).toEqual([models[1]]);
    expect(existsSync(join(cwd, "state.json.recovery.json"))).toBe(false);
  });

  test.each([
    { rateLimit: { enabled: false }, recovery: { enabled: true }, strikes: 1 },
    { rateLimit: { enabled: true }, recovery: { enabled: false }, strikes: undefined },
  ])("disabling a feature ignores its saved park while the other feature is on", async ({ strikes, ...config }) => {
    writeProjectConfig({ apiKey: "test-key", recovery: { enabled: true } });
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    writeFileSync(join(cwd, "state.json.recovery.json"), JSON.stringify({
      version: 1, parks: [{ key: "testprov/std-a", until: Date.now() + 3_600_000, strikes }],
    }));
    const bothEnabled = await load();
    await bothEnabled.input("add a retry to the upload client");
    expect(bothEnabled.setModel).not.toContainEqual(models[1]);
    writeProjectConfig({ apiKey: "test-key", ...config });
    const host = await load();
    await host.input("add a retry to the upload client");
    expect(host.setModel).toEqual([models[1]]);
  });


  test("legacy host boundary and ordinary errors leave the failure visible", async () => {
    writeProjectConfig({ apiKey: "test-key", recovery: { enabled: true } });
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    await host.input("add a retry to the upload client");
    for (const errorMessage of ["404 Not Found", "500 model std-a unavailable", "model_not_found: std-a"]) {
      expect(await host.settle({
        message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "error", errorMessage }, toolResults: [],
      })).toBeUndefined();
    }
    expect(host.setModel).toEqual([models[1]]);
  });
  test("recovery exhausts its ceiling without escalating or revisiting a failed model", async () => {
    writeProjectConfig({ apiKey: "test-key", recovery: { enabled: true } });
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    await host.input("add a retry to the upload client");
    for (const id of ["std-a", "quick-a"]) {
      await host.settle({
        message: { role: "assistant", provider: "testprov", model: id, stopReason: "error", errorMessage: `model_not_found: ${id}` },
        messageEntryId: id, entries: [], context: { canContinue: true }, toolResults: [],
      });
    }
    expect(host.setModel).toEqual([models[1], models[0]]);
    expect(host.notes.some(([text]) => text.includes("no eligible recovery model remains"))).toBe(true);
    expect(fetchCalls).toHaveLength(1);
  });

  test("recovery is disabled by default even on an actionable boundary", async () => {
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const host = await load();
    await host.input("add a retry to the upload client");
    expect(await host.settle({
      message: { role: "assistant", provider: "testprov", model: "std-a", stopReason: "error", errorMessage: "model_not_found: std-a" },
      messageEntryId: "failed", entries: [], context: { canContinue: true }, toolResults: [],
    })).toBeUndefined();
    expect(host.setModel).toEqual([models[1]]);
    expect(existsSync(join(cwd, "state.json.recovery.json"))).toBe(false);
  });


  test("routes a prompt end to end: switches to the judged tier model and pins its thinking level", async () => {
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const { input, setModel, thinking } = await load();

    expect(await input("add a retry to the upload client")).toEqual({ action: "continue" });
    expect(fetchCalls).toHaveLength(1);
    expect(setModel).toEqual([models[1]]);
    expect(thinking).toEqual(["low"]);
  });

  test("keeps the current model when Jev picks the model already in use", async () => {
    stubFetch(() => Response.json(jevAnswers("chat", 0)));
    const { input, setModel } = await load();

    await input("what does this error mean in general terms");
    expect(fetchCalls).toHaveLength(1);
    expect(setModel).toEqual([]);
  });

  test("loads and still routes on a fork that only exposes pi.on", async () => {
    stubFetch(() => Response.json(jevAnswers("implement", 1)));
    const { input } = await load({ minimal: true });

    expect(await input("add a retry to the upload client")).toEqual({ action: "continue" });
    expect(fetchCalls).toHaveLength(1);
  });

  test("does not consult Jev for extension-originated input or slash commands", async () => {
    stubFetch(() => Response.json(jevAnswers()));
    const { input } = await load();

    await input("add a retry to the upload client", "extension");
    await input("/jev-router status");
    expect(fetchCalls).toHaveLength(0);
  });

  test("a Jev HTTP failure warns and leaves the model unchanged", async () => {
    stubFetch(() => new Response("upstream down", { status: 500 }));
    const { input, notes, setModel } = await load();

    expect(await input("add a retry to the upload client")).toEqual({ action: "continue" });
    expect(setModel).toEqual([]);
    expect(notes).toContainEqual([expect.stringContaining("TypeSafe 500"), "warning"]);
  });

  test("without an API key it warns on session start and never calls Jev", async () => {
    writeProjectConfig({});
    stubFetch(() => Response.json(jevAnswers()));
    const { input, notes } = await load();

    expect(notes).toContainEqual([expect.stringContaining("no API key"), "warning"]);
    await input("add a retry to the upload client");
    expect(fetchCalls).toHaveLength(0);
  });

  test("session start does not warn about an unconfigured xpremium tier", async () => {
    stubFetch(() => Response.json(jevAnswers()));
    const { notes } = await load();

    expect(notes.filter(([text]) => text.includes("no models are configured"))).toEqual([]);
  });

  describe("confirm mode", () => {
    test("offers the cheaper rung only when there is one", async () => {
      writeProjectConfig({
        apiKey: "test-key",
        mode: "confirm",
        routes: {
          quick: [{ provider: "testprov", model: "quick-a" }],
          standard: [{ provider: "testprov", model: "std-a" }],
          high: [{ provider: "testprov", model: "high-a" }],
          premium: [{ provider: "testprov", model: "prem-a" }],
          xpremium: [],
        },
      });
      stubFetch(() => Response.json(jevAnswers("implement", 3)));
      const { input, dialogs, setModel } = await load({ select: "Use high — testprov/high-a" });

      // Premium demand lands on premium, whose cheaper rung is high.
      await input("plan a migration for the upload client");
      expect(dialogs[0].options).toEqual([
        "Use premium — testprov/prem-a",
        "Use high — testprov/high-a",
        "Keep testprov/quick-a",
      ]);
      expect(setModel).toEqual([models[2]]);
    });

    test("never lists the same tier twice on a quick turn", async () => {
      writeProjectConfig({ apiKey: "test-key", mode: "confirm" });
      // score 0 lands below standard, so the decision is quick itself. The
      // current model is moved off the quick pick so confirm actually opens.
      stubFetch(() => Response.json(jevAnswers("chat", 0)));
      const { input, dialogs, setModel } = await load({
        select: "Keep testprov/std-a",
        current: { provider: "testprov", id: "std-a" },
      });

      await input("what does this error mean in general terms");
      // Two entries, not three: the old clamp repeated "Use quick".
      expect(dialogs[0].options).toEqual(["Use quick — testprov/quick-a", "Keep testprov/std-a"]);
      expect(setModel).toEqual([]);
    });
  });

  describe("confirm.tiers gate", () => {
    const writeGuarded = (patch: Record<string, unknown> = {}) =>
      writeProjectConfig({
        apiKey: "test-key",
        routes: {
          quick: [{ provider: "testprov", model: "quick-a" }],
          standard: [{ provider: "testprov", model: "std-a" }],
          high: [{ provider: "testprov", model: "high-a" }],
          premium: [{ provider: "testprov", model: "prem-a" }],
          xpremium: [{ provider: "testprov", model: "xprem-a" }],
        },
        free: { enabled: true, policy: "fallback-only", pool: [{ provider: "testprov", model: "quick-a" }] },
        confirm: { tiers: ["premium", "xpremium"], timeoutMs: 10000, onTimeout: "accept" },
        ...patch,
      });

    beforeEach(() => writeGuarded());
    // score 3 on the 0..3 rubric makes demand round to premium, so xpremium is eligible.
    const expensive = () => stubFetch(() => Response.json(jevAnswers("implement", 3)));

    test("asks before an expensive tier and Enter accepts", async () => {
      expensive();
      const { input, setModel, dialogs } = await load({ answer: "" });

      await input("plan a migration for the upload client");
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0].title).toContain("xprem-a");
      expect(dialogs[0].placeholder).toBeUndefined();
      expect(dialogs[0].title).toContain("Y/Enter switch · N keep · 0 free");
      expect(dialogs[0].title).toContain("1 quick   2 standard   3 high   4 premium   5 xpremium");
      expect(dialogs[0].opts).toEqual({ timeout: 10000 });
      expect(setModel).toEqual([models[4]]);
    });

    for (const [label, answer, expected] of [
      ["Enter", "", models[4]],
      ["Y", "y", models[4]],
      ["timeout acceptance", undefined, models[4]],
      ["tier override", "3", models[2]],
      ["free override", "0", models[0]],
    ] as const) {
      test(`confirm mode asks only once on ${label}`, async () => {
        writeGuarded({ mode: "confirm" });
        expensive();
        const { input, dialogs, setModel } = await load({ answer });

        await input("plan a migration for the upload client");
        expect(dialogs).toHaveLength(1);
        expect(dialogs[0].options).toBeUndefined();
        expect(setModel).toEqual([expected]);
      });
    }

    test("unguarded confirm mode still uses the select dialog", async () => {
      writeGuarded({ mode: "confirm", confirm: { tiers: [] } });
      expensive();
      const { input, dialogs, setModel } = await load({ select: "Use xpremium — testprov/xprem-a" });

      await input("plan a migration for the upload client");
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0].options).toBeDefined();
      expect(setModel).toEqual([models[4]]);
    });

    test("N keeps the current model", async () => {
      expensive();
      const { input, setModel } = await load({ answer: "n" });

      await input("plan a migration for the upload client");
      expect(setModel).toEqual([]);
    });

    test("0 forces the free pool instead of the expensive model", async () => {
      expensive();
      const { input, setModel } = await load({ answer: "0" });

      await input("plan a migration for the upload client");
      expect(setModel).toEqual([models[0]]);
    });

    test("0 keeps the current model when the free pool is disabled", async () => {
      writeGuarded({ free: { enabled: false, policy: "fallback-only", pool: [] } });
      expensive();
      const { input, setModel } = await load({ answer: "0" });

      await input("plan a migration for the upload client");
      expect(setModel).toEqual([]);
    });

    test("a digit jumps straight to that tier", async () => {
      expensive();
      const { input, setModel, notes } = await load({ answer: "3" });

      await input("plan a migration for the upload client");
      expect(setModel).toEqual([models[2]]);
      expect(notes.some(([text]) => text.includes("user forced tier high"))).toBe(true);
    });

    test("an unrecognised answer keeps the current model", async () => {
      expensive();
      const { input, setModel } = await load({ answer: "maybe" });

      await input("plan a migration for the upload client");
      expect(setModel).toEqual([]);
    });

    test("no answer resolves through onTimeout", async () => {
      writeGuarded({ confirm: { tiers: ["xpremium"], timeoutMs: 10000, onTimeout: "accept" } });
      expensive();
      const accepted = await load({ answer: undefined });
      await accepted.input("plan a migration for the upload client");
      expect(accepted.setModel).toEqual([models[4]]);

      writeGuarded({ confirm: { tiers: ["xpremium"], timeoutMs: 10000, onTimeout: "reject" } });
      const rejected = await load({ answer: undefined });
      await rejected.input("plan a migration for the upload client");
      expect(rejected.setModel).toEqual([]);
    });

    test("timeoutMs 0 omits the dialog timeout", async () => {
      writeGuarded({ confirm: { tiers: ["xpremium"], timeoutMs: 0, onTimeout: "accept" } });
      expensive();
      const { input, dialogs } = await load({ answer: "y" });

      await input("plan a migration for the upload client");
      expect(dialogs[0].opts).toBeUndefined();
      expect(dialogs[0].title).toContain("0 free");
    });

    test("does not ask for a tier that is not guarded", async () => {
      writeGuarded({ confirm: { tiers: ["xpremium"], timeoutMs: 10000, onTimeout: "accept" } });
      stubFetch(() => Response.json(jevAnswers("implement", 1)));
      const { input, dialogs, setModel } = await load({ answer: "n" });

      await input("add a retry to the upload client");
      expect(dialogs).toEqual([]);
      expect(setModel).toEqual([models[1]]);
    });

    test("notify mode never opens the gate", async () => {
      writeGuarded({ mode: "notify" });
      expensive();
      const { input, dialogs, setModel } = await load({ answer: "" });

      await input("plan a migration for the upload client");
      expect(dialogs).toEqual([]);
      expect(setModel).toEqual([]);
    });

    test("the default config guards xpremium and nothing else", async () => {
      writeFileSync(
        join(cwd, ".pi", "pi-jev-model-router.json"),
        JSON.stringify({
          useDefaultModels: false,
          apiKey: "test-key",
          stateFile: join(cwd, "state.json"),
          cache: { aware: false },
          routes: { premium: [{ provider: "testprov", model: "prem-a" }] },
        }),
      );
      stubFetch(() => Response.json(jevAnswers("implement", 3)));
      const { input, dialogs } = await load({ answer: "y" });

      await input("plan a migration for the upload client");
      expect(dialogs).toEqual([]);
    });
  });

  describe("Codex quota integration", () => {
    const codexModels = ["sol", "luna"].map((id) => ({ provider: "openai-codex", id, cost }));
    const sol = { provider: "openai-codex", model: "sol", minQuota: { weekly: 0.2 } };
    const luna = { provider: "openai-codex", model: "luna", minQuota: { fiveHour: 0.05 } };
    function setup(patch: Record<string, unknown> = {}, fiveHourUsed = 90, weeklyUsed = 83) {
      writeProjectConfig({
        apiKey: "test-key",
        quota: { "openai-codex": { minQuota: { fiveHour: 0.05 }, onUnknown: "skip" } },
        routes: { quick: [{ provider: "testprov", model: "quick-a" }], standard: [], high: [], premium: [sol, luna], xpremium: [] },
        kindModels: {},
        ...patch,
      });
      globalThis.fetch = (async (url: string | URL | Request) => {
        fetchCalls.push(String(url));
        return String(url).includes("wham/usage") ? Response.json({ rate_limit: {
          primary_window: { used_percent: fiveHourUsed, limit_window_seconds: 18000 },
          secondary_window: { used_percent: weeklyUsed, limit_window_seconds: 604800 },
        } }) : Response.json(jevAnswers("implement", 3));
      }) as typeof fetch;
    }
    const loadCodex = (options: Parameters<typeof load>[0] = {}) => load({ models: [...models, ...codexModels], token: "test-token", ...options });

    test("falls back within the account chain and exposes the reason in why", async () => {
      setup();
      const { input, setModel, command, notes } = await loadCodex();
      await input("plan a migration for the upload client");
      expect(setModel).toEqual([codexModels[1]]);
      await command("jev-router", "why");
      expect(notes.some(([text]) => text.includes("sol skipped: codex weekly 17.0% < 20.0%"))).toBe(true);
      expect(fetchCalls.filter((url) => url.includes("wham/usage"))).toHaveLength(1);
    });
    test("shared-pool exhaustion walks to another provider", async () => {
      setup({}, 99, 10);
      const { input, setModel } = await loadCodex({ current: codexModels[0] });
      await input("plan a migration for the upload client");
      expect(setModel).toEqual([models[0]]);
    });
    test("tier override cannot select a quota-rejected target", async () => {
      setup({ confirm: { tiers: ["premium"] } });
      const { input, setModel, dialogs } = await loadCodex({ answer: "4" });
      await input("plan a migration for the upload client");
      expect(dialogs).toHaveLength(1);
      expect(setModel).toEqual([codexModels[1]]);
    });
    test("free override also rejects quota-ineligible models", async () => {
      setup({ confirm: { tiers: ["premium"] }, free: { enabled: true, policy: "fallback-only", pool: [sol, { provider: "testprov", model: "quick-a" }] } });
      const { input, setModel } = await loadCodex({ answer: "0" });
      await input("plan a migration for the upload client");
      expect(setModel).toEqual([models[0]]);
    });
    test("select-mode cheaper options filter quota-ineligible candidates", async () => {
      setup({ mode: "confirm", routes: { premium: [{ provider: "testprov", model: "prem-a" }], high: [sol, { provider: "testprov", model: "high-a" }] } });
      const { input, dialogs, setModel } = await loadCodex({ select: "Use high — testprov/high-a" });
      await input("plan a migration for the upload client");
      expect(dialogs[0].options).toContain("Use high — testprov/high-a");
      expect(setModel).toEqual([models[2]]);
    });
    test("all rejected routes block input instead of using an exhausted current model", async () => {
      setup({ routes: { quick: [], standard: [], high: [], premium: [sol, luna], xpremium: [] } }, 99, 99);
      const { input, setModel, notes, command } = await loadCodex({ current: codexModels[0] });
      expect(await input("plan a migration for the upload client")).toEqual({ action: "handled" });
      expect(setModel).toEqual([]);
      expect(notes.some(([text]) => text.includes("prompt not sent"))).toBe(true);
      await command("jev-router", "why");
      expect(notes.at(-1)?.[0]).toContain("luna skipped");
    });
    test("declining a switch cannot silently keep an exhausted current model", async () => {
      setup({ confirm: { tiers: ["premium"] } });
      const { input, notes } = await loadCodex({ current: codexModels[0], answer: "n" });
      expect(await input("plan a migration for the upload client")).toEqual({ action: "handled" });
      expect(notes.some(([text]) => text.includes("prompt not sent"))).toBe(true);
    });
    test("acknowledgements still reroute an exhausted current model", async () => {
      setup();
      const { input, setModel } = await loadCodex({ current: codexModels[0] });
      await input("continue");
      expect(setModel).toEqual([codexModels[1]]);
    });
    test("notify mode blocks an exhausted current model without switching", async () => {
      setup({ mode: "notify" });
      const { input, setModel, notes } = await loadCodex({ current: codexModels[0] });
      expect(await input("plan a migration for the upload client")).toEqual({ action: "handled" });
      expect(setModel).toEqual([]);
      expect(notes.some(([text]) => text.includes("prompt not sent"))).toBe(true);
    });
    test("Jev failure cannot fall through to an exhausted current model", async () => {
      setup();
      const { input, notes } = await loadCodex({ current: codexModels[0] });
      globalThis.fetch = (async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;
      expect(await input("plan a migration for the upload client")).toEqual({ action: "handled" });
      expect(notes.some(([text]) => text.includes("prompt not sent"))).toBe(true);
    });
    test("unknown use is visible even when stickiness keeps the current model", async () => {
      setup({ quota: { "openai-codex": { onUnknown: "use" } } });
      const { input, setModel, notes } = await loadCodex({ token: undefined, current: codexModels[0] });
      expect(await input("plan a migration for the upload client")).toEqual({ action: "continue" });
      expect(setModel).toEqual([]);
      expect(notes.some(([text]) => text.includes("quota unknown"))).toBe(true);
    });
    test("quota opt-out preserves routing even with target floors", async () => {
      setup({ quota: { "openai-codex": { enabled: false } } });
      const { input, setModel } = await loadCodex();
      await input("plan a migration for the upload client");
      expect(setModel).toEqual([codexModels[0]]);
      expect(fetchCalls.some((url) => url.includes("wham/usage"))).toBe(false);
    });
    test("revert cannot switch back to a quota-rejected previous model", async () => {
      setup();
      const { input, setModel, command, notes } = await loadCodex({ current: codexModels[0] });
      await input("plan a migration for the upload client");
      expect(setModel).toEqual([codexModels[1]]);
      await command("jev-router", "revert");
      expect(setModel).toEqual([codexModels[1]]);
      expect(notes.at(-1)?.[0]).toContain("cannot revert: model is quota-ineligible");
    });
    test("startup unknown skip walks to another provider without quota HTTP", async () => {
      setup();
      const { input, setModel, notes } = await loadCodex({ token: undefined, current: codexModels[0] });
      expect(await input("plan a migration for the upload client")).toEqual({ action: "continue" });
      expect(setModel).toEqual([models[0]]);
      expect(notes.some(([text]) => text.includes("quota unknown") && text.includes("onUnknown=skip"))).toBe(true);
      expect(fetchCalls.some((url) => url.includes("wham/usage"))).toBe(false);
    });
    test("startup unknown use emits a warning without needing credentials", async () => {
      setup({ quota: { "openai-codex": { onUnknown: "use" } } });
      const { input, setModel, notes } = await loadCodex({ token: undefined });
      await input("plan a migration for the upload client");
      expect(setModel).toEqual([codexModels[0]]);
      expect(notes.some(([text]) => text.includes("quota unknown"))).toBe(true);
      expect(fetchCalls.some((url) => url.includes("wham/usage"))).toBe(false);
    });
    test("/jev-router quota and status show the live reading", async () => {
      setup();
      const { command, notes } = await loadCodex();
      await command("jev-router", "quota");
      const quota = notes.at(-1)?.[0] ?? "";
      expect(quota).toContain("codex quota: on");
      expect(quota).toContain("fiveHour: 10.0% remaining");
      expect(quota).toContain("weekly: 17.0% remaining");
      expect(quota).toContain("fresh");
      await command("jev-router", "status");
      expect(notes.at(-1)?.[0]).toContain("quota: codex");
    });
    test("/jev-router quota explains a missing configuration", async () => {
      setup({ quota: undefined });
      const { command, notes } = await loadCodex({ token: undefined });
      await command("jev-router", "quota");
      expect(notes.at(-1)?.[0]).toContain("not configured");
    });
    test("a matching account reading gates the first prompt before the usage refresh completes", async () => {
      setup();
      writeFileSync(
        join(cwd, "state.json.quota.json"),
        JSON.stringify({ version: 1, accountKey: createHash("sha256").update("token:test-token").digest("hex"), snapshot: { fetchedAt: Date.now(), windows: { fiveHour: { remaining: 0.5 }, weekly: { remaining: 0.1 } } }, updatedAt: Date.now() }),
      );
      const usage = Promise.withResolvers<Response>();
      globalThis.fetch = (async (url: string | URL | Request) => {
        fetchCalls.push(String(url));
        return String(url).includes("wham/usage") ? usage.promise : Response.json(jevAnswers("implement", 3));
      }) as typeof fetch;
      try {
        const { input, setModel, command, notes } = await loadCodex({ current: codexModels[0] });
      await input("plan a migration for the upload client");
      expect(setModel).toEqual([codexModels[1]]);
      await command("jev-router", "why");
      expect(notes.some(([text]) => text.includes("sol skipped: codex weekly 10.0% < 20.0%"))).toBe(true);
        expect(fetchCalls.filter((url) => url.includes("wham/usage"))).toHaveLength(1);
      } finally { usage.resolve(new Response(null, { status: 503 })); }
    });
    test("an endpoint hard limit rejects targets whose percentages look healthy", async () => {
      setup();
      globalThis.fetch = (async (url: string | URL | Request) => {
        fetchCalls.push(String(url));
        return String(url).includes("wham/usage")
          ? Response.json({ rate_limit: { limit_reached: true, primary_window: { used_percent: 0, limit_window_seconds: 18000 }, secondary_window: { used_percent: 0, limit_window_seconds: 604800 } } })
          : Response.json(jevAnswers("implement", 3));
      }) as typeof fetch;
      const { input, setModel, notes } = await loadCodex({ current: codexModels[0] });
      expect(await input("plan a migration for the upload client")).toEqual({ action: "continue" });
      expect(setModel).toEqual([models[0]]);
      expect(notes.some(([text]) => text.includes("codex account limit reached"))).toBe(true);
    });
  });

  describe("/jev-router suggest", () => {
    const writeScores = (models: Record<string, unknown>) => {
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(scoresFile, JSON.stringify({ models }));
    };
    afterEach(() => {
      rmSync(scoresFile, { force: true });
      rmSync(generatedFile, { recursive: true, force: true });
    });

    test("prints a proposal from the scores file and pi's catalogue without writing anything", async () => {
      writeScores({ "testprov/prem-a": { score: 0.9 }, "testprov/std-a": { score: 0.6 }, "otherprov/x": { score: 0.9 } });
      const { command, notes } = await load();

      await command("jev-router", "suggest");
      const [text] = notes.at(-1)!;
      expect(text).toContain('"premium"');
      expect(text).toContain('"prem-a"');
      expect(text).toContain("otherprov/x");
      expect(existsSync(generatedFile)).toBe(false);
    });

    test("--write saves the generated file and applies it under hand-edited config", async () => {
      writeScores({
        "testprov/quick-a": { score: 0.6 },
        "testprov/high-a": { score: 0.75, kinds: { implement: 0.9 } },
      });
      const { command, notes } = await load();

      await command("jev-router", "suggest --write");
      const generated = JSON.parse(readFileSync(generatedFile, "utf8"));
      expect(generated.routes.standard).toEqual([{ provider: "testprov", model: "quick-a" }]);
      expect(generated.kindModels.implement).toEqual([{ provider: "testprov", model: "high-a", minTier: "premium", priority: 1 }]);

      await command("jev-router", "status");
      const [status] = notes.at(-1)!;
      expect(status).toContain("standard  testprov/std-a");
      expect(status).toContain("implement  standard–high: tier chain · premium: high-a");
    });

    test("--write refuses an empty proposal and keeps the existing generated file", async () => {
      mkdirSync(agentDir, { recursive: true });
      const previous = JSON.stringify({ routes: { high: [{ provider: "testprov", model: "high-a" }] } });
      writeFileSync(generatedFile, previous);
      writeScores({ "otherprov/not-in-catalogue": { score: 0.9 } });
      const { command, notes } = await load();

      await command("jev-router", "suggest --write");
      expect(notes.at(-1)).toEqual([expect.stringContaining("nothing to write"), "warning"]);
      expect(readFileSync(generatedFile, "utf8")).toBe(previous);
    });

    test("--write warns instead of throwing when the generated file can't be written", async () => {
      writeScores({ "testprov/prem-a": { score: 0.9 } });
      mkdirSync(join(generatedFile, "blocker"), { recursive: true });
      const { command, notes } = await load();

      await command("jev-router", "suggest --write");
      expect(notes.at(-1)).toEqual([expect.stringContaining(`can't write ${generatedFile}`), "warning"]);
      expect(readdirSync(agentDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });

    test("a missing scores file warns with its path", async () => {
      const { command, notes } = await load();

      await command("jev-router", "suggest");
      expect(notes.at(-1)).toEqual([expect.stringContaining(scoresFile), "warning"]);
    });
  });
});
