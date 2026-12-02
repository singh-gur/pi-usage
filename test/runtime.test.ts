import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveQuotaAuth, type AuthGateway, type PiAuthResult } from "../src/auth.ts";
import { bounded, createGetJson, createQuotaPostJson, isOffline } from "../src/http.ts";
import { UsageError, parseResetTime } from "../src/types.ts";

function gateway(setup: {
  configured?: boolean;
  resolved?: PiAuthResult | undefined;
  resolveThrows?: boolean;
  providerBaseUrl?: string;
}): AuthGateway {
  return {
    isConfigured: () => setup.configured ?? false,
    resolveAuth: async () => {
      if (setup.resolveThrows) throw new Error("secret internal detail");
      return setup.resolved;
    },
    providerInfo: () => (setup.providerBaseUrl !== undefined ? { baseUrl: setup.providerBaseUrl } : {}),
  };
}

// ----------------------------------------------------------------------- auth

const OFFICIAL = "https://openrouter.ai";

test("auth: unconfigured provider is not-configured, no auth call made", async () => {
  let resolveCalls = 0;
  const gw: AuthGateway = {
    isConfigured: () => false,
    resolveAuth: async () => {
      resolveCalls++;
      return undefined;
    },
    providerInfo: () => undefined,
  };
  const result = await resolveQuotaAuth(gw, "openrouter", OFFICIAL);
  assert.ok(result instanceof UsageError);
  assert.equal(result.kind, "not-configured");
  assert.equal(resolveCalls, 0);
});

test("auth: configured provider resolves an api key", async () => {
  const result = await resolveQuotaAuth(
    gateway({ configured: true, resolved: { auth: { apiKey: "k" }, source: "OPENROUTER_API_KEY" } }),
    "openrouter",
    OFFICIAL,
  );
  assert.deepEqual(result, { apiKey: "k", oauth: false });
});

test("auth: OAuth source marks oauth provenance", async () => {
  const result = await resolveQuotaAuth(
    gateway({ configured: true, resolved: { auth: { apiKey: "tok" }, source: "OAuth" } }),
    "openrouter",
    OFFICIAL,
  );
  assert.deepEqual(result, { apiKey: "tok", oauth: true });
});

test("auth: missing api key is an auth error", async () => {
  const result = await resolveQuotaAuth(
    gateway({ configured: true, resolved: { auth: {}, source: "stored" } }),
    "openrouter",
    OFFICIAL,
  );
  assert.ok(result instanceof UsageError && result.kind === "auth");
});

test("auth: undefined resolution is an auth error", async () => {
  const result = await resolveQuotaAuth(gateway({ configured: true, resolved: undefined }), "openrouter", OFFICIAL);
  assert.ok(result instanceof UsageError && result.kind === "auth");
});

test("auth: auth resolution failure is sanitized", async () => {
  const result = await resolveQuotaAuth(gateway({ configured: true, resolveThrows: true }), "openrouter", OFFICIAL);
  assert.ok(result instanceof UsageError && result.kind === "auth");
  assert.ok(!result.message.includes("secret internal detail"));
});

test("auth: every gateway failure is sanitized, including provider info after awaited auth", async () => {
  for (const method of ["isConfigured", "resolveAuth", "providerInfo"] as const) {
    const gw = gateway({ configured: true, resolved: { auth: { apiKey: "k" } } });
    gw[method] = () => { throw new Error("secret stale-context detail"); };
    const result = await resolveQuotaAuth(gw, "openrouter", OFFICIAL);
    assert.ok(result instanceof UsageError && result.kind === "auth", method);
    assert.equal(result.message, "Credential resolution failed");
  }
});

test("auth: session cancellation is preserved without exposing other gateway error details", async () => {
  const gw = gateway({ configured: true });
  const canceled = new UsageError("canceled", "Session changed; quota lookup canceled");
  gw.resolveAuth = async () => { throw canceled; };
  assert.equal(await resolveQuotaAuth(gw, "openrouter", OFFICIAL), canceled);
  gw.resolveAuth = async () => { throw new UsageError("auth", "secret internal detail"); };
  const result = await resolveQuotaAuth(gw, "openrouter", OFFICIAL);
  assert.ok(result instanceof UsageError);
  assert.equal(result.message, "Credential resolution failed");
});

test("auth: custom provider base URL is refused", async () => {
  const result = await resolveQuotaAuth(
    gateway({
      configured: true,
      resolved: { auth: { apiKey: "k" } },
      providerBaseUrl: "https://proxy.example.com/v1",
    }),
    "openrouter",
    OFFICIAL,
  );
  assert.ok(result instanceof UsageError && result.kind === "auth");
  assert.equal(result.message, "Provider routes through a custom base URL; quota lookup refused");
});

test("auth: auth-level base URL override to another origin is refused", async () => {
  const result = await resolveQuotaAuth(
    gateway({ configured: true, resolved: { auth: { apiKey: "k", baseUrl: "https://evil.example/v1" } } }),
    "openrouter",
    OFFICIAL,
  );
  assert.ok(result instanceof UsageError && result.kind === "auth");
});

test("auth: official-origin base URLs are accepted", async () => {
  const ok = await resolveQuotaAuth(
    gateway({
      configured: true,
      resolved: { auth: { apiKey: "k", baseUrl: "https://openrouter.ai/api/v1" } },
      providerBaseUrl: "https://openrouter.ai/api/v1",
    }),
    "openrouter",
    OFFICIAL,
  );
  assert.deepEqual(ok, { apiKey: "k", oauth: false });
});

