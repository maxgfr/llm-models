import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getCacheDir,
  removeCache,
  setCacheDir,
  setCacheEnabled,
  setCacheTtl,
  writeCache,
} from "../cache";
import { diffModels } from "../functions/diff";
import { fetchUnifiedModels } from "../functions/normalize";

// diff persists its snapshot, so these tests run the cache for real, in a
// throwaway directory.
const realCacheDir = getCacheDir();
const originalFetch = globalThis.fetch;
let dir = "";

beforeAll(() => {
  setCacheEnabled(true);
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llm-models-diff-"));
  setCacheDir(dir);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  setCacheDir(realCacheDir);
  setCacheEnabled(false);
});

const mockOpenRouterResponse = {
  data: [
    {
      id: "openai/gpt-4o",
      canonical_slug: "openai/gpt-4o",
      name: "GPT-4o",
      description: "Test",
      created: 1700000000,
      context_length: 128000,
      supported_parameters: [],
      architecture: {
        modality: "text->text",
        input_modalities: ["text"],
        output_modalities: ["text"],
        tokenizer: "GPT",
      },
      pricing: { prompt: "0.0000025", completion: "0.00001" },
      top_provider: { context_length: 128000, max_completion_tokens: 16384, is_moderated: false },
      links: { details: "/test" },
    },
  ],
};

const mockModelsDevResponse = {
  openai: {
    id: "openai",
    name: "OpenAI",
    doc: "https://openai.com/docs",
    env: ["OPENAI_API_KEY"],
    npm: "@ai-sdk/openai",
    models: {
      "gpt-4o": {
        id: "gpt-4o",
        name: "GPT-4o",
        attachment: false,
        reasoning: false,
        tool_call: true,
        open_weights: false,
        release_date: "2024-05-13",
        last_updated: "2024-11-20",
        modalities: { input: ["text"], output: ["text"] },
        limit: { context: 128000, output: 16384 },
        cost: { input: 2.5, output: 10 },
      },
    },
  },
};

type Tier = { input: number; output: number; tier: { type: string; size: number } };

