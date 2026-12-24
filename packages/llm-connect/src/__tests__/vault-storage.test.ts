import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { createKeyVault, type KeyVault } from "../key-vault.js";
import { secureStorage } from "../secure-storage.js";
import { webStorage } from "../storage.js";
import { createLlmSettingsStore } from "../store.js";
import { defaultKeyName, migrateToVault, vaultStorage } from "../vault-storage.js";
import { installStorages } from "./memory-storage.js";

const PASSPHRASE = "correct horse battery staple";
let stores: ReturnType<typeof installStorages>;
let vault: KeyVault;

function dump(storage: Storage): string {
  let text = "";
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i) ?? "";
    text += `${key}=${storage.getItem(key)}\n`;
  }
  return text;
}

/** Every value of an IndexedDB database's "kv" store (secureStorage's). */
function readKv(name: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("kv")) {
        db.close();
        return resolve([]);
      }
      const request = db.transaction("kv").objectStore("kv").getAll();
      request.onsuccess = () => {
        db.close();
        resolve(request.result);
      };
    };
  });
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  stores = installStorages();
  vault = createKeyVault({ dbName: "vault" });
});
afterEach(() => stores.restore());

describe("vaultStorage", () => {
  it("names a key after the provider, or custom", () => {
    expect(defaultKeyName({ providerId: "anthropic" })).toBe("anthropic");
    expect(defaultKeyName({ providerId: "anthropic", customEndpoint: "http://localhost" })).toBe(
      "custom",
    );
    expect(defaultKeyName({})).toBe("openai");
  });

  it("keeps the key in the vault and the preferences in localStorage", async () => {
    await vault.create(PASSPHRASE);
    const storage = vaultStorage({ vault, prefsKey: "prefs" });
    await storage.save(
      { apiKey: "test-key-1", model: "claude", providerId: "anthropic" },
      { rememberKey: true },
    );
    expect(await vault.list()).toEqual(["anthropic"]);
    expect(await vault.get("anthropic")).toBe("test-key-1");
    expect(JSON.parse(stores.local.getItem("prefs") ?? "")).toEqual({
      model: "claude",
      providerId: "anthropic",
      rememberKey: true,
    });
    expect(dump(stores.local) + dump(stores.session)).not.toContain("test-key-1");
    expect(await storage.load()).toMatchObject({ apiKey: "test-key-1", providerId: "anthropic" });
  });

  it("reads no key while the vault is locked", async () => {
    await vault.create(PASSPHRASE);
    const storage = vaultStorage({ vault, prefsKey: "prefs" });
    await storage.save(
      { apiKey: "test-key-1", model: "gpt", providerId: "openai" },
      { rememberKey: true },
    );

    const reloaded = createKeyVault({ dbName: "vault" });
    const locked = vaultStorage({ vault: reloaded, prefsKey: "prefs" });
    expect(await locked.load()).toBeNull();
    expect(await locked.loadDraft?.()).toMatchObject({ apiKey: "", model: "gpt" });
    await expect(
      locked.save({ apiKey: "test-key-2", model: "gpt" }, { rememberKey: true }),
    ).rejects.toMatchObject({ code: "locked" });

    await reloaded.unlock(PASSPHRASE);
    expect((await locked.load())?.apiKey).toBe("test-key-1");
  });

  it("feeds the settings store once unlocked", async () => {
    await vault.create(PASSPHRASE);
    await vaultStorage({ vault, prefsKey: "prefs" }).save(
      { apiKey: "test-key-1", model: "mistral-large", providerId: "mistral" },
      { rememberKey: true },
    );
    const reloaded = createKeyVault({ dbName: "vault" });
    const store = createLlmSettingsStore({
      catalog: async () => ({}),
      storage: vaultStorage({ vault: reloaded, prefsKey: "prefs" }),
    });
    await store.load();
    expect(store.getState().draft).toMatchObject({ providerId: "mistral", apiKey: "" });
    await reloaded.unlock(PASSPHRASE);
    await store.load();
    expect(store.getState().draft).toMatchObject({ providerId: "mistral", apiKey: "test-key-1" });
  });

  it("keeps one key per provider, and clear removes the saved one only", async () => {
    await vault.create(PASSPHRASE);
    const storage = vaultStorage({ vault, prefsKey: "prefs" });
    await storage.save(
      { apiKey: "test-key-1", model: "gpt", providerId: "openai" },
      { rememberKey: true },
    );
    await storage.save(
      { apiKey: "test-key-2", model: "claude", providerId: "anthropic" },
      { rememberKey: true },
    );
    expect(await vault.list()).toEqual(["anthropic", "openai"]);
    expect(await vault.get("openai")).toBe("test-key-1");

    await storage.clear();
    expect(await vault.list()).toEqual(["openai"]);
    expect(stores.local.getItem("prefs")).toBeNull();
  });

  it("keeps a key for the session in memory and forgets it on lock", async () => {
    await vault.create(PASSPHRASE);
    const storage = vaultStorage({ vault, prefsKey: "prefs" });
    await storage.save(
      { apiKey: "test-key-1", model: "gpt", providerId: "openai" },
      { rememberKey: false },
    );
    expect(await vault.list()).toEqual([]);
    expect((await storage.load())?.apiKey).toBe("test-key-1");
    vault.lock();
    expect(await storage.load()).toBeNull();
  });

  it("saves a keyless custom endpoint while locked", async () => {
    const storage = vaultStorage({ vault, prefsKey: "prefs" });
    await storage.save(
      { apiKey: "", model: "", customEndpoint: "http://localhost:11434/v1", customModel: "llama" },
      { rememberKey: true },
    );
    expect(await storage.load()).toMatchObject({ customModel: "llama", apiKey: "" });
  });
});