test("auth: provider without any base URL (opencode-go shape) is accepted", async () => {
  const result = await resolveQuotaAuth(
    gateway({ configured: true, resolved: { auth: { apiKey: "k" } } }),
    "opencode-go",
    "https://opencode.ai",
  );
  assert.deepEqual(result, { apiKey: "k", oauth: false });
});

test("auth: built-in provider origin is accepted only without an auth-level override", async () => {
  // xai shape: Pi's built-in model API origin differs from the quota origin.
  const QUOTA = "https://cli-chat-proxy.grok.com";
  const ok = await resolveQuotaAuth(
    gateway({
      configured: true,
      resolved: { auth: { apiKey: "tok" }, source: "OAuth" },
      providerBaseUrl: "https://api.x.ai/v1",
    }),
    "xai",
    QUOTA,
    "https://api.x.ai",
  );
  assert.deepEqual(ok, { apiKey: "tok", oauth: true });

  const refused = await resolveQuotaAuth(
    gateway({
      configured: true,
      resolved: { auth: { apiKey: "tok", baseUrl: "https://api.x.ai/v1" }, source: "OAuth" },
      providerBaseUrl: "https://api.x.ai/v1",
    }),
    "xai",
    QUOTA,
    "https://api.x.ai",
  );
  assert.ok(refused instanceof UsageError && refused.kind === "auth", "auth-level override must still match the quota origin");
});

const COPILOT_QUOTA = "https://api.github.com";
const COPILOT_OAUTH_ORIGINS = [
  "https://api.individual.githubcopilot.com",
  "https://api.business.githubcopilot.com",
  "https://api.enterprise.githubcopilot.com",
] as const;

test("auth: Copilot OAuth routing accepts the exact declared origins only", async () => {
  const resolve = (resolved: PiAuthResult, origins?: readonly string[]) =>
    resolveQuotaAuth(gateway({ configured: true, resolved }), "github-copilot", COPILOT_QUOTA, undefined, origins);

  for (const origin of COPILOT_OAUTH_ORIGINS) {
    const ok = await resolve({ auth: { apiKey: "tok", baseUrl: origin }, source: "OAuth" }, COPILOT_OAUTH_ORIGINS);
    assert.deepEqual(ok, { apiKey: "tok", oauth: true }, origin);
  }
  // OAuth-provenance provider-level routing (no auth override) is accepted too.
  const providerLevel = await resolveQuotaAuth(
    gateway({ configured: true, resolved: { auth: { apiKey: "tok" }, source: "OAuth" }, providerBaseUrl: "https://api.business.githubcopilot.com" }),
    "github-copilot",
    COPILOT_QUOTA,
    undefined,
    COPILOT_OAUTH_ORIGINS,
  );
  assert.deepEqual(providerLevel, { apiKey: "tok", oauth: true });
  // The official quota origin remains accepted regardless of allowlist/provenance.
  assert.deepEqual(
    await resolve({ auth: { apiKey: "tok", baseUrl: "https://api.github.com/copilot_internal" }, source: "stored" }, COPILOT_OAUTH_ORIGINS),
    { apiKey: "tok", oauth: false },
  );

  const refused: Array<[string, PiAuthResult, readonly string[] | undefined]> = [
    ["lookalike domain", { auth: { apiKey: "tok", baseUrl: "https://api.business.githubcopilot.com.evil.com" }, source: "OAuth" }, COPILOT_OAUTH_ORIGINS],
    ["insecure http origin", { auth: { apiKey: "tok", baseUrl: "http://api.individual.githubcopilot.com" }, source: "OAuth" }, COPILOT_OAUTH_ORIGINS],
    ["custom proxy", { auth: { apiKey: "tok", baseUrl: "https://proxy.example.com/v1" }, source: "OAuth" }, COPILOT_OAUTH_ORIGINS],
    ["non-OAuth provenance", { auth: { apiKey: "tok", baseUrl: "https://api.individual.githubcopilot.com" }, source: "stored" }, COPILOT_OAUTH_ORIGINS],
    ["undeclared allowlist", { auth: { apiKey: "tok", baseUrl: "https://api.individual.githubcopilot.com" }, source: "OAuth" }, undefined],
  ];
  for (const [label, resolved, origins] of refused) {
    const result = await resolve(resolved, origins);
    assert.ok(result instanceof UsageError && result.kind === "auth", label);
    assert.equal(result.message, "Provider routes through a custom base URL; quota lookup refused", label);
  }
});

// ----------------------------------------------------------------------- http

type FetchCall = { url: string; headers: Record<string, string>; opts: RequestInit };

async function expectReject(kind: string, promise: Promise<unknown>): Promise<UsageError> {
  const error = await promise.then(
    () => assert.fail("expected rejection"),
    (e) => e,
  );
  assert.ok(error instanceof UsageError, `expected UsageError, got ${String(error)}`);
  assert.equal(error.kind, kind);
  return error;
}

function installFetch(impl: (url: URL, call: FetchCall) => Promise<Response> | Response): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      opts: { ...init, headers: (init?.headers ?? {}) } as RequestInit,
    };
    calls.push(call);
    return impl(new URL(String(input)), call);
  }) as typeof fetch;
  return calls;
}

