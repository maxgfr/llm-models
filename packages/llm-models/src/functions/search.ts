import { normalizeModality } from "../catalog.js";
import type { ModelFilter, ModelSortField, UnifiedModel } from "../types.js";
import { fetchUnifiedModels } from "./normalize.js";
import { isPlanProvider } from "./resolve.js";

/**
 * Subscription-plan catalogues ("zai-coding-plan") are mostly published at $0
 * because the plan is what gets paid, so rankings by price leave them out.
 */
export interface PlanOptions {
  /** Keep the models of subscription-plan catalogues. */
  includePlans?: boolean;
  /** Called with the number of matching models left out, when there are some. */
  onPlansLeftOut?: (count: number) => void;
}

/** `models` without the subscription-plan catalogues, unless `includePlans`. */
export function leaveOutPlans(models: UnifiedModel[], options: PlanOptions = {}): UnifiedModel[] {
  if (options.includePlans) return models;
  const kept = models.filter((m) => !isPlanProvider(m.provider));
  if (kept.length < models.length) options.onPlansLeftOut?.(models.length - kept.length);
  return kept;
}

export function filterModels(models: UnifiedModel[], filter: ModelFilter): UnifiedModel[] {
  let result = models;

  if (filter.provider) {
    const p = filter.provider.toLowerCase();
    result = result.filter((m) => m.provider.toLowerCase() === p);
  }

  if (filter.capability) {
    const cap = filter.capability;
    result = result.filter((m) => m.capabilities[cap] === true);
  }

  // Input side only: "image" means "can read images", not "generates images".
  if (filter.modality) {
    const mod = normalizeModality(filter.modality);
    result = result.filter((m) => m.modalities.input.some((i) => normalizeModality(i) === mod));
  }

  if (filter.maxCostInput != null) {
    const max = filter.maxCostInput;
    result = result.filter((m) => m.cost != null && m.cost.input <= max);
  }

  if (filter.maxCostOutput != null) {
    const max = filter.maxCostOutput;
    result = result.filter((m) => m.cost != null && m.cost.output <= max);
  }

  if (filter.minContext != null) {
    const min = filter.minContext;
    result = result.filter((m) => m.context_length >= min);
  }

  if (filter.search) {
    const term = filter.search.toLowerCase();
    result = result.filter(
      (m) => m.id.toLowerCase().includes(term) || m.name.toLowerCase().includes(term),
    );
  }

  if (filter.status) {
    if (filter.status === "active") {
      result = result.filter((m) => !m.status || m.status === "active");
    } else {
      result = result.filter((m) => m.status === filter.status);
    }
  }

  if (filter.family) {
    const f = filter.family.toLowerCase();
    result = result.filter((m) => m.family?.toLowerCase() === f);
  }

  return result;
}

export function sortModels(
  models: UnifiedModel[],
  field: ModelSortField,
  descending = false,
): UnifiedModel[] {
  const direction = descending ? -1 : 1;
  return [...models].sort((a, b) => {
    let valA: number | string | null;
    let valB: number | string | null;

    switch (field) {
      case "cost_input":
        valA = a.cost?.input ?? null;
        valB = b.cost?.input ?? null;
        break;
      case "cost_output":
        valA = a.cost?.output ?? null;
        valB = b.cost?.output ?? null;
        break;
      case "context_length":
        valA = a.context_length;
        valB = b.context_length;
        break;
      case "release_date":
        valA = a.release_date ?? null;
        valB = b.release_date ?? null;
        break;
      case "name":
        valA = a.name.toLowerCase();
        valB = b.name.toLowerCase();
        break;
      case "knowledge_cutoff":
        valA = a.knowledge_cutoff ?? null;
        valB = b.knowledge_cutoff ?? null;
        break;
      case "value": {
        const costA = a.cost ? a.cost.input + a.cost.output : null;
        const costB = b.cost ? b.cost.input + b.cost.output : null;
        valA = costA != null && costA > 0 ? a.context_length / costA : null;
        valB = costB != null && costB > 0 ? b.context_length / costB : null;
        break;
      }
    }

    // Nulls sort last regardless of direction
    if (valA === null && valB === null) return 0;
    if (valA === null) return 1;
    if (valB === null) return -1;

    if (typeof valA === "string" && typeof valB === "string") {
      return direction * (valA < valB ? -1 : valA > valB ? 1 : 0);
    }

    return direction * ((valA as number) - (valB as number));
  });
}

/**
 * Filter, sort and cut the unified models. A sort by price (`cost_input`,
 * `cost_output`) leaves subscription-plan catalogues out, see `PlanOptions`;
 * a `provider` filter names its catalogue, plan or not, and gets it.
 */
export async function findModels(
  options: {
    filter?: ModelFilter;
    sort?: ModelSortField;
    descending?: boolean;
    limit?: number;
  } & PlanOptions,
): Promise<UnifiedModel[]> {
  let models = await fetchUnifiedModels();

  if (options.filter) {
    models = filterModels(models, options.filter);
  }

  const byPrice = options.sort === "cost_input" || options.sort === "cost_output";
  if (byPrice && !options.filter?.provider) {
    models = leaveOutPlans(models, options);
  }

  if (options.sort) {
    models = sortModels(models, options.sort, options.descending);
  }

  if (options.limit != null && options.limit > 0) {
    models = models.slice(0, options.limit);
  }

  return models;
}
