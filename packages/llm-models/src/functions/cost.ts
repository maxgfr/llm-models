import type { Capabilities, CostEstimate, UnifiedModel } from "../types.js";
import { fetchUnifiedModels } from "./normalize.js";
import { findModel } from "./resolve.js";
import { filterModels, leaveOutPlans, type PlanOptions, sortModels } from "./search.js";

export interface CostProjection {
  daily_cost_usd: number;
  monthly_cost_usd: number;
}

/**
 * Daily and monthly spend for a per-request cost. Either volume implies the
 * other (a month is 30 days); when both are given each is used as stated.
 * Returns null when neither volume is given.
 */
export function projectCost(
  totalPerRequest: number,
  volume: { daily?: number; monthly?: number },
): CostProjection | null {
  const { daily, monthly } = volume;
  if (daily == null && monthly == null) return null;
  return {
    daily_cost_usd:
      daily != null ? totalPerRequest * daily : (totalPerRequest * (monthly ?? 0)) / 30,
    monthly_cost_usd:
      monthly != null ? totalPerRequest * monthly : totalPerRequest * (daily ?? 0) * 30,
  };
}

/**
 * The prices a request of this size pays: the last tier it exceeds, else the
 * base prices. A tier applies to the whole request, not to the excess only.
 * Undefined when no price is published, which is not the same as free.
 */
function pricesFor(
  model: UnifiedModel,
  inputTokens: number,
): { input: number; output: number } | undefined {
  // OpenRouter's free routes; its other models at 0 bill something else (per request, per image)
  const route = model.openrouter_id ?? model.id;
  if (!model.cost)
    return route.endsWith(":free") || route === "openrouter/free"
      ? { input: 0, output: 0 }
      : undefined;
  const tiers = (model.cost.tiers ?? []).filter((t) => inputTokens > t.above_input_tokens);
  return tiers.at(-1) ?? model.cost;
}

/**
 * The cost of one request on each model, at the long-context price when the
 * input exceeds a published threshold. Rejects when a model publishes no token
 * price: an unknown cost must not read as $0.
 */
export async function estimateCost(options: {
  modelIds: string[];
  inputTokens: number;
  outputTokens: number;
}): Promise<CostEstimate[]> {
  const allModels = await fetchUnifiedModels();

  const models = options.modelIds.map((id) => findModel(allModels, id));
  const unpriced = models.filter((m) => !pricesFor(m, options.inputTokens)).map((m) => m.id);
  if (unpriced.length > 0)
    throw new Error(`No token price published for ${unpriced.join(", ")}: the cost is unknown`);

  return models.map((model) => {
    const prices = pricesFor(model, options.inputTokens) as { input: number; output: number };
    const inputCost = (options.inputTokens / 1_000_000) * prices.input;
    const outputCost = (options.outputTokens / 1_000_000) * prices.output;

    return {
      model: model.id,
      input_tokens: options.inputTokens,
      output_tokens: options.outputTokens,
      input_cost_usd: inputCost,
      output_cost_usd: outputCost,
      total_cost_usd: inputCost + outputCost,
      status: model.status ?? null,
    };
  });
}

/** The cheapest models by input price, without subscription-plan catalogues (see `PlanOptions`). */
export async function cheapestModels(
  options?: {
    minContext?: number;
    capability?: keyof Capabilities;
    limit?: number;
  } & PlanOptions,
): Promise<UnifiedModel[]> {
  let models = await fetchUnifiedModels();

  // Only priced models, and never a deprecated one: it is on its way out.
  models = models.filter((m) => m.cost != null && m.status !== "deprecated");

  models = filterModels(models, {
    minContext: options?.minContext,
    capability: options?.capability,
  });

  models = sortModels(leaveOutPlans(models, options), "cost_input");

  // 0 (or less) means all, as for find and recommend.
  const limit = options?.limit ?? 10;
  return limit > 0 ? models.slice(0, limit) : models;
}