test("http: GET-JSON parses a successful body and uses read-only safe options", async () => {
  const calls = installFetch(() => new Response(JSON.stringify({ a: 1 }), { status: 200 }));
  const getJson = createGetJson();
  const response = await getJson("https://openrouter.ai/api/v1/key", { authorization: "Bearer k" });
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, { a: 1 });
  assert.equal(calls[0]!.opts.method, "GET");
  assert.equal(calls[0]!.opts.redirect, "error");
  assert.equal(calls[0]!.headers.authorization, "Bearer k");
  assert.equal(calls[0]!.url, "https://openrouter.ai/api/v1/key");
});

test("http: non-error status codes are passed through for adapter mapping", async () => {
  installFetch(() => new Response("", { status: 401 }));
  const response = await createGetJson()("https://example.com/x", {});
  assert.equal(response.status, 401);
  assert.equal(response.data, null);
});

test("http: plain http and credentialed URLs are refused before any fetch", async () => {
  let fetches = 0;
  installFetch(() => {
    fetches++;
    return new Response("{}");
  });
  const getJson = createGetJson();
  await expectReject("request", getJson("http://openrouter.ai/api/v1/key", {}));
  await expectReject("request", getJson("https://user:pass@openrouter.ai/api/v1/key", {}));
  assert.equal(fetches, 0);
});

test("http: network failures are sanitized without upstream detail", async () => {
  installFetch(() => Promise.reject(new TypeError("getaddrinfo ENOTFOUND internal.host")));
  const error = await expectReject(
    "request",
    createGetJson()("https://openrouter.ai/api/v1/key", {}),
  );
  assert.equal(error.message, "Network request failed");
});

test("http: oversized bodies are rejected", async () => {
  installFetch(() => new Response("x".repeat(64), { status: 200 }));
  const getJson = createGetJson({ timeoutMs: 1_000, maxBytes: 16 });
  await expectReject("request", getJson("https://openrouter.ai/api/v1/key", {}));
});

test("http: non-JSON success bodies are rejected", async () => {
  installFetch(() => new Response("<html>not json</html>", { status: 200 }));
  await expectReject("request", createGetJson()("https://openrouter.ai/api/v1/key", {}));
});

