// llm-connect with the real `webslm` package: its curated list feeds the catalog entry, and a
// model loaded from a local checkpoint goes through `testConnection` and `generateText`.
// Skipped without the package, and the model part without a checkpoint: set WEBSLM_CHECKPOINT
// to a folder holding HuggingFaceTB/SmolLM2-135M-Instruct (config.json, tokenizer.json,
// model.safetensors…).
import { afterAll, describe, expect, it } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { generateText, jsonSchema, Output } from "ai";
import { testConnection } from "../connection.js";
import { loadModel } from "../model.js";
import { clearProviders } from "../registry.js";
import type { LlmSettings } from "../settings.js";
import { importWebslm, type WebslmProgress, webslmCatalogProvider } from "../webslm.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const installed = await importWebslm().then(
  () => true,
  () => false,
);
const checkpoint = process.env.WEBSLM_CHECKPOINT;

describe.skipIf(!installed)("webslm package", () => {
  it("feeds the catalog entry with its curated models", async () => {
    const provider = await webslmCatalogProvider();
    expect(provider.npm).toBe("webslm");
    expect(Object.keys(provider.models)).toContain("HuggingFaceTB/SmolLM2-135M-Instruct");
    expect(provider.defaultModel && provider.models[provider.defaultModel]).toBeTruthy();
  });

  describe.skipIf(!checkpoint)("a model from WEBSLM_CHECKPOINT", () => {
    const settings: LlmSettings = {
      apiKey: "",
      model: "HuggingFaceTB/SmolLM2-135M-Instruct",
      providerId: "webslm",
      providerNpm: "webslm",
    };

    afterAll(async () => {
      const { webslm } = await import("webslm/ai-sdk");
      await webslm.unloadAll();
      clearProviders();
    });

    it("loads in the connection test, then answers through the AI SDK", async () => {
      const dir = checkpoint ?? "";
      const names = (await readdir(dir)).filter((name) => !name.startsWith("."));
      const files = Object.fromEntries(
        await Promise.all(
          names.map(async (name) => [name, new Uint8Array(await readFile(join(dir, name)))]),
        ),
      );
      const [{ register }, { loadModel: loadWebslm }] = await Promise.all([
        import("../providers/webslm.js"),
        import("webslm"),
      ]);
      // The same provider loadModel() registers, with the checkpoint read from disk instead of
      // the Hugging Face Hub.
      register({
        loadOptions: { worker: false },
        engine: { loadModel: (_id, options) => loadWebslm({ files }, options) },
      });

      const phases = new Set<WebslmProgress["phase"]>();
      const result = await testConnection(settings, { onProgress: (p) => phases.add(p.phase) });
      expect(result).toEqual({ ok: true, modelCount: 1, models: [settings.model] });
      expect(phases.has("load")).toBe(true);

      const model = await loadModel(settings);
      const { text, finishReason, usage } = await generateText({
        model,
        prompt: "What is the capital of France? Answer in one sentence.",
        temperature: 0,
        maxOutputTokens: 24,
      });
      expect(text).toMatch(/Paris/);
      expect(["stop", "length"]).toContain(finishReason);
      expect(usage.inputTokens).toBeGreaterThan(10);

      // Structured output goes to webslm as is: its grammar constrains the JSON to the schema.
      const { output, warnings } = await generateText({
        model,
        prompt: "What is the capital of France? Answer in JSON.",
        temperature: 0,
        maxOutputTokens: 64,
        output: Output.object({
          schema: jsonSchema<{ capital: string }>({
            type: "object",
            properties: { capital: { type: "string" } },
            required: ["capital"],
            additionalProperties: false,
          }),
        }),
      });
      expect(warnings).toEqual([]);
      expect(typeof output.capital).toBe("string");
    }, 120_000);
  });
});
