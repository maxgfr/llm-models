import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { anySignal, listEndpointModels, testConnection } from "../connection.js";
import { clearProviders, registerProvider } from "../registry.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

interface Call {
  url: string;
  headers: Record<string, string>;
  signal?: AbortSignal | null;
}

let calls: Call[] = [];

/** A fetch that records each call and answers with `respond`. */
function fakeFetch(respond: (call: Call) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      signal: init?.signal,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Never answers, until the request's signal aborts. */
const hang = (call: Call) =>
  new Promise<Response>((_, reject) => {
    call.signal?.addEventListener("abort", () => reject(call.signal?.reason));
  });

beforeEach(() => {
  calls = [];
  clearProviders();
});

describe("testConnection, models mode", () => {
  it("lists the models of a custom endpoint, with a bearer token only when there is a key", async () => {
    const fetch = fakeFetch(() => json({ data: [{ id: "llama3.2" }, { id: "qwen3" }] }));
    const result = await testConnection(
      { apiKey: "", model: "", customEndpoint: "http://localhost:11434/v1/" },
      { fetch },
    );
    expect(result).toEqual({ ok: true, modelCount: 2, models: ["llama3.2", "qwen3"] });
    expect(calls[0].url).toBe("http://localhost:11434/v1/models");
    expect(calls[0].headers.authorization).toBeUndefined();

    await testConnection(
      { apiKey: "lm", model: "", customEndpoint: "http://localhost:1234/v1" },
      { fetch },
    );
    expect(calls[1].headers.authorization).toBe("Bearer lm");
  });

  it("is reachable even when the server answers without a list", async () => {
    const fetch = fakeFetch(() => new Response("ok"));
    expect(await listEndpointModels("http://x/v1", "", { fetch })).toEqual({
      ok: true,
      modelCount: 0,
      models: [],
    });
  });

  it("sends each provider's own auth headers to its API", async () => {
    const fetch = fakeFetch(() => json({ data: [] }));
    const base = { model: "m", apiKey: "key" };
    await testConnection(
      { ...base, providerNpm: "@ai-sdk/anthropic", providerApi: "https://api.anthropic.com/v1" },
      { fetch },
    );
    await testConnection(
      {
        ...base,
        providerNpm: "@ai-sdk/google",
        providerApi: "https://generativelanguage.googleapis.com/v1beta",
      },
      { fetch },
    );
    await testConnection(
      { ...base, providerNpm: "@ai-sdk/mistral", providerApi: "https://api.mistral.ai/v1/" },
      { fetch },
    );
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.anthropic.com/v1/models",
      "https://generativelanguage.googleapis.com/v1beta/models",
      "https://api.mistral.ai/v1/models",
    ]);
    expect(calls[0].headers).toMatchObject({
      "x-api-key": "key",
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    });
    expect(calls[0].headers.authorization).toBeUndefined();
    expect(calls[1].headers["x-goog-api-key"]).toBe("key");
    expect(calls[1].headers.authorization).toBeUndefined();
    expect(calls[2].headers.authorization).toBe("Bearer key");
  });

  it("sends the same auth headers for a provider named by its short name", async () => {
    // registerProvider and createModel take "anthropic" as "@ai-sdk/anthropic"
    const fetch = fakeFetch(() => json({ data: [] }));
    await testConnection(
      {
        apiKey: "key",
        model: "m",
        providerNpm: "anthropic",
        providerApi: "https://api.z.ai/api/anthropic",
      },
      { fetch },
    );
    await testConnection(
      {
        apiKey: "key",
        model: "m",
        providerNpm: "google",
        providerApi: "https://generativelanguage.googleapis.com/v1beta",
      },
      { fetch },
    );
    expect(calls[0].url).toBe("https://api.z.ai/api/anthropic/v1/models");
    expect(calls[0].headers["x-api-key"]).toBe("key");
    expect(calls[0].headers.authorization).toBeUndefined();
    expect(calls[1].headers["x-goog-api-key"]).toBe("key");
    expect(calls[1].headers.authorization).toBeUndefined();
  });

  it("lists Gemini's models by name", async () => {
    const fetch = fakeFetch(() =>
      json({ models: [{ name: "models/gemini-3-pro" }, { name: "models/gemini-3-flash" }] }),
    );
    expect(
      await testConnection(
        {
          apiKey: "key",
          model: "m",
          providerNpm: "@ai-sdk/google",
          providerApi: "https://generativelanguage.googleapis.com/v1beta",
        },
        { fetch },
      ),
    ).toEqual({ ok: true, modelCount: 2, models: ["gemini-3-pro", "gemini-3-flash"] });
  });

  it("sends Anthropic's direct-browser header to Anthropic's own host only", async () => {
    const fetch = fakeFetch(() => json({ data: [] }));
    await testConnection(
      {
        apiKey: "key",
        model: "m",
        providerNpm: "@ai-sdk/anthropic",
        providerApi: "https://api.minimax.io/anthropic/v1",
      },
      { fetch },
    );
    expect(calls[0].headers["x-api-key"]).toBe("key");
    expect(calls[0].headers["anthropic-dangerous-direct-browser-access"]).toBeUndefined();
  });

  it("reports an error a gateway sends with HTTP 200, and lists an Anthropic URL without /v1", async () => {
    const fetch = fakeFetch(() => json({ code: 500, msg: "404 NOT_FOUND" }));
    expect(
      await testConnection(
        {
          apiKey: "key",
          model: "glm-5",
          providerNpm: "@ai-sdk/anthropic",
          providerApi: "https://api.z.ai/api/anthropic",
        },
        { fetch },
      ),
    ).toEqual({ ok: false, reason: "http", status: 500, message: "404 NOT_FOUND" });
    expect(calls[0].url).toBe("https://api.z.ai/api/anthropic/v1/models");
  });

  it("classifies a refused key, another status, a blocked request and a missing URL", async () => {
    const settings = { apiKey: "k", model: "m", providerApi: "https://api.openai.com/v1" };
    expect(await testConnection(settings, { fetch: fakeFetch(() => json({}, 401)) })).toEqual({
      ok: false,
      reason: "auth",
      status: 401,
    });
    expect(await testConnection(settings, { fetch: fakeFetch(() => json({}, 403)) })).toMatchObject(
      { reason: "auth" },
    );
    expect(await testConnection(settings, { fetch: fakeFetch(() => json({}, 500)) })).toEqual({
      ok: false,
      reason: "http",
      status: 500,
    });
    const blocked = fakeFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await testConnection(settings, { fetch: blocked })).toEqual({
      ok: false,
      reason: "cors",
      message: "Failed to fetch",
    });
    expect(await testConnection({ apiKey: "k", model: "m" }, { fetch: blocked })).toMatchObject({
      ok: false,
      reason: "config",
    });
  });

  it("reads Gemini's 400 for a bad key as a refused key", async () => {
    // What generativelanguage.googleapis.com answers a key it does not know
    const fetch = fakeFetch(() =>
      json(
        {
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            status: "INVALID_ARGUMENT",
          },
        },
        400,
      ),
    );
    expect(
      await testConnection(
        {
          apiKey: "bad-key",
          model: "gemini-3-flash",
          providerNpm: "@ai-sdk/google",
          providerApi: "https://generativelanguage.googleapis.com/v1beta",
        },
        { fetch },
      ),
    ).toEqual({
      ok: false,
      reason: "auth",
      status: 400,
      message: "API key not valid. Please pass a valid API key.",
    });
  });

  it("keeps another 400 as an http failure, with the provider's message", async () => {
    const fetch = fakeFetch(() => json({ error: { message: "Bad request" } }, 400));
    expect(
      await testConnection(
        { apiKey: "k", model: "m", providerApi: "https://api.openai.com/v1" },
        { fetch },
      ),
    ).toEqual({ ok: false, reason: "http", status: 400, message: "Bad request" });
  });

  it("gives up after the timeout: 5 s for an endpoint, 10 s for a provider by default", async () => {
    expect(
      await testConnection(
        { apiKey: "", model: "", customEndpoint: "http://localhost:11434/v1" },
        { fetch: fakeFetch(hang), timeoutMs: 20 },
      ),
    ).toEqual({ ok: false, reason: "timeout" });

    // The default timeouts, as requested from AbortSignal.timeout
    const requested: number[] = [];
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms: number) => {
      requested.push(ms);
      return timeout.call(AbortSignal, ms);
    };
    try {
      const fetch = fakeFetch(() => json({ data: [] }));
      await testConnection(
        { apiKey: "", model: "", customEndpoint: "http://localhost:11434/v1" },
        { fetch },
      );
      await testConnection(
        { apiKey: "k", model: "m", providerApi: "https://api.openai.com/v1" },
        { fetch },
      );
    } finally {
      AbortSignal.timeout = timeout;
    }
    expect(requested).toEqual([5000, 10000]);
  });

  it("rethrows the caller's own abort", async () => {
    const controller = new AbortController();
    const pending = testConnection(
      { apiKey: "", model: "", customEndpoint: "http://localhost:11434/v1" },
      { fetch: fakeFetch(hang), signal: controller.signal },
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});

describe("anySignal without AbortSignal.any (Chrome < 116, Safari < 17.4)", () => {
  const any = AbortSignal.any;
  beforeEach(() => {
    (AbortSignal as { any?: unknown }).any = undefined;
  });
  afterEach(() => {
    AbortSignal.any = any;
  });

  it("aborts with the first signal's reason", () => {
    const a = new AbortController();
    const b = new AbortController();
    const signal = anySignal([a.signal, b.signal]);
    expect(signal.aborted).toBe(false);
    b.abort(new Error("second"));
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).message).toBe("second");
    expect(anySignal([AbortSignal.abort("done"), a.signal]).reason).toBe("done");
  });

  it("still times out a test the caller can cancel", async () => {
    const controller = new AbortController();
    expect(
      await testConnection(
        { apiKey: "", model: "", customEndpoint: "http://localhost:11434/v1" },
        { fetch: fakeFetch(hang), signal: controller.signal, timeoutMs: 20 },
      ),
    ).toEqual({ ok: false, reason: "timeout" });
  });
});