test("http: requests time out", async () => {
  installFetch(
    (_url, call) =>
      new Promise<Response>((_resolve, reject) => {
        call.opts.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  const getJson = createGetJson({ timeoutMs: 20, maxBytes: 1024 });
  await expectReject("timeout", getJson("https://openrouter.ai/api/v1/key", {}));
});

test("http: outer signal abort maps to canceled", async () => {
  const controller = new AbortController();
  installFetch(
    (_url, call) =>
      new Promise<Response>((_resolve, reject) => {
        (call.opts.signal as AbortSignal).addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  const getJson = createGetJson({ timeoutMs: 5_000, maxBytes: 1024 }, controller.signal);
  const pending = getJson("https://openrouter.ai/api/v1/key", {});
  controller.abort();
  const error = await pending.catch((e) => e);
  assert.ok(error instanceof UsageError && error.kind === "canceled");
});

test("http: quota POST transport only accepts allowlisted read-only RPCs", async () => {
  const calls = installFetch(() => new Response(JSON.stringify({ groups: [] }), { status: 200 }));
  const postJson = createQuotaPostJson();
  await expectReject("request", postJson("https://example.com/v1internal:retrieveUserQuotaSummary", {}, {}));
  await expectReject("request", postJson("https://daily-cloudcode-pa.googleapis.com/v1internal:other", {}, {}));
  assert.equal(calls.length, 0);

  const primary = await postJson(
    "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    { authorization: "Bearer t" },
    {},
  );
  assert.equal(primary.status, 200);
  assert.equal(calls[0]!.opts.method, "POST");
  assert.equal(calls[0]!.opts.redirect, "error");
  assert.equal(calls[0]!.headers["content-type"], "application/json");

  const fallback = await postJson(
    "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    { authorization: "Bearer t" },
    {},
  );
  assert.equal(fallback.status, 200);
  assert.equal(calls.length, 2);
});

// ------------------------------------------------------------- bounds & misc

test("bounded: passes through fast work and bounds slow work", async () => {
  assert.equal(await bounded(Promise.resolve(7), 1_000), 7);
  const slow = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 80));
  slow.catch(() => {}); // late results are discarded, never unhandled
  const error = await bounded(slow, 10).catch((e) => e);
  assert.ok(error instanceof UsageError && error.kind === "timeout");
});

test("isOffline mirrors PI_OFFLINE presence", () => {
  const had = process.env.PI_OFFLINE;
  try {
    delete process.env.PI_OFFLINE;
    assert.equal(isOffline(), false);
    process.env.PI_OFFLINE = "";
    assert.equal(isOffline(), true);
    process.env.PI_OFFLINE = "1";
    assert.equal(isOffline(), true);
  } finally {
    if (had === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = had;
  }
});

test("parseResetTime handles epoch ms, epoch s, ISO strings, and rejects junk", () => {
  assert.equal(parseResetTime(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(parseResetTime(1_700_000_000), 1_700_000_000_000);
  assert.equal(parseResetTime("2023-11-14T22:13:20Z"), 1_700_000_000_000);
  assert.equal(parseResetTime(null), undefined);
  assert.equal(parseResetTime("not-a-date"), undefined);
  assert.equal(parseResetTime(0), undefined);
  assert.equal(parseResetTime(Number.NaN), undefined);
});

// ------------------------------------------------- monitor (cache/scheduler)

import { mock } from "node:test";
import {
  EVENT_MIN_AGE_MS,
  POLL_INTERVAL_MS,
  STATUS_KEY,
  UsageMonitor,
  type MonitorSession,
} from "../src/refresh.ts";
import type { GetJson } from "../src/http.ts";
import type { SharedClaim, SharedCoordination, SharedOutcome, SharedView } from "../src/coordination.ts";
import type { UsageSettings } from "../src/settings.ts";
import type { QuotaAdapter, QuotaWindow } from "../src/types.ts";

type GateResult = { status: number; data: unknown; retryAfterMs?: number };

function monitorAdapter(id: string, makeWindows: (now: number) => QuotaWindow[]): QuotaAdapter {
  return {
    id,
    name: id === "opencode-go" ? "OpenCode Go" : id,
    officialOrigin: `https://${id}.example`,
    domainLabel: "test quota",
    async fetchQuota(_auth, getJson) {
      const response = await getJson(`https://${id}.example/usage`, {});
      if (response.status !== 200) throw new UsageError("request", `HTTP ${response.status}`);
      return {
        providerId: id,
        providerName: id === "opencode-go" ? "OpenCode Go" : id,
        domainLabel: "test quota",
        capturedAt: Date.now(),
        windows: makeWindows(Date.now()),
      };
    },
  };
}

interface MonitorEnv {
  monitor: UsageMonitor;
  session: MonitorSession;
  statusCalls: Array<{ key: string; text: string | undefined }>;
  calls: string[];
  gate: { promise: Promise<GateResult>; resolve: (value: GateResult) => void };
  adapters: QuotaAdapter[];
  setKey(key: string): void;
}

function monitorEnv(options: {
  responses?: Array<GateResult>;
  gated?: boolean;
  configured?: string[];
  makeWindows?: (now: number) => QuotaWindow[];
  settings?: UsageSettings;
  coordination?: FakeCoordination;
} = {}): MonitorEnv {
  const responses = options.responses ?? [{ status: 200, data: {} }];
  const configured = new Set(options.configured ?? ["opencode-go", "openrouter"]);
  let apiKey = "key-1";
  const calls: string[] = [];
  const statusCalls: Array<{ key: string; text: string | undefined }> = [];
  const gate = Promise.withResolvers<GateResult>();
  let index = 0;
  const getJson: GetJson = async (url) => {
    calls.push(url);
    if (options.gated) return gate.promise;
    const response = responses[Math.min(index, responses.length - 1)]!;
    index++;
    return response;
  };
  const adapters = [
    monitorAdapter("opencode-go", options.makeWindows ?? ((now) => [{ label: "rolling", usedPercent: 12.5, resetsAt: now + 3_600_000 }])),
    monitorAdapter("openrouter", options.makeWindows ?? ((now) => [{ label: "key", usedPercent: 40 }])),
  ];
  const session: MonitorSession = {
    gateway: {
      isConfigured: (id) => configured.has(id),
      resolveAuth: async () => ({ auth: { apiKey } }),
      providerInfo: () => undefined,
    },
    mode: "tui",
    setStatus: (key, text) => statusCalls.push({ key, text }),
  };
  const monitor = new UsageMonitor({
    adapters,
    createRequester: () => getJson,
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.coordination ? { coordination: options.coordination } : {}),
  });
  return {
    monitor,
    session,
    statusCalls,
    calls,
    gate,
    adapters,
    setKey: (key) => (apiKey = key),
  };
}

/** Drain microtask chains without real timers (mock-timer safe). */
const drain = async (turns = 30): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const lastStatus = (env: MonitorEnv) => env.statusCalls[env.statusCalls.length - 1];

test("monitor: session start refreshes only the active provider and sets the footer", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.equal(env.calls.length, 1);
    assert.ok(env.calls[0]!.includes("opencode-go.example"));
    const footer = lastStatus(env);
    assert.equal(footer!.key, STATUS_KEY);
    assert.ok(/87\.5%/.test(footer!.text!) && /left/.test(footer!.text!), footer!.text ?? "");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: five-minute poll refreshes only the active provider", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    mock.timers.tick(POLL_INTERVAL_MS);
    await drain();
    mock.timers.tick(POLL_INTERVAL_MS);
    await drain();
    assert.equal(env.calls.filter((c) => c.includes("opencode-go")).length, 3, "initial + two polls");
    assert.equal(env.calls.filter((c) => c.includes("openrouter")).length, 0, "inactive provider never polled");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: poll interval is configurable and can be disabled", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const oneMinute = monitorEnv({
      settings: { footerFormat: "full", pollIntervalMinutes: 1, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 10 },
    });
    oneMinute.monitor.startSession(oneMinute.session, "opencode-go");
    await drain();
    mock.timers.tick(60_000);
    await drain();
    assert.equal(oneMinute.calls.length, 2, "one-minute poll applied");
    oneMinute.monitor.shutdown();

    const disabled = monitorEnv({
      settings: { footerFormat: "full", pollIntervalMinutes: 0, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 10 },
    });
    disabled.monitor.startSession(disabled.session, "opencode-go");
    await drain();
    mock.timers.tick(POLL_INTERVAL_MS * 2);
    await drain();
    assert.equal(disabled.calls.length, 1, "off keeps the initial refresh but schedules no poll");
    disabled.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: agent_settled skips fresh data and refreshes once it is 60s old", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    env.monitor.onAgentSettled();
    await drain();
    assert.equal(env.calls.length, 1, "fresh data is not re-fetched");
    mock.timers.tick(EVENT_MIN_AGE_MS + 1_000);
    env.monitor.onAgentSettled();
    await drain();
    assert.equal(env.calls.length, 2);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: after-turn refresh can be disabled", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({
      settings: { footerFormat: "full", pollIntervalMinutes: 5, refreshAfterTurn: false, showSessionBar: true, resetThresholdPercent: 10 },
    });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    mock.timers.tick(EVENT_MIN_AGE_MS + 1_000);
    await env.monitor.onAgentSettled();
    assert.equal(env.calls.length, 1);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: a passed reset time forces a refresh despite fresh data", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({ makeWindows: (now) => [{ label: "rolling", usedPercent: 10, resetsAt: now + 1_000 }] });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    mock.timers.tick(2_000); // reset time passes; data age only 2s
    env.monitor.onAgentSettled();
    await drain();
    assert.equal(env.calls.length, 2, "passed reset needs fresh data, not assumed replenishment");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: overlapping command/timer/event requests share one in-flight refresh", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({ gated: true });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    const command = env.monitor.refreshProvider(env.adapters[0]!);
    const event = env.monitor.refreshProvider(env.adapters[0]!);
    await drain();
    assert.equal(env.calls.length, 1, "deduplicated");
    env.gate.resolve({ status: 200, data: {} });
    await Promise.all([command, event]);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: failures back off exponentially and manual queries respect backoff", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({ responses: [{ status: 500, data: {} }] });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.equal(env.calls.length, 1);
    assert.match(lastStatus(env)!.text!, /request error · retry 30s/);

    env.monitor.onAgentSettled(); // inside 30s backoff
    await drain();
    assert.equal(env.calls.length, 1, "no request while backing off");

    const manual = await env.monitor.refreshProvider(env.adapters[0]!);
    assert.equal(env.calls.length, 1, "manual query also respects backoff");
    assert.equal(manual.error?.kind, "canceled");

    mock.timers.tick(POLL_INTERVAL_MS); // t=300s: backoff (30s) long expired
    await drain();
    assert.equal(env.calls.length, 2, "poll retries after backoff");
    assert.match(lastStatus(env)!.text!, /request error · retry 1m/, "second failure doubles backoff");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: valid server Retry-After guidance is the backoff floor", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({ responses: [{ status: 429, data: {}, retryAfterMs: 60_000 }] });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    mock.timers.tick(31_000); // past the default 30s exponential floor
    env.monitor.onAgentSettled();
    await drain();
    assert.equal(env.calls.length, 1, "server-imposed 60s backoff is honored");
    mock.timers.tick(30_000); // t=61s: server guidance expired
    env.monitor.onAgentSettled();
    await drain();
    assert.equal(env.calls.length, 2);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: cache is partitioned by credential; account change never serves stale-account data", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.ok(await env.monitor.serveCached("opencode-go"));

    env.setKey("key-2"); // account switch: same provider, different credentials
    assert.equal(await env.monitor.serveCached("opencode-go"), undefined, "other account's result is not served");

    mock.timers.tick(EVENT_MIN_AGE_MS + 1_000);
    env.monitor.onAgentSettled();
    await drain();
    assert.equal(env.calls.length, 2, "new account refreshes");
    assert.ok(await env.monitor.serveCached("opencode-go"));
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: obsolete results are discarded after shutdown", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({ gated: true });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    env.monitor.shutdown();
    assert.deepEqual(lastStatus(env), { key: STATUS_KEY, text: undefined }, "status removed on shutdown");

    env.gate.resolve({ status: 200, data: {} }); // late completion after shutdown
    await drain();
    assert.equal(await env.monitor.serveCached("opencode-go"), undefined, "late result never enters the cache");
    const afterShutdown = env.statusCalls.length;
    mock.timers.tick(POLL_INTERVAL_MS * 3);
    await drain();
    assert.equal(env.calls.length, 1, "no further networking after shutdown");
    assert.equal(env.statusCalls.length, afterShutdown, "no status updates from disposed session");
  } finally {
    mock.timers.reset();
  }
});

