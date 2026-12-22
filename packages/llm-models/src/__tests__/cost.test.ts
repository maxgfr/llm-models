import { afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { setCacheEnabled } from "../cache";

beforeAll(() => {
  setCacheEnabled(false);
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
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
        attachment: true,
        reasoning: false,
        tool_call: true,
        open_weights: false,
        release_date: "2024-05-13",
        last_updated: "2024-11-20",
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 128000, output: 16384 },
        cost: { input: 2.5, output: 10 },
      },
    },
  },
};

function mockBothAPIs() {
  globalThis.fetch = mock((url: string) => {
    if (url.includes("openrouter")) {
      return Promise.resolve(new Response(JSON.stringify(mockOpenRouterResponse), { status: 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify(mockModelsDevResponse), { status: 200 }));
  }) as typeof fetch;
}

describe("estimateCost", () => {
  it("calculates cost correctly", async () => {
    mockBothAPIs();
    const { estimateCost } = await import("../functions/cost");

    const result = await estimateCost({
      modelIds: ["openai/gpt-4o"],
      inputTokens: 1_000_000,
      outputTokens: 100_000,
    });

    expect(result).toHaveLength(1);
    expect(result[0].model).toBe("openai/gpt-4o");
    expect(result[0].input_cost_usd).toBeCloseTo(2.5);
    expect(result[0].output_cost_usd).toBeCloseTo(1.0);
    expect(result[0].total_cost_usd).toBeCloseTo(3.5);
  });

  it("throws for unknown model", async () => {
    mockBothAPIs();
    const { estimateCost } = await import("../functions/cost");

    expect(
      estimateCost({
        modelIds: ["nonexistent/model"],
        inputTokens: 1000,
        outputTokens: 1000,
      }),
    ).rejects.toThrow("not found");
  });
});

/** Serve one OpenRouter and one models.dev model with these prices. */
function mockPrices(options: {
  openrouter?: Record<string, unknown> | null;
  modelsDev?: Record<string, unknown> | null;
  id?: string;
  status?: string;
}) {
  const id = options.id ?? "acme/m";
  const openrouter = structuredClone(mockOpenRouterResponse) as { data: Record<string, unknown>[] };
  openrouter.data[0].id = id;
  openrouter.data[0].pricing = options.openrouter ?? { prompt: "-1", completion: "-1" };
  if (options.openrouter === undefined) openrouter.data = [];
  const { "gpt-4o": base } = mockModelsDevResponse.openai.models;
  const { cost: _cost, ...unpriced } = base;
  const modelsDev = {
    acme: {
      ...mockModelsDevResponse.openai,
      id: "acme",
      models:
        options.modelsDev === undefined
          ? {}
          : {
              m: {
                ...unpriced,
                id: "m",
                ...(options.modelsDev ? { cost: options.modelsDev } : {}),
                ...(options.status ? { status: options.status } : {}),
              },
            },
    },
  };
  globalThis.fetch = mock((url: string) =>
    Promise.resolve(
      new Response(JSON.stringify(url.includes("openrouter") ? openrouter : modelsDev)),
    ),
  ) as unknown as typeof fetch;
}

describe("estimateCost: long context, unknown prices and status", () => {
  const total = async (inputTokens: number, outputTokens = 1000, id = "acme/m") => {
    const { estimateCost } = await import("../functions/cost");
    return (await estimateCost({ modelIds: [id], inputTokens, outputTokens }))[0].total_cost_usd;
  };

  it("bills the whole request at the over-200k price", async () => {
    mockPrices({ modelsDev: { input: 1, output: 2, context_over_200k: { input: 2, output: 4 } } });
    expect(await total(300_000)).toBeCloseTo(0.604, 10);
    // The threshold itself is still at the base price
    expect(await total(200_000)).toBeCloseTo(0.202, 10);
  });

  it("uses the exact thresholds of models.dev's tiers, in any order", async () => {
    mockPrices({
      modelsDev: {
        input: 1,
        output: 2,
        context_over_200k: { input: 9, output: 9 },
        tiers: [
          { input: 4, output: 8, tier: { type: "context", size: 500_000 } },
          { input: 2, output: 4, tier: { type: "context", size: 272_000 } },
        ],
      },
    });
    expect(await total(250_000, 0)).toBeCloseTo(0.25, 10);
    expect(await total(300_000, 0)).toBeCloseTo(0.6, 10);
    expect(await total(600_000, 0)).toBeCloseTo(2.4, 10);
  });

  it("reads OpenRouter's prompt-size overrides and leaves the time-of-day ones", async () => {
    mockPrices({
      openrouter: {
        prompt: "0.000001",
        completion: "0.000002",
        overrides: [
          { utc_start: 0, utc_end: 1200, prompt: "0.000009" },
          { min_prompt_tokens: 200_000, prompt: "0.000002" },
        ],
      },
    });
    expect(await total(100_000)).toBeCloseTo(0.102, 10);
    // An override without a completion price keeps the base one
    expect(await total(300_000)).toBeCloseTo(0.602, 10);
  });

  it("rejects a model without a published price instead of returning $0", async () => {
    mockPrices({ modelsDev: null });
    await expect(total(1000)).rejects.toThrow("No token price published for acme/m");
    // Billed per request, or priced by the route it picks: 0 and -1 are not "free"
    mockPrices({ openrouter: { prompt: "0", completion: "0", request: "0.1" } });
    await expect(total(1000)).rejects.toThrow("No token price");
    mockPrices({ openrouter: { prompt: "-1", completion: "-1" } });
    await expect(total(1000)).rejects.toThrow("No token price");
  });

  it("still returns $0 for a free model", async () => {
    mockPrices({ openrouter: { prompt: "0", completion: "0" }, id: "acme/m:free" });
    expect(await total(1000, 1000, "acme/m:free")).toBe(0);
    mockPrices({ modelsDev: { input: 0, output: 0 } });
    expect(await total(1000)).toBe(0);
  });

  it("carries the status of each model", async () => {
    const { estimateCost } = await import("../functions/cost");
    const status = async () =>
      (await estimateCost({ modelIds: ["acme/m"], inputTokens: 1, outputTokens: 1 }))[0].status;
    mockPrices({ modelsDev: { input: 1, output: 2 }, status: "deprecated" });
    expect(await status()).toBe("deprecated");
    mockPrices({ modelsDev: { input: 1, output: 2 } });
    expect(await status()).toBeNull();
  });
});

describe("projectCost", () => {
  it("returns null without a volume", async () => {
    const { projectCost } = await import("../functions/cost");
    expect(projectCost(2, {})).toBeNull();
  });

  it("derives monthly from daily and daily from monthly", async () => {
    const { projectCost } = await import("../functions/cost");
    expect(projectCost(2, { daily: 10 })).toEqual({ daily_cost_usd: 20, monthly_cost_usd: 600 });
    expect(projectCost(2, { monthly: 300 })).toEqual({ daily_cost_usd: 20, monthly_cost_usd: 600 });
  });

  it("uses each volume as stated when both are given", async () => {
    const { projectCost } = await import("../functions/cost");
    expect(projectCost(2, { daily: 10, monthly: 100 })).toEqual({
      daily_cost_usd: 20,
      monthly_cost_usd: 200,
    });
  });

  it("treats a zero volume as a volume", async () => {
    const { projectCost } = await import("../functions/cost");
    expect(projectCost(2, { daily: 0 })).toEqual({ daily_cost_usd: 0, monthly_cost_usd: 0 });
  });
});

describe("cheapestModels", () => {
  it("returns every match for limit 0, as find and recommend do", async () => {
    mockBothAPIs();
    const { cheapestModels } = await import("../functions/cost");
    expect(await cheapestModels({ limit: 0 })).toHaveLength(1);
    expect(await cheapestModels({ limit: 1 })).toHaveLength(1);
  });
});
