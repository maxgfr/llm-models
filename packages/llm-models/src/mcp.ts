import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { compareModels } from "./functions/compare.js";
import { cheapestModels, estimateCost } from "./functions/cost.js";
import { listImageModels } from "./functions/image.js";
import { latestModels } from "./functions/latest.js";
import { fetchUnifiedModels } from "./functions/normalize.js";
import { getProvider, listProviders } from "./functions/provider.js";
import { listUseCases, recommendModels } from "./functions/recommend.js";
import { findModel, resolveModel } from "./functions/resolve.js";
import { findModels, type PlanOptions } from "./functions/search.js";
import { listSpeechModels } from "./functions/speech.js";
import { getStats } from "./functions/stats.js";
import { listVideoModels } from "./functions/video.js";
import { filterImageModels, IMAGE_OPERATIONS, IMAGE_PROVIDERS } from "./image.js";
import { CapabilityEnum, ModelFilterSchema, ModelSortFieldSchema } from "./schemas/functions.js";
import { filterSpeechModels, SPEECH_PROVIDERS } from "./speech.js";
import { filterVideoModels, VIDEO_OPERATIONS, VIDEO_PROVIDERS } from "./video.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function json(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** A media list, saying which services it lacks; a failure when they leave it empty. */
function mediaList(all: unknown[], shown: unknown[], missing: string[]): ToolResult {
  if (missing.length === 0) return json(shown);
  const note = `Unavailable: ${missing.join(", ")}`;
  if (all.length === 0) return failure(note);
  const result = json(shown);
  return {
    content: [...result.content, { type: "text", text: `${note}. The list is incomplete.` }],
  };
}

/** The result of `load` as JSON, followed by a line when it left plan catalogues out. */
async function withoutPlans(
  includePlans: boolean | undefined,
  load: (plans: PlanOptions) => Promise<unknown>,
): Promise<ToolResult> {
  let leftOut = 0;
  const result = json(
    await load({
      includePlans,
      onPlansLeftOut: (count) => {
        leftOut = count;
      },
    }),
  );
  if (leftOut === 0) return result;
  const note = `${leftOut} subscription-plan model${leftOut === 1 ? "" : "s"} left out. Set include_plans to list them.`;
  return { content: [...result.content, { type: "text", text: note }] };
}