test("monitor: cache validation discards auth results from a replaced session", async () => {
  const env = monitorEnv();
  try {
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.ok(await env.monitor.serveCached("opencode-go"));
    const gate = Promise.withResolvers<PiAuthResult>();
    env.session.gateway.resolveAuth = () => gate.promise;
    const cached = env.monitor.serveCached("opencode-go");
    env.monitor.shutdown();
    env.monitor.startSession(env.session, undefined);
    gate.resolve({ auth: { apiKey: "key-1", baseUrl: "https://opencode-go.example" } });
    assert.equal(await cached, undefined, "even valid auth overrides cannot revive old cache reads");
  } finally {
    env.monitor.shutdown();
  }
});

test("monitor: shutdown during auth or coordination prevents late networking", async () => {
  for (const stage of ["auth", "coordination"] as const) {
    const gate = Promise.withResolvers<void>();
    const shared = new FakeCoordination();
    const env = monitorEnv({ coordination: shared });
    if (stage === "auth") {
      const resolveAuth = env.session.gateway.resolveAuth;
      env.session.gateway.resolveAuth = async (id) => {
        await gate.promise;
        return resolveAuth(id);
      };
    } else {
      const claim = shared.claim.bind(shared);
      shared.claim = async (id, key) => {
        await gate.promise;
        return claim(id, key);
      };
    }
    try {
      env.monitor.startSession(env.session, "opencode-go");
      await drain();
      env.monitor.shutdown();
      const statusCount = env.statusCalls.length;
      gate.resolve();
      await drain();
      assert.equal(env.calls.length, 0, stage);
      assert.equal(env.statusCalls.length, statusCount, "no disposed UI updates");
      assert.equal(shared.claims, stage === "auth" ? 0 : 1);
      assert.equal(shared.outcomes.length, stage === "auth" ? 0 : 1, "late lock is released");
      assert.ok(shared.outcomes.every((outcome) => outcome === undefined), "no obsolete success/backoff recorded");
    } finally {
      gate.resolve();
      env.monitor.shutdown();
    }
  }
});

