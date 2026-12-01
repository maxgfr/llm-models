import { beforeEach, describe, expect, it } from "bun:test";
import { generateText, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { SlimCatalog } from "llm-models/catalog";
import { resolveCapabilities } from "../capabilities.js";
import { clearCatalogCache } from "../catalog-client.js";
import { testConnection } from "../connection.js";
import { createModel, loadModel, providerNameOf } from "../model.js";
import { providerKindOf } from "../provider-kind.js";
import { clearProviders, registerProvider, requireProvider } from "../registry.js";
import {
  canSave,
  canTest,
  ENDPOINT_PRESETS,
  isConfigured,
  type LlmDraft,
  type LlmSettings,
} from "../settings.js";
import type { SettingsStorage, StoredSettings } from "../storage.js";
import { createLlmSettingsStore } from "../store.js";
import {
  isWebslm,
  searchWebslmModels,
  WEBSLM_NPM,
  WEBSLM_PROVIDER_ID,
  type WebslmModule,
  type WebslmProgress,
  webslmCatalogProvider,
} from "../webslm.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const settings: LlmSettings = {
  apiKey: "",
  model: "HuggingFaceTB/SmolLM2-360M-Instruct",
  providerId: WEBSLM_PROVIDER_ID,
  providerName: "webslm (in this browser)",
  providerNpm: WEBSLM_NPM,
  providerApi: "",
};

/** A stand-in for `webslm/ai-sdk`: two curated models and a scripted Hub search. */
function fakeWebslm(): WebslmModule & { searches: unknown[] } {
  const searches: unknown[] = [];
  return {
    searches,
    DEFAULT_MODEL: "HuggingFaceTB/SmolLM2-360M-Instruct",
    CURATED_MODELS: [
      {
        repo: "HuggingFaceTB/SmolLM2-135M-Instruct",
        name: "SmolLM2 135M",
        params: "135M",
        sizeBytes: 269_060_552,
        note: "Fastest.",
      },
      {
        repo: "HuggingFaceTB/SmolLM2-360M-Instruct",
        name: "SmolLM2 360M",
        params: "360M",
        sizeBytes: 723_674_912,
        note: "Better.",
      },
      {
        repo: "Qwen/Qwen3-0.6B",
        name: "Qwen3 0.6B",
        params: "0.6B",
        sizeBytes: 1_503_300_328,
        note: "Thinks.",
        thinking: true,
      },
    ],
    searchModels: async (query, options) => {
      searches.push({ query, ...options });
      return [
        { repo: "org/small", supported: true, gated: false, params: 494_000_000 },
        { repo: "org/gated", supported: true, gated: "manual", params: 1e9 },
        { repo: "org/vision", supported: false, gated: false },
      ];
    },
  };
}