describe("migrateToVault", () => {
  it("moves a key from webStorage and erases the old copy", async () => {
    const from = webStorage({ prefsKey: "prefs", apiKeyKey: "key" });
    await from.save(
      { apiKey: "test-key-1", model: "gpt", providerId: "openai", language: "fr" },
      { rememberKey: true },
    );
    await vault.create(PASSPHRASE);
    const to = vaultStorage({ vault, prefsKey: "prefs" });
    expect(await migrateToVault(from, to)).toBe(true);
    expect(await vault.get("openai")).toBe("test-key-1");
    expect(dump(stores.local) + dump(stores.session)).not.toContain("test-key-1");
    expect(stores.local.getItem("key")).toBeNull();
    expect(await to.load()).toMatchObject({
      apiKey: "test-key-1",
      model: "gpt",
      language: "fr",
      rememberKey: true,
    });
    // Nothing left to move
    expect(await migrateToVault(from, to)).toBe(false);
  });

  it("moves a key from secureStorage and erases its ciphertext and encryption key", async () => {
    const from = secureStorage({ prefsKey: "old-prefs", dbName: "old-secrets" });
    await from.save(
      { apiKey: "test-key-2", model: "claude", providerId: "anthropic" },
      { rememberKey: true },
    );
    expect(await readKv("old-secrets")).toHaveLength(2);
    await vault.create(PASSPHRASE);
    const to = vaultStorage({ vault, prefsKey: "prefs" });
    expect(await migrateToVault(from, to)).toBe(true);
    expect(await readKv("old-secrets")).toEqual([]);
    expect(stores.local.getItem("old-prefs")).toBeNull();
    expect(await to.load()).toMatchObject({ apiKey: "test-key-2", providerId: "anthropic" });
  });

  it("leaves the old copy in place while the vault is locked", async () => {
    const from = webStorage({ prefsKey: "prefs", apiKeyKey: "key" });
    await from.save({ apiKey: "test-key-1", model: "gpt" }, { rememberKey: true });
    await createKeyVault({ dbName: "vault" }).create(PASSPHRASE);
    const locked = createKeyVault({ dbName: "vault" });
    await expect(
      migrateToVault(from, vaultStorage({ vault: locked, prefsKey: "prefs" })),
    ).rejects.toMatchObject({ code: "locked" });
    expect(stores.local.getItem("key")).toBe("test-key-1");
  });

  it("keeps the old copy when IndexedDB is blocked and the vault only lives in memory", async () => {
    const from = webStorage({ prefsKey: "prefs", apiKeyKey: "key" });
    await from.save({ apiKey: "test-key-1", model: "gpt" }, { rememberKey: true });
    const g = globalThis as { indexedDB?: IDBFactory };
    g.indexedDB = undefined;
    const memoryVault = createKeyVault({ dbName: "vault" });
    await memoryVault.create(PASSPHRASE);
    expect(memoryVault.persistent).toBe(false);
    expect(
      await migrateToVault(from, vaultStorage({ vault: memoryVault, prefsKey: "prefs" })),
    ).toBe(false);
    expect(stores.local.getItem("key")).toBe("test-key-1");
    expect(await memoryVault.list()).toEqual([]);
    // After a reload the key is still there to migrate
    expect((await from.load())?.apiKey).toBe("test-key-1");
  });

  it("says that a key to remember only stays for the page in a memory vault", async () => {
    const from = webStorage({ prefsKey: "prefs", apiKeyKey: "key" });
    const settings = { apiKey: "test-key-1", model: "gpt", providerId: "openai" };
    await from.save(settings, { rememberKey: true });
    const g = globalThis as { indexedDB?: IDBFactory };
    g.indexedDB = undefined;
    const vault = createKeyVault({ dbName: "vault" });
    await vault.create(PASSPHRASE);
    const to = vaultStorage({ vault, prefsKey: "prefs" });
    expect(await to.save(settings, { rememberKey: true })).toBe(false);
    expect((await to.load())?.apiKey).toBe("test-key-1");
    // Asked for the page only: that is what it got
    expect(await to.save(settings, { rememberKey: false })).toBe(true);
    // The app's own wrapper around it: the old copy is the only one that outlives the page
    await from.save(settings, { rememberKey: true });
    expect(await migrateToVault(from, { ...to })).toBe(false);
    expect(stores.local.getItem("key")).toBe("test-key-1");
    expect((await from.load())?.apiKey).toBe("test-key-1");
  });

  it("keeps the old copy when pqbox cannot load and the vault keeps secrets for the page", async () => {
    const from = secureStorage({ prefsKey: "old-prefs", dbName: "old-secrets" });
    await from.save(
      { apiKey: "test-key-2", model: "claude", providerId: "anthropic" },
      { rememberKey: true },
    );
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
    try {
      const plainVault = createKeyVault({ dbName: "vault" });
      await plainVault.create(PASSPHRASE);
      expect(plainVault.persistent).toBe(false);
      expect(
        await migrateToVault(from, vaultStorage({ vault: plainVault, prefsKey: "prefs" })),
      ).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
    }
    expect(await readKv("old-secrets")).toHaveLength(2);
    expect(
      (await secureStorage({ prefsKey: "old-prefs", dbName: "old-secrets" }).load())?.apiKey,
    ).toBe("test-key-2");
  });

  it("keeps the old copy when the key does not read back from the vault", async () => {
    const from = webStorage({ prefsKey: "prefs", apiKeyKey: "key" });
    await from.save(
      { apiKey: "test-key-1", model: "gpt", providerId: "openai" },
      { rememberKey: false },
    );
    await vault.create(PASSPHRASE);
    // A vault whose writes do not land (another tab reset it, storage evicted…)
    const lossy: KeyVault = Object.create(vault, {
      set: { value: async () => {} },
    });
    expect(await migrateToVault(from, vaultStorage({ vault: lossy, prefsKey: "prefs" }))).toBe(
      false,
    );
    expect(stores.session.getItem("key")).toBe("test-key-1");
    // The shared preferences are `from`'s again
    expect(await from.load()).toMatchObject({ apiKey: "test-key-1", rememberKey: false });
  });

  it("reads the key back through any other target storage before clearing", async () => {
    const from = webStorage({ prefsKey: "prefs", apiKeyKey: "key" });
    await from.save({ apiKey: "test-key-1", model: "gpt" }, { rememberKey: true });
    const blackHole = {
      load: async () => null,
      save: async () => true,
      clear: async () => {},
    };
    expect(await migrateToVault(from, blackHole)).toBe(false);
    expect(stores.local.getItem("key")).toBe("test-key-1");
  });
});

