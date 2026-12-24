import { readSnapshot, removeCache, writeCache } from "../cache-core.js";
import type { UnifiedModel } from "../types.js";
import { fetchUnifiedData } from "./normalize.js";

/** diff's own baseline, written only by diffModels. */
export const SNAPSHOT_KEY = "snapshot";
/** Before 1.5, every command rewrote this file; read once as a baseline, then dropped. */
const LEGACY_SNAPSHOT_KEY = "unified";

function readBaseline(key: string): { timestamp: number; data: UnifiedModel[] } | null {
  const snapshot = readSnapshot<UnifiedModel[]>(key);
  return snapshot && Array.isArray(snapshot.data) ? snapshot : null;
}

export interface ModelChange {
  model_id: string;
  field: string;
  old_value: string | number | null;
  new_value: string | number | null;
}

export interface ModelDiff {
  timestamp_previous: number | null;
  timestamp_current: number;
  added: UnifiedModel[];
  removed: string[];
  price_changes: ModelChange[];
  status_changes: ModelChange[];
  total_before: number;
  total_after: number;
}

/** Long-context prices, each under the name of the field and of the threshold it applies above. */
function tierPrices(model: UnifiedModel): Map<string, number> {
  return new Map(
    (model.cost?.tiers ?? []).flatMap((tier): [string, number][] => [
      [`cost_input_above_${tier.above_input_tokens}`, tier.input],
      [`cost_output_above_${tier.above_input_tokens}`, tier.output],
    ]),
  );
}

/**
 * Changes since the previous diffModels() call. Each call compares against the
 * snapshot the previous call saved, then saves the current list in its place,
 * so other commands refreshing the API cache never reset the baseline.
 *
 * Rejects, leaving the snapshot as it is, when one source gave nothing (live or
 * cached): its models would read as removed, then as new once it is back.
 */
export async function diffModels(): Promise<ModelDiff> {
  const { models: current, missing } = await fetchUnifiedData();
  if (missing.length > 0)
    throw new Error(
      `Cannot compare: ${missing.join(" and ")} unavailable. The previous snapshot is unchanged; try again later`,
    );
  const now = Date.now();

  const saved = readBaseline(SNAPSHOT_KEY);
  const legacy = saved ? null : readBaseline(LEGACY_SNAPSHOT_KEY);
  const snapshot = saved ?? legacy;
  // Stamped with the time this diff reports, which the next one returns as timestamp_previous
  const written = writeCache(SNAPSHOT_KEY, current, now);
  if (legacy && written) removeCache(LEGACY_SNAPSHOT_KEY);

  if (!snapshot) {
    return {
      timestamp_previous: null,
      timestamp_current: now,
      added: current,
      removed: [],
      price_changes: [],
      status_changes: [],
      total_before: 0,
      total_after: current.length,
    };
  }

  const previousMap = new Map(snapshot.data.map((m) => [m.id, m]));
  const currentMap = new Map(current.map((m) => [m.id, m]));

  const added: UnifiedModel[] = [];
  const removed: string[] = [];
  const priceChanges: ModelChange[] = [];
  const statusChanges: ModelChange[] = [];

  // Find added models and changes
  for (const [id, model] of currentMap) {
    const prev = previousMap.get(id);
    if (!prev) {
      added.push(model);
      continue;
    }

    // Price changes
    if (prev.cost?.input !== model.cost?.input) {
      priceChanges.push({
        model_id: id,
        field: "cost_input",
        old_value: prev.cost?.input ?? null,
        new_value: model.cost?.input ?? null,
      });
    }
    if (prev.cost?.output !== model.cost?.output) {
      priceChanges.push({
        model_id: id,
        field: "cost_output",
        old_value: prev.cost?.output ?? null,
        new_value: model.cost?.output ?? null,
      });
    }
    const oldTiers = tierPrices(prev);
    const newTiers = tierPrices(model);
    for (const field of new Set([...oldTiers.keys(), ...newTiers.keys()])) {
      const old_value = oldTiers.get(field) ?? null;
      const new_value = newTiers.get(field) ?? null;
      if (old_value !== new_value) priceChanges.push({ model_id: id, field, old_value, new_value });
    }

    // Status changes
    if (prev.status !== model.status) {
      statusChanges.push({
        model_id: id,
        field: "status",
        old_value: prev.status ?? null,
        new_value: model.status ?? null,
      });
    }
  }

  // Find removed models
  for (const id of previousMap.keys()) {
    if (!currentMap.has(id)) {
      removed.push(id);
    }
  }

  return {
    timestamp_previous: snapshot.timestamp,
    timestamp_current: now,
    added,
    removed,
    price_changes: priceChanges,
    status_changes: statusChanges,
    total_before: snapshot.data.length,
    total_after: current.length,
  };
}
