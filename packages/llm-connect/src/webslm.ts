// webslm, a provider that needs no server and no key: the model is downloaded once from Hugging
// Face and runs in the page (WebGPU or WebAssembly). The `webslm` package (optional peer) is only
// imported on use, through its `webslm/ai-sdk` entry.

import type { SlimModel, SlimProvider } from "llm-models/catalog";
import type { LlmSettings } from "./settings.js";

/** Provider id of webslm in the settings and the store's catalog. */
export const WEBSLM_PROVIDER_ID = "webslm";
/** The package that calls it, stored as `providerNpm`. */
export const WEBSLM_NPM = "webslm";
/** How the provider is named in a picker. */
export const WEBSLM_PROVIDER_NAME = "webslm (in this browser)";

/** Progress of a model download and load (webslm's `LoadProgress`). */
export interface WebslmProgress {
  /**
   * `resolve`: looking up the revision; `download`: fetching files into the browser's cache;
   * `load`: reading the weights into the engine; `ready`: done.
   */
  phase: "resolve" | "download" | "load" | "ready";
  /** File being processed, when there is one. */
  file?: string;
  loadedBytes: number;
  totalBytes: number;
  /** Bytes done across every file of the phase. */
  overallLoadedBytes: number;
  overallTotalBytes: number;
  /** Whether `file` was already in the cache. */
  cached?: boolean;
}

/** What llm-connect reads of the `webslm/ai-sdk` entry. */
export interface WebslmModule {
  /** Checkpoints known to run well, smallest first. */
  CURATED_MODELS: readonly {
    repo: string;
    name: string;
    params: string;
    sizeBytes: number;
    note: string;
    thinking?: boolean;
  }[];
  /** The model webslm loads when none is given. */
  DEFAULT_MODEL?: string;
  /** Hugging Face search, with webslm's verdict on each model. */
  searchModels(
    query: string,
    options?: { limit?: number; maxParams?: number; supportedOnly?: boolean; signal?: AbortSignal },
  ): Promise<
    readonly {
      repo: string;
      supported: boolean;
      gated: false | "auto" | "manual";
      params?: number;
      sizeBytes?: number;
    }[]
  >;
}

export interface WebslmCatalogOptions {
  /** Loads the webslm module; `import("webslm/ai-sdk")` by default. */
  webslm?: () => Promise<WebslmModule>;
}

/** Imports webslm's AI SDK entry (a literal import, so bundlers split it out). */
export function importWebslm(): Promise<WebslmModule> {
  return import("webslm/ai-sdk");
}

/**
 * Whether the settings call webslm in the page: its package as `providerNpm` (or its id), and no
 * custom endpoint (`webslm serve` is called as an OpenAI-compatible endpoint instead).
 */
export function isWebslm(
  settings: Pick<LlmSettings, "providerId" | "providerNpm" | "customEndpoint"> | null | undefined,
): boolean {
  if (!settings || settings.customEndpoint?.trim()) return false;
  return settings.providerNpm === WEBSLM_NPM || settings.providerId === WEBSLM_PROVIDER_ID;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

function formatParams(params: number): string {
  if (params >= 1e9) return `${+(params / 1e9).toFixed(1)}B`;
  return `${Math.round(params / 1e6)}M`;
}

/**
 * The webslm provider as a catalog entry, its models from webslm's curated list (the name says
 * the download size; `reasoning` marks the models that can think before answering).
 */
export async function webslmCatalogProvider(
  options: WebslmCatalogOptions = {},
): Promise<SlimProvider> {
  const module = await (options.webslm ?? importWebslm)();
  const models: Record<string, SlimModel> = {};
  for (const model of module.CURATED_MODELS) {
    models[model.repo] = {
      id: model.repo,
      name: `${model.name} (${formatBytes(model.sizeBytes)})`,
      ...(model.thinking && { reasoning: true }),
    };
  }
  const preferred =
    module.DEFAULT_MODEL && models[module.DEFAULT_MODEL]
      ? module.DEFAULT_MODEL
      : module.CURATED_MODELS[0]?.repo;
  return {
    id: WEBSLM_PROVIDER_ID,
    name: WEBSLM_PROVIDER_NAME,
    npm: WEBSLM_NPM,
    ...(preferred && { defaultModel: preferred }),
    models,
  };
}

export interface SearchWebslmOptions extends WebslmCatalogOptions {
  /** At most this many results (default 20). */
  limit?: number;
  signal?: AbortSignal;
}

/**
 * Hugging Face models webslm can run, matching `query`, most downloaded first: supported
 * architectures with safetensors weights, up to 2B parameters, not gated (a gated model needs a
 * token, which llm-connect does not ask for). Nothing is downloaded but the search itself.
 */
export async function searchWebslmModels(
  query: string,
  options: SearchWebslmOptions = {},
): Promise<SlimModel[]> {
  const module = await (options.webslm ?? importWebslm)();
  const found = await module.searchModels(query, {
    limit: options.limit ?? 20,
    supportedOnly: true,
    ...(options.signal && { signal: options.signal }),
  });
  return found
    .filter((model) => model.supported && model.gated === false)
    .map((model) => ({
      id: model.repo,
      name: model.params ? `${model.repo} (${formatParams(model.params)})` : model.repo,
    }));
}

/** What a webslm language model offers besides the AI SDK interface. */
export interface WebslmLoadable {
  /** Downloads (once) and loads the model, reporting progress. */
  load(options?: {
    onProgress?: (progress: WebslmProgress) => void;
    signal?: AbortSignal;
  }): Promise<unknown>;
}

/** Whether a model is a webslm one, which can be loaded ahead of its first call. */
export function isWebslmModel(model: unknown): model is WebslmLoadable {
  return typeof (model as { load?: unknown } | null)?.load === "function";
}