test("monitor: failed refresh keeps old data visible but marked stale", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({ responses: [{ status: 200, data: {} }, { status: 500, data: {} }] });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.ok(/87\.5%/.test(lastStatus(env)!.text!), "old data stays visible");

    mock.timers.tick(EVENT_MIN_AGE_MS + 1_000);
    env.monitor.onAgentSettled();
    await drain();
    const footer = lastStatus(env)!.text!;
    assert.ok(/87\.5%/.test(footer) && /left/.test(footer), "old data stays visible");
    assert.match(footer, /stale/, "but is explicitly marked stale");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: model switch refreshes the new active provider only on provider change", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    env.monitor.setActiveProvider("openrouter");
    await drain();
    assert.equal(env.calls.filter((c) => c.includes("openrouter")).length, 1);
    env.monitor.setActiveProvider("openrouter"); // same provider: no request storm
    await drain();
    assert.equal(env.calls.filter((c) => c.includes("openrouter")).length, 1);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: footer format changes apply immediately and off suppresses automatic work", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    env.monitor.setSettings({ footerFormat: "compact", pollIntervalMinutes: 5, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 10 });
    await drain();
    assert.equal(lastStatus(env)?.text, "🟢 87.5%", "cached footer rerenders compactly");

    env.monitor.setSettings({ footerFormat: "off", pollIntervalMinutes: 5, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 10 });
    await drain();
    assert.deepEqual(lastStatus(env), { key: STATUS_KEY, text: undefined });
    mock.timers.tick(POLL_INTERVAL_MS * 2);
    await drain();
    assert.equal(env.calls.length, 1, "disabled footer has no automatic refresh work");

    await env.monitor.refreshProvider(env.adapters[0]!);
    assert.equal(env.calls.length, 2, "manual /usage refresh remains available");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: unsupported active provider clears the footer", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "zai"); // not among the env's adapters
    await drain();
    assert.deepEqual(lastStatus(env), { key: STATUS_KEY, text: undefined });
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: non-tui sessions do no networking and set no status", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv();
    env.session.mode = "rpc";
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    mock.timers.tick(POLL_INTERVAL_MS * 2);
    await drain();
    assert.equal(env.calls.length, 0);
    assert.equal(env.statusCalls.length, 0);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: PI_OFFLINE suppresses quota networking", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  process.env.PI_OFFLINE = "1";
  try {
    const env = monitorEnv();
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    const manual = await env.monitor.refreshProvider(env.adapters[0]!);
    assert.equal(env.calls.length, 0);
    assert.equal(manual.error?.kind, "canceled");
    env.monitor.shutdown();
  } finally {
    delete process.env.PI_OFFLINE;
    mock.timers.reset();
  }
});

test("monitor: refresh and cached-result validation share the OAuth-origin routing policy", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const adapter: QuotaAdapter = {
      id: "github-copilot",
      name: "GitHub Copilot",
      officialOrigin: "https://api.github.com",
      allowedOAuthOrigins: ["https://api.business.githubcopilot.com"],
      domainLabel: "test quota",
      async fetchQuota(_auth, getJson) {
        const response = await getJson("https://api.github.com/copilot_internal/user", {});
        if (response.status !== 200) throw new UsageError("request", `HTTP ${response.status}`);
        return {
          providerId: "github-copilot",
          providerName: "GitHub Copilot",
          domainLabel: "test quota",
          capturedAt: Date.now(),
          windows: [{ label: "main allowance", usedPercent: 37.5 }],
        };
      },
    };
    const statusCalls: Array<{ key: string; text: string | undefined }> = [];
    const session: MonitorSession = {
      gateway: {
        isConfigured: () => true,
        resolveAuth: async () => ({ auth: { apiKey: "tok", baseUrl: "https://api.business.githubcopilot.com" }, source: "OAuth" }),
        providerInfo: () => undefined,
      },
      mode: "tui",
      setStatus: (key, text) => statusCalls.push({ key, text }),
    };
    const calls: string[] = [];
    const monitor = new UsageMonitor({
      adapters: [adapter],
      createRequester: () => async (url: string) => {
        calls.push(url);
        return { status: 200, data: {} };
      },
    });
    monitor.startSession(session, "github-copilot");
    await drain();
    assert.equal(calls.length, 1, "refresh accepted the OAuth routing origin");
    assert.ok(await monitor.serveCached("github-copilot"), "cache validation applies the same policy");
    monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

// ------------------------------------------------------- provider reporting

test("monitor: a disabled provider performs no networking and clears its footer", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const env = monitorEnv({
      settings: { footerFormat: "full", pollIntervalMinutes: 5, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 10,
        providers: { "opencode-go": { disabled: true } } },
    });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    mock.timers.tick(POLL_INTERVAL_MS * 2);
    await drain();
    await env.monitor.onAgentSettled();
    assert.equal(env.calls.length, 0, "disabled provider never fetches");
    assert.ok(await env.monitor.serveCached("opencode-go") === undefined);
    const manual = await env.monitor.refreshProvider(env.adapters[0]!);
    assert.equal(manual.error?.message, "Reporting is disabled for this provider");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: per-provider switches disable timed poll or after-turn refresh independently", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const noPoll = monitorEnv({
      settings: { footerFormat: "full", pollIntervalMinutes: 5, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 10,
        providers: { "opencode-go": { poll: false } } },
    });
    noPoll.monitor.startSession(noPoll.session, "opencode-go");
    await drain();
    mock.timers.tick(POLL_INTERVAL_MS);
    await drain();
    assert.equal(noPoll.calls.length, 1, "initial refresh happened, poll skipped");
    noPoll.monitor.shutdown();

    const noTurn = monitorEnv({
      settings: { footerFormat: "full", pollIntervalMinutes: 5, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 10,
        providers: { "opencode-go": { refreshAfterTurn: false } } },
    });
    noTurn.monitor.startSession(noTurn.session, "opencode-go");
    await drain();
    mock.timers.tick(EVENT_MIN_AGE_MS + 1_000);
    await noTurn.monitor.onAgentSettled();
    assert.equal(noTurn.calls.length, 1, "settled refresh skipped per provider");
    noTurn.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