describe("vaultStorage with a record of another format", () => {
  async function seedForeign() {
    await vault.create(PASSPHRASE);
    await vault.set("openai", "test-key-1");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("vault");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const future = await new Promise<Uint8Array>((resolve) => {
      const tx = db.transaction("secrets", "readwrite");
      const objects = tx.objectStore("secrets");
      const read = objects.get("openai");
      read.onsuccess = () => {
        const bytes = new Uint8Array(read.result as Uint8Array);
        bytes[0] = 3;
        objects.put(bytes, "openai");
        tx.oncomplete = () => resolve(bytes);
      };
    });
    db.close();
    return future;
  }

  it("reports it as unsupported and never overwrites or deletes it", async () => {
    await seedForeign();
    const storage = vaultStorage({ vault, prefsKey: "prefs" });
    stores.local.setItem("prefs", JSON.stringify({ model: "gpt", providerId: "openai" }));
    await expect(storage.load()).rejects.toMatchObject({ code: "unsupported" });
    await expect(vault.set("openai", "test-key-2")).rejects.toMatchObject({ code: "unsupported" });
    for (const [apiKey, rememberKey] of [
      ["test-key-2", true],
      ["test-key-2", false],
      ["", true],
    ] as const)
      await expect(
        storage.save({ apiKey, model: "gpt", providerId: "openai" }, { rememberKey }),
      ).rejects.toMatchObject({ code: "unsupported" });
    await expect(vault.get("openai")).rejects.toMatchObject({ code: "unsupported" });
    expect(await vault.list()).toEqual(["openai"]);
  });

  it("is kept by a keyless save while the vault is locked too", async () => {
    const future = await seedForeign();
    vault.lock();
    const storage = vaultStorage({ vault, prefsKey: "prefs", keyName: () => "openai" });
    const endpoint = { apiKey: "", model: "", customEndpoint: "http://localhost:1/v1" };
    await expect(storage.save(endpoint, { rememberKey: true })).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(stores.local.getItem("prefs")).toBeNull();
    await vault.unlock(PASSPHRASE);
    await expect(vault.get("openai")).rejects.toMatchObject({ code: "unsupported" });
    expect(future[0]).toBe(3);
    // A record this version reads is still replaced by "no key" while locked
    await vault.delete("openai");
    await vault.set("openai", "test-key-1");
    vault.lock();
    await expect(vault.get("openai")).rejects.toMatchObject({ code: "locked" });
    expect(await storage.save(endpoint, { rememberKey: true })).toBe(true);
    expect(await vault.list()).toEqual([]);
  });
});

