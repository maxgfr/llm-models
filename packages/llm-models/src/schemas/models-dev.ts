import { z } from "zod";

export const ModelsDevCostOverContextSchema = z
  .object({
    input: z.number(),
    output: z.number(),
    cache_read: z.number().optional(),
    cache_write: z.number().optional(),
  })
  .optional();

/** Prices from a context size upward; `context_over_200k` is the older, less exact form of the same data. */
export const ModelsDevCostTierSchema = z.object({
  input: z.number(),
  output: z.number(),
  cache_read: z.number().optional(),
  cache_write: z.number().optional(),
  tier: z.object({ type: z.string(), size: z.number() }),
});

export const ModelsDevCostSchema = z
  .object({
    input: z.number(),
    output: z.number(),
    cache_read: z.number().optional(),
    cache_write: z.number().optional(),
    reasoning: z.number().optional(),
    input_audio: z.number().optional(),
    output_audio: z.number().optional(),
    context_over_200k: ModelsDevCostOverContextSchema,
    tiers: z.array(ModelsDevCostTierSchema).optional(),
  })
  .optional();

export const ModelsDevLimitSchema = z.object({
  context: z.number(),
  output: z.number(),
  input: z.number().optional(),
});

export const ModelsDevModalitiesSchema = z.object({
  input: z.array(z.string()),
  output: z.array(z.string()),
});

export const ModelsDevModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  attachment: z.boolean(),
  reasoning: z.boolean(),
  tool_call: z.boolean(),
  open_weights: z.boolean(),
  release_date: z.string(),
  last_updated: z.string(),
  modalities: ModelsDevModalitiesSchema,
  limit: ModelsDevLimitSchema,
  family: z.string().optional(),
  knowledge: z.string().optional(),
  temperature: z.boolean().optional(),
  structured_output: z.boolean().optional(),
  cost: ModelsDevCostSchema,
  status: z.string().optional(),
  interleaved: z
    .boolean()
    .or(z.object({ field: z.string() }))
    .optional(),
  provider: z
    .object({
      npm: z.string().optional(),
      api: z.string().optional(),
      shape: z.string().optional(),
      body: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  experimental: z.unknown().optional(),
});

export const ModelsDevProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  doc: z.string(),
  env: z.array(z.string()),
  npm: z.string(),
  api: z.string().optional(),
  models: z.record(z.string(), ModelsDevModelSchema),
});

export const ModelsDevResponseSchema = z.record(z.string(), ModelsDevProviderSchema);