describe("testConnection, generate mode", () => {
  function registerMockModel(doGenerate: MockLanguageModelV4["doGenerate"]) {
    registerProvider(
      "openai",
      () => new MockLanguageModelV4({ doGenerate }) as unknown as LanguageModel,
    );
  }

  const settings = { apiKey: "k", model: "gpt-5", providerNpm: "@ai-sdk/openai" };

  it("succeeds when the model answers", async () => {
    registerMockModel(async () => ({
      content: [{ type: "text", text: "OK" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }));
    expect(await testConnection(settings, { mode: "generate" })).toEqual({ ok: true });
  });

  it("classifies API errors by status, and network failures as CORS", async () => {
    const { APICallError } = await import("ai");
    const apiError = (statusCode?: number, message = "nope") =>
      new APICallError({
        message,
        url: "https://api.openai.com/v1/responses",
        requestBodyValues: {},
        statusCode,
      });

    registerMockModel(async () => {
      throw apiError(401, "Incorrect API key");
    });
    expect(await testConnection(settings, { mode: "generate" })).toEqual({
      ok: false,
      reason: "auth",
      status: 401,
      message: "Incorrect API key",
    });

    // Gemini answers a bad key with 400 INVALID_ARGUMENT
    registerMockModel(async () => {
      throw apiError(400, "API key not valid. Please pass a valid API key.");
    });
    expect(await testConnection(settings, { mode: "generate" })).toMatchObject({
      ok: false,
      reason: "auth",
      status: 400,
    });

    registerMockModel(async () => {
      throw apiError(429, "Rate limited");
    });
    expect(await testConnection(settings, { mode: "generate" })).toMatchObject({
      reason: "http",
      status: 429,
    });

    registerMockModel(async () => {
      throw apiError(undefined, "Cannot connect to API: Failed to fetch");
    });
    expect(await testConnection(settings, { mode: "generate" })).toMatchObject({ reason: "cors" });

    registerMockModel(async () => {
      throw new Error("Model not found in config");
    });
    expect(await testConnection(settings, { mode: "generate" })).toMatchObject({
      reason: "config",
      message: "Model not found in config",
    });
  });

  it("never shows the key a server echoed back", async () => {
    registerMockModel(async () => {
      throw new Error("Invalid key k-secret-123");
    });
    const result = await testConnection(
      { ...settings, apiKey: "k-secret-123" },
      { mode: "generate" },
    );
    expect(result).toMatchObject({ reason: "config", message: "Invalid key ***" });
  });

  it("sends the generation through the given fetch", async () => {
    let given: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
    registerProvider("openai", (config) => {
      given = config.fetch;
      return new MockLanguageModelV4({
        doGenerate: async () => {
          await config.fetch?.("https://api.openai.com/v1/responses", {
            headers: { "user-agent": "ai-sdk" },
          });
          return {
            content: [{ type: "text", text: "OK" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
            warnings: [],
          };
        },
      }) as unknown as LanguageModel;
    });
    const fetch = fakeFetch(() => json({}));
    expect(await testConnection(settings, { mode: "generate", fetch })).toEqual({ ok: true });
    expect(given).toBeDefined();
    expect(calls).toEqual([
      { url: "https://api.openai.com/v1/responses", headers: {}, signal: undefined },
    ]);
  });

  it("reports a provider that cannot be created", async () => {
    expect(
      await testConnection(
        { apiKey: "k", model: "m", providerNpm: "@ai-sdk/openai-compatible" },
        { mode: "generate" },
      ),
    ).toMatchObject({ ok: false, reason: "config" });
  });
});

describe("testConnection, auto mode", () => {
  let generations = 0;
  beforeEach(() => {
    generations = 0;
    registerProvider(
      "openai",
      () =>
        new MockLanguageModelV4({
          doGenerate: async () => {
            generations++;
            return {
              content: [{ type: "text", text: "OK" }],
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }) as unknown as LanguageModel,
    );
  });

  const settings = {
    apiKey: "k",
    model: "gpt-5",
    providerNpm: "@ai-sdk/openai",
    providerApi: "https://api.openai.com/v1",
  };

  it("never generates by default, even when the server has no model list", async () => {
    const fetch = fakeFetch(() => json({}, 404));
    expect(await testConnection(settings, { fetch })).toEqual({
      ok: false,
      reason: "http",
      status: 404,
    });
    expect(generations).toBe(0);
  });

  it("stops at the model list when the server gives one", async () => {
    const fetch = fakeFetch(() => json({ data: [{ id: "gpt-5" }] }));
    expect(await testConnection(settings, { mode: "auto", fetch })).toEqual({
      ok: true,
      modelCount: 1,
      models: ["gpt-5"],
    });
    expect(generations).toBe(0);
  });

  it("keeps a refused key or a server error as the verdict", async () => {
    expect(
      await testConnection(settings, { mode: "auto", fetch: fakeFetch(() => json({}, 401)) }),
    ).toEqual({ ok: false, reason: "auth", status: 401 });
    expect(
      await testConnection(settings, { mode: "auto", fetch: fakeFetch(() => json({}, 500)) }),
    ).toEqual({ ok: false, reason: "http", status: 500 });
    expect(generations).toBe(0);
  });

  it("generates when the server has no model list to give", async () => {
    for (const status of [404, 405, 501]) {
      expect(
        await testConnection(settings, { mode: "auto", fetch: fakeFetch(() => json({}, status)) }),
      ).toEqual({ ok: true });
    }
    const blocked = fakeFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await testConnection(settings, { mode: "auto", fetch: blocked })).toEqual({ ok: true });
    const { providerApi: _, ...noUrl } = settings;
    expect(await testConnection(noUrl, { mode: "auto", fetch: blocked })).toEqual({ ok: true });
    expect(generations).toBe(5);
    expect(calls).toHaveLength(4);
  });
});

afterEach(() => {
  calls = [];
});

describe("plain http to another machine", () => {
  const remote = "http://models.example.org/v1";

  it("is never sent a key, whichever way the models are listed", async () => {
    const fetch = fakeFetch(() => json({ data: [] }));
    expect(await listEndpointModels(remote, "key", { fetch })).toMatchObject({
      ok: false,
      reason: "insecure",
    });
    for (const mode of ["models", "auto", "generate"] as const)
      for (const providerNpm of ["@ai-sdk/openai-compatible", "@ai-sdk/anthropic"])
        expect(
          await testConnection(
            { apiKey: "key", model: "m", providerNpm, providerApi: remote },
            { fetch, mode },
          ),
        ).toMatchObject({ ok: false, reason: "insecure" });
    expect(calls).toEqual([]);
  });

  it("stays reachable on this machine, and through a relative proxy path", async () => {
    const fetch = fakeFetch(() => json({ data: [] }));
    expect(await listEndpointModels("http://127.0.0.1:8080/v1", "key", { fetch })).toMatchObject({
      ok: true,
    });
    const proxied = { apiKey: "key", model: "m", providerApi: "/api/openai/v1" };
    expect(await testConnection(proxied, { fetch })).toMatchObject({ ok: true });
  });
});

it("reads a refused key in an HTTP 200 body whose data is null", async () => {
  const fetch = fakeFetch(() => json({ success: false, code: 401, msg: "Denied", data: null }));
  expect(
    await testConnection(
      { apiKey: "key", model: "m", providerApi: "https://api.x.org" },
      { fetch },
    ),
  ).toEqual({ ok: false, reason: "auth", status: 401, message: "Denied" });
});