describe("vaultStorage keeps a key with its own endpoint", () => {
  const A = {
    apiKey: "key-a",
    model: "",
    customEndpoint: "https://a.example/v1",
    customModel: "a",
  };
  const B = {
    apiKey: "key-b",
    model: "",
    customEndpoint: "https://b.example/v1",
    customModel: "b",
  };

  it("when the preferences or the key cannot be stored", async () => {
    await vault.create(PASSPHRASE);
    const storage = vaultStorage({ vault, prefsKey: "prefs" });
    await storage.save(A, { rememberKey: true });
    const { setItem } = stores.local;
    stores.local.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(await storage.save(B, { rememberKey: true })).toBe(false);
    stores.local.setItem = setItem;
    expect(await storage.load()).toMatchObject(B);
    expect(await vaultStorage({ vault, prefsKey: "prefs" }).load()).toMatchObject(A);

    const failing: KeyVault = Object.create(vault, {
      set: {
        value: async () => {
          throw new Error("disk");
        },
      },
    });
    await expect(
      vaultStorage({ vault: failing, prefsKey: "prefs" }).save(B, { rememberKey: true }),
    ).rejects.toThrow("disk");
    expect(await vaultStorage({ vault, prefsKey: "prefs" }).load()).toMatchObject(A);
  });

  it("when another tab saved another endpoint", async () => {
    await vault.create(PASSPHRASE);
    const first = vaultStorage({ vault, prefsKey: "prefs" });
    await first.save(A, { rememberKey: false });
    expect(await first.load()).toMatchObject(A);
    await vaultStorage({ vault, prefsKey: "prefs" }).save(
      { ...B, apiKey: "" },
      { rememberKey: false },
    );
    expect(await first.load()).toMatchObject({ ...B, apiKey: "" });
  });
});
