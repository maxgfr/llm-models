import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { webStorage } from "../storage.js";
import { FullStorage, installStorages, MemoryStorage } from "./memory-storage.js";

let stores: ReturnType<typeof installStorages>;
const storage = webStorage<{ language?: string }>({ prefsKey: "prefs", apiKeyKey: "key" });

beforeEach(() => {
  stores = installStorages();
});
afterEach(() => stores.restore());

describe("webStorage", () => {
  it("keeps the key for the session only, unless remembered", async () => {
    await storage.save(
      { apiKey: "sk-1", model: "gpt-5", providerId: "openai" },
      { rememberKey: false },
    );
    expect(stores.session.getItem("key")).toBe("sk-1");
    expect(stores.local.getItem("key")).toBeNull();
    expect(JSON.parse(stores.local.getItem("prefs") ?? "")).toEqual({
      model: "gpt-5",
      providerId: "openai",
      rememberKey: false,
    });

    await storage.save({ apiKey: "sk-2", model: "gpt-5" }, { rememberKey: true });
    expect(stores.local.getItem("key")).toBe("sk-2");
    expect(stores.session.getItem("key")).toBeNull();
  });

  it("loads what it saved, with the app's own fields", async () => {
    await storage.save(
      { apiKey: "sk", model: "claude", providerNpm: "@ai-sdk/anthropic", language: "fr" },
      { rememberKey: true },
    );
    expect(await storage.load()).toEqual({
      apiKey: "sk",
      model: "claude",
      providerNpm: "@ai-sdk/anthropic",
      language: "fr",
      rememberKey: true,
    });
  });

  it("counts a custom endpoint without key as configured", async () => {
    await storage.save(
      {
        apiKey: "",
        model: "",
        customEndpoint: "http://localhost:11434/v1",
        customModel: "llama3.2",
      },
      { rememberKey: false },
    );
    expect(await storage.load()).toMatchObject({ customEndpoint: "http://localhost:11434/v1" });
  });

  it("returns the draft without key, but load() only configured settings", async () => {
    await storage.save({ apiKey: "sk", model: "m" }, { rememberKey: false });
    stores.session.clear(); // the tab was closed
    expect(await storage.load()).toBeNull();
    expect(await storage.loadDraft?.()).toEqual({ apiKey: "", model: "m", rememberKey: false });
    expect(await webStorage({ prefsKey: "none", apiKeyKey: "none" }).loadDraft?.()).toBeNull();
  });

  it("ignores corrupted preferences and non-string fields", async () => {
    stores.local.setItem("prefs", "{not json");
    stores.session.setItem("key", "sk");
    expect(await storage.load()).toEqual({ apiKey: "sk", model: "", rememberKey: false });
    stores.local.setItem("prefs", JSON.stringify({ model: 3, providerId: "", rememberKey: "yes" }));
    expect(await storage.load()).toEqual({ apiKey: "sk", model: "", rememberKey: false });
  });

  it("clears everything", async () => {
    await storage.save({ apiKey: "sk", model: "m" }, { rememberKey: true });
    await storage.clear();
    expect(stores.local.length + stores.session.length).toBe(0);
    expect(await storage.loadDraft?.()).toBeNull();
  });

  it("survives a storage that throws, or none at all", async () => {
    class Throwing extends MemoryStorage {
      override getItem(): string | null {
        throw new Error("SecurityError");
      }
      override setItem() {
        throw new Error("QuotaExceededError");
      }
    }
    const g = globalThis as { localStorage?: Storage; sessionStorage?: Storage };
    g.localStorage = new Throwing();
    g.sessionStorage = new Throwing();
    await storage.save({ apiKey: "sk", model: "m" }, { rememberKey: true });
    expect(await storage.load()).toBeNull();
    await storage.clear();

    g.localStorage = undefined;
    g.sessionStorage = undefined;
    await storage.save({ apiKey: "sk", model: "m" }, { rememberKey: false });
    expect(await storage.load()).toBeNull();
  });

  it("says whether the settings were stored, so a full storage is not taken for a save", async () => {
    expect(await storage.save({ apiKey: "sk", model: "m" }, { rememberKey: true })).toBe(true);
    globalThis.localStorage = new FullStorage();
    expect(await storage.save({ apiKey: "sk", model: "m" }, { rememberKey: true })).toBe(false);
    expect(await storage.save({ apiKey: "", model: "m" }, { rememberKey: false })).toBe(false);
  });
});

describe("webStorage deprecation", () => {
  it("is marked @deprecated in its declaration, pointing to a migration", async () => {
    const source = await Bun.file(new URL("../storage.ts", import.meta.url)).text();
    const declaration = source.indexOf("export function webStorage");
    const doc = source.slice(source.lastIndexOf("/**", declaration), declaration);
    expect(doc).toContain("@deprecated");
    expect(doc).toContain("migrateToVault");
    expect(doc).toContain("in clear");
  });

  it("still works as a migration source", async () => {
    await storage.save({ apiKey: "test-key-1", model: "gpt" }, { rememberKey: true });
    expect((await storage.loadDraft?.())?.apiKey).toBe("test-key-1");
    await storage.clear();
    expect(stores.local.getItem("key")).toBeNull();
  });
});

it("webStorage: preferences that cannot be stored leave the previous key with them", async () => {
  const stores = installStorages();
  try {
    const storage = webStorage({ prefsKey: "p", apiKeyKey: "k" });
    await storage.save({ apiKey: "key-a", model: "a", providerId: "a" }, { rememberKey: false });
    stores.local.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(
      await storage.save({ apiKey: "key-b", model: "b", providerId: "b" }, { rememberKey: false }),
    ).toBe(false);
    expect(await storage.load()).toMatchObject({ providerId: "a", apiKey: "key-a" });
  } finally {
    stores.restore();
  }
});