/** A webslm-like model: the AI SDK interface plus `load`, which reports progress. */
function fakeModel(options: { fail?: unknown; text?: string } = {}) {
  const loads: { signal?: AbortSignal }[] = [];
  const model = Object.assign(
    new MockLanguageModelV4({
      provider: "webslm",
      modelId: settings.model,
      doGenerate: async () => ({
        content: [{ type: "text", text: options.text ?? "OK" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: undefined },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      }),
    }),
    {
      async load(
        loadOptions: { onProgress?: (progress: WebslmProgress) => void; signal?: AbortSignal } = {},
      ) {
        loads.push({ ...(loadOptions.signal && { signal: loadOptions.signal }) });
        for (const phase of ["download", "load", "ready"] as const)
          loadOptions.onProgress?.({
            phase,
            loadedBytes: 10,
            totalBytes: 10,
            overallLoadedBytes: 10,
            overallTotalBytes: 10,
          });
        if (options.fail) throw options.fail;
        if (loadOptions.signal?.aborted) throw loadOptions.signal.reason;
        return { modelType: "llama" };
      },
    },
  );
  return { model, loads };
}

function registerFake(model: unknown) {
  const created: string[] = [];
  registerProvider("webslm", (config) => {
    created.push(config.model);
    return model as LanguageModel;
  });
  return created;
}

function webslmError(code: string, message: string) {
  return Object.assign(new Error(message), { name: "WebslmError", code });
}

beforeEach(() => {
  clearProviders();
  clearCatalogCache();
});

describe("isWebslm", () => {
  it("recognizes webslm by its package or id, never with a custom endpoint", () => {
    expect(isWebslm(settings)).toBe(true);
    expect(isWebslm({ providerNpm: "webslm" })).toBe(true);
    expect(isWebslm({ providerId: "webslm" })).toBe(true);
    expect(isWebslm({ ...settings, customEndpoint: "http://localhost:8080/v1" })).toBe(false);
    expect(isWebslm({ providerNpm: "@ai-sdk/openai" })).toBe(false);
    expect(isWebslm(null)).toBe(false);
  });
});

describe("settings", () => {
  const draft: LlmDraft = {
    custom: false,
    providerId: WEBSLM_PROVIDER_ID,
    model: "HuggingFaceTB/SmolLM2-360M-Instruct",
    apiKey: "",
    customApiKey: "",
    customEndpoint: "",
    customModel: "",
    rememberKey: false,
    language: "en",
  };

  it("needs a model but no key", () => {
    expect(isConfigured(settings)).toBe(true);
    expect(isConfigured({ ...settings, model: " " })).toBe(false);
    expect(canSave(draft)).toBe(true);
    expect(canTest(draft)).toBe(true);
    expect(canSave({ ...draft, model: "" })).toBe(false);
    // The custom endpoint wins over the provider
    expect(canSave({ ...draft, custom: true })).toBe(false);
  });

  it("presets webslm serve as a local OpenAI-compatible endpoint", () => {
    expect(ENDPOINT_PRESETS.webslm).toEqual({
      id: "webslm",
      name: "webslm serve",
      endpoint: "http://127.0.0.1:8080/v1",
      model: "HuggingFaceTB/SmolLM2-360M-Instruct",
    });
  });

  it("calls webslm as its own kind, with the sampling it takes", () => {
    expect(providerKindOf(settings)).toBe("webslm");
    const capabilities = resolveCapabilities({
      kind: "webslm",
      modelId: "Qwen/Qwen3-0.6B",
      catalog: { reasoning: true },
    });
    expect(capabilities.sampling).toEqual(["temperature", "topP", "topK", "seed"]);
    expect(capabilities.tools).toBe(false);
    expect(capabilities.reasoning).toBe(true);
    expect(capabilities.thinkingDisplay).toBe("raw");
  });
});

describe("catalog", () => {
  it("lists webslm's curated models, the default one recommended", async () => {
    const provider = await webslmCatalogProvider({ webslm: async () => fakeWebslm() });
    expect(provider).toMatchObject({
      id: "webslm",
      name: "webslm (in this browser)",
      npm: "webslm",
      defaultModel: "HuggingFaceTB/SmolLM2-360M-Instruct",
    });
    expect(Object.values(provider.models)).toEqual([
      { id: "HuggingFaceTB/SmolLM2-135M-Instruct", name: "SmolLM2 135M (269 MB)" },
      { id: "HuggingFaceTB/SmolLM2-360M-Instruct", name: "SmolLM2 360M (724 MB)" },
      { id: "Qwen/Qwen3-0.6B", name: "Qwen3 0.6B (1.5 GB)", reasoning: true },
    ]);
  });

  it("searches the Hub for supported, ungated models", async () => {
    const module = fakeWebslm();
    const found = await searchWebslmModels("qwen", { webslm: async () => module, limit: 5 });
    expect(found).toEqual([{ id: "org/small", name: "org/small (494M)" }]);
    expect(module.searches).toEqual([{ query: "qwen", limit: 5, supportedOnly: true }]);
  });
});

describe("loadModel", () => {
  it("creates the registered webslm model for the settings' repository", async () => {
    const { model } = fakeModel();
    const created = registerFake(model);
    expect(providerNameOf(settings)).toBe("webslm");
    expect(await loadModel(settings)).toBe(model as unknown as LanguageModel);
    expect(createModel(settings)).toBe(model as unknown as LanguageModel);
    expect(created).toEqual([settings.model, settings.model]);
    const { text } = await generateText({ model: await loadModel(settings), prompt: "Hi" });
    expect(text).toBe("OK");
  });

  it("calls webslm for settings that name it by its provider id only", async () => {
    // isWebslm (and so isConfigured and testConnection) takes these as webslm settings
    const byId: LlmSettings = { apiKey: "", model: settings.model, providerId: WEBSLM_PROVIDER_ID };
    const { model } = fakeModel();
    registerFake(model);
    expect(providerNameOf(byId)).toBe("webslm");
    expect(providerKindOf(byId)).toBe("webslm");
    expect(await loadModel(byId)).toBe(model as unknown as LanguageModel);
    expect(await testConnection(byId)).toEqual({ ok: true, modelCount: 1, models: [byId.model] });
  });

  it("says how to register webslm when it is not", () => {
    expect(() => requireProvider("webslm")).toThrow(/llm-connect\/providers\/webslm/);
  });
});

describe("testConnection", () => {
  it("downloads and loads the model, reporting progress", async () => {
    const { model, loads } = fakeModel();
    registerFake(model);
    const progress: string[] = [];
    const result = await testConnection(settings, { onProgress: (p) => progress.push(p.phase) });
    expect(result).toEqual({ ok: true, modelCount: 1, models: [settings.model] });
    expect(progress).toEqual(["download", "load", "ready"]);
    expect(loads).toHaveLength(1);
  });

  it("runs a generation too in generate mode", async () => {
    const { model } = fakeModel();
    registerFake(model);
    expect(await testConnection(settings, { mode: "generate" })).toEqual({ ok: true });
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("turns webslm's errors into connection verdicts", async () => {
    const cases: [unknown, object][] = [
      [webslmError("UNAUTHORIZED", "gated"), { ok: false, reason: "auth", status: 401 }],
      [webslmError("NOT_FOUND", "no such repo"), { ok: false, reason: "http", status: 404 }],
      [webslmError("NETWORK", "offline"), { ok: false, reason: "cors" }],
      [webslmError("UNSUPPORTED_MODEL", "gpt2 is not supported"), { ok: false, reason: "config" }],
      [new DOMException("timed out", "TimeoutError"), { ok: false, reason: "timeout" }],
    ];
    for (const [error, expected] of cases) {
      clearProviders();
      registerFake(fakeModel({ fail: error }).model);
      expect(await testConnection(settings)).toMatchObject(expected);
    }
  });

  it("needs a model", async () => {
    expect(await testConnection({ ...settings, model: "" })).toMatchObject({
      ok: false,
      reason: "config",
    });
  });

  it("throws when the caller aborts", async () => {
    registerFake(fakeModel().model);
    const controller = new AbortController();
    controller.abort();
    await expect(testConnection(settings, { signal: controller.signal })).rejects.toThrow();
  });

  it("refuses a model that cannot be loaded ahead", async () => {
    registerFake(new MockLanguageModelV4());
    expect(await testConnection(settings)).toMatchObject({ ok: false, reason: "config" });
  });
});

describe("store", () => {
  const catalog: SlimCatalog = {
    openai: {
      id: "openai",
      name: "OpenAI",
      npm: "@ai-sdk/openai",
      api: "https://api.openai.com/v1",
      defaultModel: "gpt-5-mini",
      models: { "gpt-5-mini": { id: "gpt-5-mini", name: "GPT-5 mini" } },
    },
  };

  function makeStore(webslm: () => Promise<WebslmModule> = async () => fakeWebslm()) {
    const saves: unknown[] = [];
    const storage: SettingsStorage = {
      load: async () => null,
      save: async (saved: StoredSettings) => {
        saves.push(saved);
      },
      clear: async () => {},
    };
    const store = createLlmSettingsStore({
      catalog: async () => catalog,
      storage,
      recommended: ["openai"],
      webslm: { webslm },
    });
    return { store, saves };
  }

  async function opened(store: ReturnType<typeof makeStore>["store"]) {
    store.open();
    await new Promise<void>((resolve) => {
      const stop = store.subscribe((state) => {
        if (state.catalogStatus !== "loading") {
          queueMicrotask(() => stop());
          resolve();
        }
      });
    });
  }

  it("adds webslm to the catalog, after the recommended providers", async () => {
    const { store } = makeStore();
    await opened(store);
    const state = store.getState();
    expect(state.catalogStatus).toBe("ready");
    expect(state.providers.recommended.map((p) => p.id)).toEqual(["openai", "webslm"]);
    store.selectProvider("webslm");
    expect(store.getState().draft.model).toBe("HuggingFaceTB/SmolLM2-360M-Instruct");
    expect(store.getState().models.map((m) => m.id)).toHaveLength(3);
  });

  it("keeps the catalog when webslm is not installed", async () => {
    const { store } = makeStore(async () => {
      throw new Error("Cannot find package 'webslm'");
    });
    await opened(store);
    expect(store.getState().catalogStatus).toBe("ready");
    expect(Object.keys(store.getState().catalog ?? {})).toEqual(["openai"]);
  });

  it("saves webslm without a key, even one typed for another provider", async () => {
    const { store, saves } = makeStore();
    await opened(store);
    store.setApiKey("sk-openai");
    store.selectProvider("webslm");
    expect(store.getState().canSave).toBe(true);
    const result = await store.save();
    expect(result.ok).toBe(true);
    expect(saves[0]).toMatchObject({
      apiKey: "",
      providerId: "webslm",
      providerNpm: "webslm",
      model: "HuggingFaceTB/SmolLM2-360M-Instruct",
    });
  });

  it("shows the download progress while testing", async () => {
    const { model } = fakeModel();
    registerFake(model);
    const { store } = makeStore();
    await opened(store);
    store.selectProvider("webslm");
    const phases: string[] = [];
    const stop = store.subscribe((state) => {
      if (state.loadProgress) phases.push(state.loadProgress.phase);
    });
    const result = await store.test();
    stop();
    expect(result.ok).toBe(true);
    expect(phases).toEqual(["download", "load", "ready"]);
    expect(store.getState().loadProgress).toBeNull();
    expect(store.getState().testResult).toEqual(result);
  });

  it("adds Hub search results to webslm's models", async () => {
    const { store } = makeStore();
    await opened(store);
    store.selectProvider("webslm");
    const found = await store.searchWebslm("small");
    expect(found.map((m) => m.id)).toEqual(["org/small"]);
    expect(store.getState().searchingWebslm).toBe(false);
    store.setSearch("org/");
    expect(store.getState().models.map((m) => m.id)).toEqual(["org/small"]);
  });

  it("stays searching until the latest of overlapping Hub searches ends", async () => {
    const answers: (() => void)[] = [];
    const module = fakeWebslm();
    const search = module.searchModels;
    module.searchModels = (query, options) =>
      new Promise((resolve) => answers.push(() => resolve(search(query, options))));
    const { store } = makeStore(async () => module);
    await opened(store);
    store.selectProvider("webslm");
    // A search per keystroke
    const first = store.searchWebslm("sm");
    const second = store.searchWebslm("small");
    await new Promise((resolve) => setTimeout(resolve, 0));
    answers[0]();
    await first;
    expect(store.getState().searchingWebslm).toBe(true);
    answers[1]();
    await second;
    expect(store.getState().searchingWebslm).toBe(false);
    expect(store.getState().catalog?.webslm.models["org/small"]).toBeDefined();

    // Answers out of order
    const third = store.searchWebslm("qw");
    const fourth = store.searchWebslm("qwen");
    await new Promise((resolve) => setTimeout(resolve, 0));
    answers[3]();
    await fourth;
    expect(store.getState().searchingWebslm).toBe(true);
    answers[2]();
    await third;
    expect(store.getState().searchingWebslm).toBe(false);
  });

  it("refuses a Hub search when webslm is off", async () => {
    const store = createLlmSettingsStore({
      catalog: async () => catalog,
      storage: { load: async () => null, save: async () => {}, clear: async () => {} },
    });
    await expect(store.searchWebslm("x")).rejects.toThrow(/webslm/);
  });
});
