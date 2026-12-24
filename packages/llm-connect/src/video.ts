// Render video with any provider llm-models lists (`listVideoModels`), through
// the AI SDK's start/status flow: `startVideo` answers at once with a job a
// server can store, `checkVideo` asks where it stands, from any process, as
// often as the app likes. Entry `llm-connect/video`.

import type { JSONValue, Experimental_VideoModelV4 as VideoModelV4 } from "@ai-sdk/provider";
import { VIDEO_PROVIDERS, type VideoProviderId, videoSize } from "llm-models/video";
import { scrubSecret } from "./errors.js";
import type { FetchLike } from "./fetch.js";
import {
  fetchOf,
  type MediaOptions,
  type MediaProviderInfo,
  mediaFailure,
  missingPackage,
  providerInfoOf,
  warningText,
} from "./media.js";
import { type MediaKeyReport, testMediaKey } from "./media-keys.js";
import { createOpenRouterVideoModel, OPENROUTER_API } from "./video-openrouter.js";

export type { VideoProviderId } from "llm-models/video";
export { VIDEO_PROVIDERS } from "llm-models/video";

/** Where a provider's key comes from, and what calls it. */
export type VideoProviderInfo = MediaProviderInfo;

export const VIDEO_PROVIDER_INFO: Readonly<Record<VideoProviderId, VideoProviderInfo>> =
  providerInfoOf(VIDEO_PROVIDERS);

/** Which provider, which key, which model (the id `listVideoModels` gives). */
export interface VideoSettings {
  provider: VideoProviderId;
  apiKey: string;
  model: string;
  /** Another base URL for the provider's API (a proxy). */
  baseUrl?: string;
}

export type VideoOptions = MediaOptions;

/** One render, in the words llm-models lists a model's settings with. */
export interface VideoRequest {
  prompt: string;
  /** `W:H`, one of the model's `aspectRatios`. */
  aspectRatio?: string;
  /** One of the model's `resolutions` ("720p", "1080p", "4k"). */
  resolution?: string;
  /** Seconds, one of the model's `durations`. */
  durationS?: number;
  /** Render sound, for a model that offers the choice. */
  audio?: boolean;
  seed?: number;
  /** The first frame, for image-to-video. */
  image?: { url: string } | { data: Uint8Array; mediaType: string };
  /** Body fields for one provider, by provider id: `{ fal: { negative_prompt: "…" } }`. */
  providerOptions?: Record<string, Record<string, JSONValue>>;
}

/** A started render: store it (it is plain JSON) and pass it to `checkVideo`. */
export interface VideoJob {
  provider: VideoProviderId;
  model: string;
  /** The provider's own reference to the job, opaque. */
  operation: JSONValue;
  /** What the provider will not do as asked (a setting it ignored). */
  warnings: string[];
}

/** A finished video: a URL to download (with `headers` when it needs the key), or the bytes. */
export type VideoOutput =
  | { url: string; mediaType: string; headers?: Record<string, string> }
  | { data: Uint8Array; mediaType: string };

export type VideoStatus =
  | { status: "pending" }
  | { status: "completed"; videos: VideoOutput[]; costUsd?: number }
  | { status: "error"; message: string };

type VideoProvider = { video(modelId: string): VideoModelV4 };

/** The provider's AI SDK video model, its package imported on demand. */
export async function loadVideoModel(
  settings: VideoSettings,
  options: VideoOptions = {},
): Promise<VideoModelV4> {
  const { apiKey, model, baseUrl } = settings;
  const common = {
    ...(baseUrl ? { baseURL: baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch as typeof fetch } : {}),
  };
  const missing = (pkg: string) => missingPackage("Rendering", settings.provider, pkg);
  switch (settings.provider) {
    case "openrouter":
      return createOpenRouterVideoModel({ apiKey, modelId: model, baseUrl, fetch: options.fetch });
    case "gateway": {
      const { createGateway } = await import("@ai-sdk/gateway").catch(missing("@ai-sdk/gateway"));
      return (createGateway({ apiKey, ...common }) as unknown as VideoProvider).video(model);
    }
    case "fal": {
      const { createFal } = await import("@ai-sdk/fal").catch(missing("@ai-sdk/fal"));
      const fetch = falFetch(model, fetchOf(options)) as typeof globalThis.fetch;
      return (createFal({ apiKey, ...common, fetch }) as unknown as VideoProvider).video(model);
    }
    case "google": {
      const { createGoogle } = await import("@ai-sdk/google").catch(missing("@ai-sdk/google"));
      return (createGoogle({ apiKey, ...common }) as unknown as VideoProvider).video(model);
    }
    case "xai": {
      const { createXai } = await import("@ai-sdk/xai").catch(missing("@ai-sdk/xai"));
      return (createXai({ apiKey, ...common }) as unknown as VideoProvider).video(model);
    }
    case "replicate": {
      const { createReplicate } = await import("@ai-sdk/replicate").catch(
        missing("@ai-sdk/replicate"),
      );
      return (createReplicate({ apiToken: apiKey, ...common }) as unknown as VideoProvider).video(
        model,
      );
    }
    default:
      throw new Error(`Unknown video provider "${String(settings.provider)}".`);
  }
}