/** Serve the fixtures with gpt-4o's input price set to `inputPerMillion`, and these long-context prices. */
function mockFetch(inputPerMillion = 2.5, tiers?: Tier[]) {
  // Drop the cached API responses so the next fetch sees this mock.
  removeCache("openrouter");
  removeCache("models-dev");
  const openrouter = structuredClone(mockOpenRouterResponse);
  openrouter.data[0].pricing.prompt = String(inputPerMillion / 1_000_000);
  const modelsDev = structuredClone(mockModelsDevResponse);
  modelsDev.openai.models["gpt-4o"].cost.input = inputPerMillion;
  if (tiers) Object.assign(modelsDev.openai.models["gpt-4o"].cost, { tiers });
  globalThis.fetch = mock((url: string) => {
    const body = url.includes("openrouter") ? openrouter : modelsDev;
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as unknown as typeof fetch;
}

describe("diffModels", () => {
  it("saves a baseline on the first run", async () => {
    mockFetch();
    const diff = await diffModels();

    expect(diff.timestamp_previous).toBeNull();
    expect(diff.total_before).toBe(0);
    expect(diff.total_after).toBeGreaterThan(0);
    expect(diff.added).toHaveLength(diff.total_after);
    expect(diff.removed).toHaveLength(0);
    expect(existsSync(join(dir, "snapshot.json"))).toBe(true);
  });

  it("keeps its baseline when other commands refresh the data", async () => {
    mockFetch();
    const first = await diffModels();

    // Any other command fetching unified data must not reset diff's baseline.
    mockFetch(5);
    await fetchUnifiedModels();

    const second = await diffModels();
    expect(second.timestamp_previous).toBe(first.timestamp_current);
    expect(second.price_changes).toEqual([
      { model_id: "openai/gpt-4o", field: "cost_input", old_value: 2.5, new_value: 5 },
    ]);
  });

  it("compares against the previous diff, not the first one", async () => {
    mockFetch();
    await diffModels();
    mockFetch(5);
    await diffModels();

    const third = await diffModels();
    expect(third.price_changes).toHaveLength(0);
    expect(third.added).toHaveLength(0);
    expect(third.removed).toHaveLength(0);
  });

  it("reports a change of long-context prices", async () => {
    const tier = (size: number, input: number, output: number): Tier => ({
      input,
      output,
      tier: { type: "context", size },
    });
    mockFetch(2.5, [tier(200_000, 5, 20), tier(500_000, 8, 30)]);
    await diffModels();
    mockFetch(2.5, [tier(200_000, 6, 20), tier(700_000, 8, 30)]);

    const change = (field: string, old_value: number | null, new_value: number | null) => ({
      model_id: "openai/gpt-4o",
      field,
      old_value,
      new_value,
    });
    expect((await diffModels()).price_changes).toEqual([
      change("cost_input_above_200000", 5, 6),
      change("cost_input_above_500000", 8, null),
      change("cost_output_above_500000", 30, null),
      change("cost_input_above_700000", null, 8),
      change("cost_output_above_700000", null, 30),
    ]);
    expect((await diffModels()).price_changes).toHaveLength(0);
  });

  it("uses a pre-1.5 unified.json once as the baseline, then drops it", async () => {
    mockFetch();
    const current = await fetchUnifiedModels();
    writeCache("unified", [...current, { ...current[0], id: "openai/gone" }]);

    const diff = await diffModels();
    expect(diff.timestamp_previous).not.toBeNull();
    expect(diff.removed).toEqual(["openai/gone"]);
    expect(existsSync(join(dir, "unified.json"))).toBe(false);
  });

  it("keeps the pre-1.5 baseline when the new snapshot cannot be written", async () => {
    mockFetch();
    writeCache("unified", await fetchUnifiedModels());
    // A directory in its place: the write fails
    mkdirSync(join(dir, "snapshot.json"));
    await diffModels();
    expect(existsSync(join(dir, "unified.json"))).toBe(true);
  });

  it("does not persist a snapshot when the cache is disabled", async () => {
    mockFetch();
    setCacheEnabled(false);
    try {
      await diffModels();
    } finally {
      setCacheEnabled(true);
    }
    expect(existsSync(join(dir, "snapshot.json"))).toBe(false);
  });

  it("keeps the baseline when a source is down, instead of recording a partial list", async () => {
    mockFetch();
    const first = await diffModels();
    const working = globalThis.fetch;
    for (const [host, name] of [
      ["models.dev", "models.dev"],
      ["openrouter.ai", "OpenRouter"],
    ]) {
      // No fallback either: the cache was cleared of the API responses
      removeCache("openrouter");
      removeCache("models-dev");
      globalThis.fetch = mock((url: string) =>
        url.includes(host)
          ? Promise.resolve(new Response("down", { status: 503 }))
          : (working as (url: string) => Promise<Response>)(url),
      ) as unknown as typeof fetch;
      await expect(diffModels()).rejects.toThrow(`${name} unavailable`);
    }

    mockFetch();
    const next = await diffModels();
    expect(next.timestamp_previous).toBe(first.timestamp_current);
    expect(next.added).toEqual([]);
    expect(next.removed).toEqual([]);
  });

  it("still compares when a source is down but cached", async () => {
    mockFetch();
    await diffModels();
    setCacheTtl(-1);
    globalThis.fetch = mock((url: string) =>
      Promise.resolve(
        url.includes("openrouter")
          ? new Response(JSON.stringify(mockOpenRouterResponse))
          : new Response("down", { status: 503 }),
      ),
    ) as unknown as typeof fetch;
    try {
      const diff = await diffModels();
      expect([diff.added, diff.removed]).toEqual([[], []]);
    } finally {
      setCacheTtl(3_600_000);
    }
  });
});