// --------------------------------------------------- shared coordination

class FakeCoordination {
  readonly state = new Map<string, SharedView>();
  acquired = true;
  claims = 0;
  outcomes: Array<SharedOutcome | undefined> = [];

  async claim(providerId: string, apiKey: string): Promise<SharedClaim> {
    this.claims++;
    const key = `${providerId}:${apiKey}`;
    const view = this.state.get(key) ?? {};
    const release = (outcome?: SharedOutcome): Promise<void> => {
      this.outcomes.push(outcome);
      if (outcome?.lastRefreshAt !== undefined) {
        this.state.set(key, { lastRefreshAt: outcome.lastRefreshAt, backoffUntil: 0, failures: 0, usage: outcome.usage });
      } else if (outcome?.backoffUntil !== undefined) {
        this.state.set(key, { ...this.state.get(key), backoffUntil: outcome.backoffUntil, failures: outcome.failures });
      }
      return Promise.resolve();
    };
    return Promise.resolve({ view, acquired: this.acquired, degraded: false, release });
  }
}

test("monitor: shared backoff from another instance defers every trigger", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const shared = new FakeCoordination();
    shared.state.set("opencode-go:key-1", { backoffUntil: 60_000, failures: 2, lastRefreshAt: 0 });
    const env = monitorEnv({ responses: [{ status: 200, data: {} }], coordination: shared });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.equal(env.calls.length, 0, "no fetch while the shared backoff holds");
    assert.match(lastStatus(env)!.text!, /retry 1m/, "footer shows the shared retry window");

    const manual = await env.monitor.refreshProvider(env.adapters[0]!);
    assert.equal(manual.error?.message, "Refresh deferred: provider backoff active");
    assert.equal(env.calls.length, 0);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: success and failure outcomes are recorded back to the shared slot", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const shared = new FakeCoordination();
    const env = monitorEnv({ responses: [{ status: 200, data: {} }], coordination: shared });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.equal(env.calls.length, 1);
    const success = shared.outcomes[0];
    assert.ok(success?.lastRefreshAt !== undefined, "successful refresh recorded");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const shared = new FakeCoordination();
    const env = monitorEnv({ responses: [{ status: 429, data: {}, retryAfterMs: 60_000 }], coordination: shared });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.equal(env.calls.length, 1);
    const failure = shared.outcomes[0];
    assert.ok((failure?.backoffUntil ?? 0) >= 60_000, "server Retry-After is shared as backoff");
    assert.equal(failure?.failures, 1);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: settled refresh skips when another instance captured moments ago", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const shared = new FakeCoordination();
    const env = monitorEnv({ coordination: shared });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.equal(env.calls.length, 1, "session fill proceeds; outcome recorded");
    const recorded = shared.state.get("opencode-go:key-1")!;
    assert.ok(recorded.lastRefreshAt !== undefined);

    shared.state.set("opencode-go:key-1", { ...recorded, lastRefreshAt: EVENT_MIN_AGE_MS + 1_000 });
    mock.timers.tick(EVENT_MIN_AGE_MS + 2_000);
    await env.monitor.onAgentSettled();
    assert.equal(env.calls.length, 1, "another session refreshed this provider seconds ago; skip");
    assert.ok(await env.monitor.serveCached("opencode-go"), "own cached data still served");
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: a skipped poll adopts another instance's newer snapshot without stale", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const shared = new FakeCoordination();
    const env = monitorEnv({ coordination: shared });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    assert.equal(env.calls.length, 1);
    assert.ok(shared.outcomes[0]?.usage, "successful snapshot is shared");

    // Another instance refreshed 30s before our poll and saw 90% used.
    const capturedAt = POLL_INTERVAL_MS - 30_000;
    shared.state.set("opencode-go:key-1", {
      lastRefreshAt: capturedAt,
      usage: { providerId: "opencode-go", providerName: "OpenCode Go", domainLabel: "test quota", capturedAt,
        windows: [{ label: "rolling", usedPercent: 90, resetsAt: capturedAt + 3_600_000 }] },
    });
    mock.timers.tick(POLL_INTERVAL_MS);
    await drain(60);
    assert.equal(env.calls.length, 1, "poll skipped: no duplicate request");
    assert.equal((await env.monitor.serveCached("opencode-go"))?.windows[0]?.usedPercent, 90, "shared data adopted");
    const footer = lastStatus(env)!.text!;
    assert.match(footer, /10% left/);
    assert.doesNotMatch(footer, /stale/, "a coordination skip is not a failure");

    // A manual refresh refused by a busy slot still marks the data stale (resets need own data).
    shared.acquired = false;
    await env.monitor.refreshProvider(env.adapters[0]!);
    await drain();
    assert.match(lastStatus(env)!.text!, /stale/);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: an older shared snapshot never replaces newer own data", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const shared = new FakeCoordination();
    const env = monitorEnv({ coordination: shared });
    env.monitor.startSession(env.session, "opencode-go");
    await drain();
    shared.state.set("opencode-go:key-1", {
      lastRefreshAt: POLL_INTERVAL_MS - 30_000,
      usage: { providerId: "opencode-go", providerName: "OpenCode Go", domainLabel: "test quota", capturedAt: -1,
        windows: [{ label: "rolling", usedPercent: 99 }] },
    });
    mock.timers.tick(POLL_INTERVAL_MS);
    await drain(60);
    assert.equal(env.calls.length, 1);
    assert.equal((await env.monitor.serveCached("opencode-go"))?.windows[0]?.usedPercent, 12.5, "own newer data kept");
    assert.doesNotMatch(lastStatus(env)!.text!, /stale/);
    env.monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

// ------------------------------------------------ inventory gating & backoff

function inventoryAdapter(state: { used: number; failing?: boolean; inventoryCalls: number }, maxBackoffMs?: number): QuotaAdapter {
  return {
    id: "inv",
    name: "Inv",
    officialOrigin: "https://inv.example",
    domainLabel: "test quota",
    ...(maxBackoffMs === undefined ? {} : { maxBackoffMs }),
    async fetchQuota() {
      if (state.failing) throw new UsageError("request", "HTTP 429");
      return {
        providerId: "inv", providerName: "Inv", domainLabel: "test quota", capturedAt: Date.now(),
        windows: [{ label: "5-hour", durationSeconds: 18_000, usedPercent: state.used, resetsAt: Date.now() + 3_600_000 }],
      };
    },
    async fetchResets() {
      state.inventoryCalls++;
      return { offers: [] };
    },
  };
}

function inventorySession(): MonitorSession {
  return {
    gateway: { isConfigured: () => true, resolveAuth: async () => ({ auth: { apiKey: "k" } }), providerInfo: () => undefined },
    mode: "tui",
    setStatus: () => {},
  };
}

test("monitor: automatic refreshes fetch the reset inventory only when the 5-hour window is low; /usage always does", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const state = { used: 50, inventoryCalls: 0 };
    const adapter = inventoryAdapter(state);
    const monitor = new UsageMonitor({ adapters: [adapter], createRequester: () => async () => ({ status: 200, data: {} }) });
    monitor.startSession(inventorySession(), "inv");
    await drain();
    assert.equal(state.inventoryCalls, 0, "healthy quota: one request per automatic refresh");

    state.used = 95; // 5% remaining, below the default 10% notice threshold
    mock.timers.tick(POLL_INTERVAL_MS);
    await drain();
    assert.equal(state.inventoryCalls, 1, "low quota: inventory needed for the notice");

    state.used = 10;
    await monitor.refreshProvider(adapter);
    assert.equal(state.inventoryCalls, 2, "a manual /usage refresh always includes the inventory");

    monitor.setSettings({ footerFormat: "full", pollIntervalMinutes: 5, refreshAfterTurn: true, showSessionBar: true, resetThresholdPercent: 0 });
    state.used = 99;
    mock.timers.tick(POLL_INTERVAL_MS);
    await drain();
    assert.equal(state.inventoryCalls, 2, "notices disabled: automatic refreshes never need the inventory");
    monitor.shutdown();
  } finally {
    mock.timers.reset();
  }
});

test("monitor: an adapter-specific backoff cap extends the 5 minute default", async () => {
  const failFiveTimes = async (maxBackoffMs?: number): Promise<string> => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    try {
      const state = { used: 0, failing: true, inventoryCalls: 0 };
      const statuses: Array<string | undefined> = [];
      const session = inventorySession();
      session.setStatus = (_key, text) => statuses.push(text);
      const monitor = new UsageMonitor({
        adapters: [inventoryAdapter(state, maxBackoffMs)],
        createRequester: () => async () => ({ status: 200, data: {} }),
      });
      monitor.startSession(session, "inv");
      await drain();
      for (let i = 0; i < 4; i++) {
        mock.timers.tick(POLL_INTERVAL_MS);
        await drain();
      }
      monitor.shutdown();
      return statuses.filter((text) => text !== undefined).pop()!;
    } finally {
      mock.timers.reset();
    }
  };
  // Failure 5 backs off 30s * 2^4 = 480s, above the default 300s cap.
  assert.match(await failFiveTimes(), /retry 5m/, "default cap is 5 minutes");
  assert.match(await failFiveTimes(15 * 60_000), /retry 8m/, "Anthropic-style cap lets the exponential growth continue");
});