const FAL_QUEUE = "https://queue.fal.run";

/**
 * The fetch for fal's queue. The SDK puts `fal-ai/` before every id, but the ids `listVideoModels`
 * gives are whole paths, and the models of other owners (`kling/…`, `bytedance/…`) have none.
 */
function falFetch(model: string, fetch: FetchLike): FetchLike {
  if (!model.includes("/") || /^fal(-ai)?\//.test(model)) return fetch;
  return (input, init) =>
    fetch(
      String(input).startsWith(`${FAL_QUEUE}/fal-ai/${model}`)
        ? String(input).replace(`${FAL_QUEUE}/fal-ai/`, `${FAL_QUEUE}/`)
        : input,
      init,
    );
}

/**
 * The field that takes the first frame, for models that ignore the one the SDK writes and would
 * bill a video that has nothing to do with the image.
 */
const FIRST_FRAME_FIELD: Readonly<Record<string, string>> = {
  "fal kling/v4.5-preview/image-to-video": "start_image_url",
  "replicate kwaivgi/kling-v4.5-preview": "start_image",
};

function imageUrl(image: NonNullable<VideoRequest["image"]>): string {
  if ("url" in image) return image.url;
  let binary = "";
  for (const byte of image.data) binary += String.fromCharCode(byte);
  return `data:${image.mediaType};base64,${btoa(binary)}`;
}

type Size = `${number}x${number}`;

/**
 * The AI SDK's call options for a request. Each provider takes the resolution
 * its own way: as a `WxH` size (the Gateway), by its name (Google, OpenRouter),
 * or by its name in the provider's options (fal, xAI, Replicate). With `model`, the first frame
 * goes in the field that model reads.
 */
export function videoCallOptions(provider: VideoProviderId, request: VideoRequest, model?: string) {
  const providerOptions: Record<string, Record<string, JSONValue>> = {
    ...(request.providerOptions ?? {}),
  };
  let resolution: Size | undefined;
  if (request.resolution) {
    const size = request.aspectRatio ? videoSize(request.resolution, request.aspectRatio) : null;
    if (provider === "gateway") resolution = size ?? undefined;
    else if (provider === "google" || provider === "openrouter")
      resolution = request.resolution as Size;
    else
      providerOptions[provider] = {
        resolution: request.resolution,
        ...(providerOptions[provider] ?? {}),
      };
  }
  const frameField = FIRST_FRAME_FIELD[`${provider} ${model}`];
  if (frameField && request.image)
    providerOptions[provider] = {
      [frameField]: imageUrl(request.image),
      // The SDK writes fal's length as "5s"; this model takes a whole number
      ...(provider === "fal" && request.durationS !== undefined
        ? { duration: request.durationS }
        : {}),
      ...(providerOptions[provider] ?? {}),
    };
  return {
    prompt: request.prompt,
    n: 1,
    aspectRatio: request.aspectRatio as `${number}:${number}` | undefined,
    resolution,
    duration: request.durationS,
    fps: undefined,
    seed: request.seed,
    image:
      request.image && !frameField
        ? "url" in request.image
          ? { type: "url" as const, url: request.image.url }
          : { type: "file" as const, data: request.image.data, mediaType: request.image.mediaType }
        : undefined,
    frameImages: undefined,
    inputReferences: undefined,
    generateAudio: request.audio,
    providerOptions,
  };
}

/** Start a render. Answers as soon as the provider has the job; nothing waits for the video. */
export async function startVideo(
  settings: VideoSettings,
  request: VideoRequest,
  options: VideoOptions = {},
): Promise<VideoJob> {
  const model = await loadVideoModel(settings, options);
  if (!model.doStart)
    throw new Error(`${settings.provider} cannot start "${settings.model}" as a job.`);
  try {
    const started = await model.doStart({
      ...videoCallOptions(settings.provider, request, settings.model),
      abortSignal: options.abortSignal,
    } as Parameters<NonNullable<VideoModelV4["doStart"]>>[0]);
    return {
      provider: settings.provider,
      model: settings.model,
      operation: started.operation,
      warnings: started.warnings.map(warningText),
    };
  } catch (error) {
    throw mediaFailure(error, settings.apiKey);
  }
}

/** Where a render stands: one request to the provider, no waiting. */
export async function checkVideo(
  settings: VideoSettings,
  job: Pick<VideoJob, "operation">,
  options: VideoOptions = {},
): Promise<VideoStatus> {
  const model = await loadVideoModel(settings, options);
  if (!model.doStatus)
    throw new Error(`${settings.provider} cannot check a job of "${settings.model}".`);
  let result: Awaited<ReturnType<NonNullable<VideoModelV4["doStatus"]>>>;
  try {
    result = await model.doStatus({ operation: job.operation, abortSignal: options.abortSignal });
  } catch (error) {
    throw mediaFailure(error, settings.apiKey);
  }
  if (result.status === "pending") return { status: "pending" };
  if (result.status === "error")
    return { status: "error", message: scrubSecret(result.error, settings.apiKey) };
  const cost = (result.providerMetadata?.[settings.provider] as { cost?: unknown } | undefined)
    ?.cost;
  // An "uploaded" video went to caller-managed storage: it carries neither a
  // URL nor bytes to hand back, so it is skipped (as the AI SDK does).
  const videos: VideoOutput[] = result.videos.flatMap((v): VideoOutput[] => {
    if (v.type === "uploaded") return [];
    if (v.type === "url") return [keyedUrl(settings, v.url, v.mediaType)];
    const data =
      v.type === "base64" ? Uint8Array.from(atob(v.data), (c) => c.charCodeAt(0)) : v.data;
    return [{ data, mediaType: v.mediaType }];
  });
  return { status: "completed", videos, ...(typeof cost === "number" ? { costUsd: cost } : {}) };
}

/**
 * A video URL that never carries the key: Google's SDK appends `?key=` to its
 * download URL, which would end up wherever the app stores or logs it; it goes
 * in a header instead. OpenRouter's content endpoint needs the key too; a
 * signed URL needs none.
 */
function keyedUrl(settings: VideoSettings, raw: string, mediaType: string): VideoOutput {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { url: raw, mediaType };
  }
  if (settings.provider === "google" && url.searchParams.has("key")) {
    url.searchParams.delete("key");
    return { url: url.toString(), mediaType, headers: { "x-goog-api-key": settings.apiKey } };
  }
  const base = (settings.baseUrl ?? OPENROUTER_API).replace(/\/+$/, "");
  if (settings.provider === "openrouter" && raw.startsWith(base))
    return { url: raw, mediaType, headers: { authorization: `Bearer ${settings.apiKey}` } };
  return { url: raw, mediaType };
}

export type VideoKeyReport = MediaKeyReport;

/** Whether the provider takes the key, without rendering (and so without cost). */
export function testVideoKey(
  settings: Pick<VideoSettings, "provider" | "apiKey">,
  options: VideoOptions = {},
): Promise<VideoKeyReport> {
  return testMediaKey(settings, options);
}

/** The bytes of a finished video, fetched when it is a URL. */
export async function downloadVideo(
  output: VideoOutput,
  options: VideoOptions = {},
): Promise<{ data: Uint8Array; mediaType: string }> {
  if ("data" in output) return output;
  const res = await fetchOf(options)(output.url, {
    headers: output.headers ?? {},
    signal: options.abortSignal,
  });
  if (!res.ok) throw new Error(`The video could not be downloaded (HTTP ${res.status}).`);
  return {
    data: new Uint8Array(await res.arrayBuffer()),
    mediaType: res.headers.get("content-type") ?? output.mediaType,
  };
}