function failure(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

const USE_CASES = Object.keys(listUseCases()) as [string, ...string[]];

const capability = CapabilityEnum.optional().describe("Required capability");
const limit = z.number().int().min(0).optional().describe("Max results (0 = all)");
const minContext = z.number().int().min(0).optional().describe("Minimum context window, tokens");
const includePlans = z
  .boolean()
  .optional()
  .describe(
    "Keep subscription-plan catalogues (zai-coding-plan…), mostly listed at $0; left out by default",
  );
const endpoint = z
  .string()
  .optional()
  .describe("Base URL being called, e.g. https://api.z.ai/api/anthropic");
const provider = z.string().optional().describe("Provider id, e.g. openai, anthropic");

/** An MCP server exposing the library's functions as tools (not yet connected). */
export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "llm-models", version: pkg.version });

  server.registerTool(
    "find_models",
    {
      description:
        "Discover LLM models across OpenRouter and models.dev with filters and sorting. Defaults to 20 results. A sort by cost leaves subscription-plan catalogues out, unless provider or include_plans asks for them.",
      inputSchema: {
        provider,
        capability,
        modality: z.string().optional().describe("Input modality: text, image, audio, video, pdf"),
        max_cost_input: z.number().optional().describe("Max input cost, $/million tokens"),
        max_cost_output: z.number().optional().describe("Max output cost, $/million tokens"),
        min_context: minContext,
        search: z.string().optional().describe("Substring of the model id or name"),
        status: ModelFilterSchema.shape.status.describe("Lifecycle status"),
        family: z.string().optional().describe("Model family, e.g. gpt, claude, gemini"),
        sort: ModelSortFieldSchema.optional().describe("Sort field"),
        descending: z.boolean().optional(),
        include_plans: includePlans,
        limit,
      },
    },
    async (params) =>
      withoutPlans(params.include_plans, (plans) =>
        findModels({
          ...plans,
          filter: {
            provider: params.provider,
            capability: params.capability,
            modality: params.modality,
            maxCostInput: params.max_cost_input,
            maxCostOutput: params.max_cost_output,
            minContext: params.min_context,
            search: params.search,
            status: params.status,
            family: params.family,
          },
          sort: params.sort,
          descending: params.descending,
          limit: params.limit ?? 20,
        }),
      ),
  );

  server.registerTool(
    "get_model",
    {
      description:
        "Get one model's full details. Accepts an exact id (openai/gpt-4o), a bare id (gpt-4o), OpenRouter's spelling, or a unique substring.",
      inputSchema: { model_id: z.string().min(1) },
    },
    async ({ model_id }) => json(findModel(await fetchUnifiedModels(), model_id)),
  );

  server.registerTool(
    "resolve_model",
    {
      description:
        "Resolve a model id against the endpoint (or provider) that actually serves it, so limits come from that provider rather than a reseller.",
      inputSchema: { model_id: z.string().min(1), endpoint, provider },
    },
    async ({ model_id, endpoint, provider }) => {
      const result = await resolveModel(model_id, { endpoint, provider });
      if (!result) return failure(`Model "${model_id}" not found`);
      return json({
        model: result.model,
        matched_by: result.matchedBy,
        endpoint_providers: result.endpointProviders,
      });
    },
  );

  server.registerTool(
    "latest_models",
    {
      description:
        "Pick the newest flagship (opus tier) and fast model (sonnet/haiku tiers) served by an endpoint or provider. Give endpoint or provider.",
      inputSchema: {
        endpoint,
        provider,
        filter: z
          .string()
          .optional()
          .describe("Only ids containing this token, or families starting with it"),
      },
    },
    async ({ endpoint, provider, filter }) => {
      if (!endpoint && !provider) return failure("One of endpoint or provider is required");
      const result = await latestModels({ endpoint, provider, filter });
      if (!result) return failure(`No eligible model for ${endpoint ?? provider}`);
      return json({
        provider: result.provider,
        endpoint_providers: result.endpointProviders,
        picks: result.picks,
      });
    },
  );

  server.registerTool(
    "compare_models",
    {
      description: "Compare LLM models side by side on cost, context, capabilities",
      inputSchema: { model_ids: z.array(z.string()).min(2) },
    },
    async ({ model_ids }) => json(await compareModels(model_ids)),
  );

  server.registerTool(
    "estimate_cost",
    {
      description: "Estimate token costs for LLM models",
      inputSchema: {
        model_ids: z.array(z.string()).min(1),
        input_tokens: z.number().int().min(0),
        output_tokens: z.number().int().min(0),
      },
    },
    async ({ model_ids, input_tokens, output_tokens }) =>
      json(
        await estimateCost({
          modelIds: model_ids,
          inputTokens: input_tokens,
          outputTokens: output_tokens,
        }),
      ),
  );

  server.registerTool(
    "cheapest_models",
    {
      description: "Find the cheapest non-deprecated LLM models matching criteria",
      inputSchema: { capability, min_context: minContext, include_plans: includePlans, limit },
    },
    async (params) =>
      withoutPlans(params.include_plans, (plans) =>
        cheapestModels({
          ...plans,
          capability: params.capability,
          minContext: params.min_context,
          limit: params.limit,
        }),
      ),
  );

  server.registerTool(
    "get_provider",
    {
      description: "Get details about an LLM provider including SDK, env vars, and models",
      inputSchema: { provider_id: z.string().min(1) },
    },
    async ({ provider_id }) => json(await getProvider(provider_id)),
  );

  server.registerTool(
    "list_providers",
    {
      description:
        "List all LLM providers with model counts, docs, env vars and SDK package (use get_provider for a provider's models)",
    },
    // Every provider's full model list would run to megabytes; counts suffice here.
    async () => json((await listProviders()).map(({ models: _models, ...info }) => info)),
  );

  server.registerTool(
    "get_stats",
    { description: "Get aggregate statistics about the LLM model landscape" },
    async () => json(await getStats()),
  );

  server.registerTool(
    "recommend_models",
    {
      description: "Get non-deprecated model recommendations for a use case",
      inputSchema: {
        use_case: z.enum(USE_CASES),
        max_cost: z.number().optional().describe("Max input cost, $/million tokens"),
        min_context: minContext,
        include_plans: includePlans,
        limit,
      },
    },
    async ({ use_case, max_cost, min_context, include_plans, limit }) =>
      withoutPlans(include_plans, (plans) =>
        recommendModels(use_case, {
          ...plans,
          maxCost: max_cost,
          minContext: min_context,
          limit,
        }),
      ),
  );

  server.registerTool(
    "list_video_models",
    {
      description:
        "List video generation models (OpenRouter, AI Gateway, fal.ai, xAI, Google) with their durations, formats, resolutions, sound and per-second prices",
      inputSchema: {
        provider: z.enum(VIDEO_PROVIDERS).optional(),
        operation: z.enum(VIDEO_OPERATIONS).optional(),
        search: z.string().optional().describe("Text the model's name or id holds"),
        limit,
      },
    },
    async ({ provider, operation, search, limit: max }) => {
      const missing: string[] = [];
      const all = await listVideoModels({
        ...(provider ? { providers: [provider] } : {}),
        onSourceError: (source, error) => missing.push(`${source} (${error.message})`),
      });
      const found = filterVideoModels(all, { provider, operation, query: search });
      return mediaList(all, max === 0 ? found : found.slice(0, max ?? 20), missing);
    },
  );

  server.registerTool(
    "list_image_models",
    {
      description:
        "List image generation models (OpenRouter, AI Gateway, fal.ai, OpenAI, Google, xAI) with their formats, sizes, images per call, seed and per-image prices",
      inputSchema: {
        provider: z.enum(IMAGE_PROVIDERS).optional(),
        operation: z.enum(IMAGE_OPERATIONS).optional(),
        search: z.string().optional().describe("Text the model's name or id holds"),
        limit,
      },
    },
    async ({ provider, operation, search, limit: max }) => {
      const missing: string[] = [];
      const all = await listImageModels({
        ...(provider ? { providers: [provider] } : {}),
        onSourceError: (source, error) => missing.push(`${source} (${error.message})`),
      });
      const found = filterImageModels(all, { provider, operation, query: search });
      return mediaList(all, max === 0 ? found : found.slice(0, max ?? 20), missing);
    },
  );

  server.registerTool(
    "list_speech_models",
    {
      description:
        "List text-to-speech models (AI Gateway, fal.ai, OpenAI, Google) with their voices, languages, audio formats, style instructions and per-character prices",
      inputSchema: {
        provider: z.enum(SPEECH_PROVIDERS).optional(),
        search: z.string().optional().describe("Text the model's name or id holds"),
        limit,
      },
    },
    async ({ provider, search, limit: max }) => {
      const missing: string[] = [];
      const all = await listSpeechModels({
        ...(provider ? { providers: [provider] } : {}),
        onSourceError: (source, error) => missing.push(`${source} (${error.message})`),
      });
      const found = filterSpeechModels(all, { provider, query: search });
      return mediaList(all, max === 0 ? found : found.slice(0, max ?? 20), missing);
    },
  );

  return server;
}

export async function startMcpServer(): Promise<void> {
  await createMcpServer().connect(new StdioServerTransport());
}
