import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { sealedStore } from "../sealed-store.js";
import { secureStorage } from "../secure-storage.js";
import { FullStorage, installStorages } from "./memory-storage.js";

const KEY = "sk-ant-secret-123";
const options = { prefsKey: "prefs", dbName: "secrets" };
let stores: ReturnType<typeof installStorages>;

/** Everything IndexedDB holds for the test database. */
function readSecrets(): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("secrets");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("kv")) {
        db.close();
        resolve([]);
        return;
      }
      const request = db.transaction("kv", "readonly").objectStore("kv").getAll();
      request.onsuccess = () => {
        db.close();
        resolve(request.result as unknown[]);
      };
      request.onerror = () => reject(request.error);
    };
  });
}

/** Every value of a Web Storage, joined. */
function dump(storage: Storage): string {
  let text = "";
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i) ?? "";
    text += `${key}=${storage.getItem(key)}\n`;
  }
  return text;
}

/** The key record of the sealed store: the version byte, then 32 bytes. */
function isDataKey(value: unknown): boolean {
  return value instanceof Uint8Array && value.length === 33;
}

/** Whether the key appears in clear anywhere: Web Storage, or IndexedDB values and bytes. */
async function leaks(): Promise<boolean> {
  if (dump(stores.local).includes(KEY) || dump(stores.session).includes(KEY)) return true;
  const decoder = new TextDecoder();
  for (const value of await readSecrets()) {
    if (JSON.stringify(value).includes(KEY)) return true;
    if (value instanceof Uint8Array && decoder.decode(value).includes(KEY)) return true;
  }
  return false;
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  stores = installStorages();
});
afterEach(() => stores.restore());

describe("secureStorage", () => {
  it("encrypts a remembered key into IndexedDB with XChaCha20-Poly1305 (pqbox)", async () => {
    await secureStorage(options).save(
      { apiKey: KEY, model: "claude", providerId: "anthropic", language: "fr" },
      { rememberKey: true },
    );
    expect(await leaks()).toBe(false);
    expect(stores.session.length).toBe(0);
    expect(JSON.parse(stores.local.getItem("prefs") ?? "")).toEqual({
      model: "claude",
      providerId: "anthropic",
      language: "fr",
      rememberKey: true,
    });
    const secrets = await readSecrets();
    expect(secrets.filter(isDataKey)).toHaveLength(1);
    const record = secrets.find((value) => !isDataKey(value)) as Uint8Array;
    // The format version byte, then a pqbox ciphertext ("PQB", AEAD, XChaCha20-Poly1305)
    expect(record[0]).toBe(3);
    expect([...record.subarray(1, 4), record[5], record[6]]).toEqual([
      0x50, 0x51, 0x42, 0x31, 0x01,
    ]);

    // A reload: a new instance decrypts it
    expect(await secureStorage(options).load()).toEqual({
      apiKey: KEY,
      model: "claude",
      providerId: "anthropic",
      language: "fr",
      rememberKey: true,
    });
  });

  it("keeps a key for the tab encrypted in sessionStorage", async () => {
    await secureStorage(options).save({ apiKey: KEY, model: "m" }, { rememberKey: false });
    expect(await leaks()).toBe(false);
    // The sealed record in base64: version byte 3 first
    expect(atob(stores.session.getItem("prefs-key") ?? "").charCodeAt(0)).toBe(3);
    expect((await readSecrets()).filter((value) => !isDataKey(value))).toEqual([]);

    // Reloading the tab keeps it
    expect((await secureStorage(options).load())?.apiKey).toBe(KEY);
    // Closing the tab loses it
    stores.session.clear();
    const reopened = secureStorage(options);
    expect(await reopened.load()).toBeNull();
    expect(await reopened.loadDraft?.()).toMatchObject({ apiKey: "", model: "m" });
  });

  it("uses a fresh nonce on every save", async () => {
    const storage = secureStorage(options);
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: false });
    const first = stores.session.getItem("prefs-key");
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: false });
    expect(stores.session.getItem("prefs-key")).not.toBe(first);
  });

  it("moves the key when remembering is turned on or off", async () => {
    const storage = secureStorage(options);
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true });
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: false });
    expect((await readSecrets()).some((value) => !isDataKey(value))).toBe(false);
    expect(stores.session.getItem("prefs-key")).not.toBeNull();
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true });
    expect(stores.session.getItem("prefs-key")).toBeNull();
    expect((await secureStorage(options).load())?.apiKey).toBe(KEY);
  });

  it("counts a keyless custom endpoint with a model as configured", async () => {
    await secureStorage(options).save(
      {
        apiKey: "",
        model: "",
        customEndpoint: "http://localhost:11434/v1",
        customModel: "llama3.2",
      },
      { rememberKey: false },
    );
    expect(await secureStorage(options).load()).toMatchObject({
      apiKey: "",
      customEndpoint: "http://localhost:11434/v1",
      customModel: "llama3.2",
    });
  });

  it("clears the preferences, the ciphertext and the encryption key", async () => {
    const storage = secureStorage(options);
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true });
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: false });
    await storage.clear();
    expect(stores.local.length + stores.session.length).toBe(0);
    expect(await readSecrets()).toEqual([]);
    expect(await storage.loadDraft?.()).toBeNull();
  });

  it("asks for the key again when the ciphertext cannot be decrypted", async () => {
    await secureStorage(options).save({ apiKey: KEY, model: "m" }, { rememberKey: false });
    const bytes = Uint8Array.from(atob(stores.session.getItem("prefs-key") ?? ""), (c) =>
      c.charCodeAt(0),
    );
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    stores.session.setItem("prefs-key", btoa(String.fromCharCode(...bytes)));
    expect(await secureStorage(options).loadDraft?.()).toMatchObject({ apiKey: "" });
    // The malformed historical JSON record cannot be read
    stores.session.setItem("prefs-key", JSON.stringify({ v: 2, iv: "AAAA", ciphertext: "AAAA" }));
    expect(await secureStorage(options).loadDraft?.()).toMatchObject({ apiKey: "" });
  });

  describe("a key of another format (another version byte)", () => {
    async function rememberedRecord(): Promise<Uint8Array> {
      const stored = await readSecrets();
      const record = stored.find(
        (value) => value instanceof Uint8Array && value.length > 33,
      ) as Uint8Array;
      expect(record).toBeDefined();
      return record;
    }

    function overwrite(key: string, value: unknown): Promise<void> {
      return new Promise((resolve, reject) => {
        const open = indexedDB.open("secrets");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("kv", "readwrite");
          tx.objectStore("kv").put(value, key);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    }

    it("is reported as unsupported, not as absent, and a save never overwrites it", async () => {
      await secureStorage(options).save({ apiKey: KEY, model: "m" }, { rememberKey: true });
      const future = new Uint8Array(await rememberedRecord());
      future[0] = 7;
      await overwrite("api-key", future);

      const storage = secureStorage(options);
      await expect(storage.loadDraft?.()).rejects.toMatchObject({
        name: "SealedStoreError",
        code: "unsupported",
      });
      await expect(storage.load()).rejects.toMatchObject({ code: "unsupported" });
      for (const rememberKey of [true, false]) {
        await expect(
          storage.save({ apiKey: "another-key", model: "m" }, { rememberKey }),
        ).rejects.toMatchObject({ code: "unsupported" });
        await expect(
          storage.save({ apiKey: "", model: "m" }, { rememberKey }),
        ).rejects.toMatchObject({ code: "unsupported" });
      }
      expect(await readSecrets()).toContainEqual(future);
      expect(stores.session.getItem("prefs-key")).toBeNull();

      // clear() is the explicit way out
      await storage.clear();
      expect(await readSecrets()).toEqual([]);
      expect(await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true })).toBe(true);
      expect((await secureStorage(options).load())?.apiKey).toBe(KEY);
    });

    it("in sessionStorage is reported as unsupported and kept", async () => {
      await secureStorage(options).save({ apiKey: KEY, model: "m" }, { rememberKey: false });
      const bytes = Uint8Array.from(atob(stores.session.getItem("prefs-key") ?? ""), (c) =>
        c.charCodeAt(0),
      );
      bytes[0] = 2;
      const foreign = btoa(String.fromCharCode(...bytes));
      stores.session.setItem("prefs-key", foreign);
      const storage = secureStorage(options);
      await expect(storage.loadDraft?.()).rejects.toMatchObject({ code: "unsupported" });
      await expect(
        storage.save({ apiKey: "another-key", model: "m" }, { rememberKey: false }),
      ).rejects.toMatchObject({ code: "unsupported" });
      expect(stores.session.getItem("prefs-key")).toBe(foreign);
    });
  });

  it("keeps the key in memory without IndexedDB", async () => {
    const g = globalThis as { indexedDB?: IDBFactory };
    g.indexedDB = undefined;
    const storage = secureStorage(options);
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true });
    expect(dump(stores.local) + dump(stores.session)).not.toContain(KEY);
    expect((await storage.load())?.apiKey).toBe(KEY);
    expect(await secureStorage(options).load()).toBeNull();
    await storage.clear();
    expect(await storage.loadDraft?.()).toBeNull();
  });

  it("says whether the settings were stored: a full storage keeps them for the page only", async () => {
    const storage = secureStorage(options);
    expect(await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: false })).toBe(true);
    expect(await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true })).toBe(true);

    globalThis.localStorage = new FullStorage();
    expect(await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true })).toBe(false);

    globalThis.localStorage = new FullStorage();
    globalThis.sessionStorage = new FullStorage();
    expect(await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: false })).toBe(false);
  });
});

describe("secureStorage keeps a key with its own settings", () => {
  const A = { apiKey: "", model: "", customEndpoint: "https://a.example/v1", customModel: "a" };
  const B = { apiKey: KEY, model: "", customEndpoint: "https://b.example/v1", customModel: "b" };
  const pair = (loaded: { customEndpoint?: string; apiKey?: string } | null | undefined) => [
    loaded?.customEndpoint,
    loaded?.apiKey,
  ];

  it("when the key cannot be stored: the page keeps the new pair, a reload the old one", async () => {
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = undefined;
    const storage = secureStorage(options);
    expect(await storage.save(A, { rememberKey: false })).toBe(true);
    expect(await storage.save(B, { rememberKey: false })).toBe(false);
    expect(pair(await storage.load())).toEqual([B.customEndpoint, KEY]);
    expect(pair(await secureStorage(options).load())).toEqual([A.customEndpoint, ""]);
    // The next save that works takes over
    expect(await storage.save(A, { rememberKey: false })).toBe(true);
    expect(pair(await storage.load())).toEqual([A.customEndpoint, ""]);
  });

  it("when the preferences cannot be stored", async () => {
    const storage = secureStorage(options);
    await storage.save({ ...A, apiKey: "key-of-a" }, { rememberKey: true });
    const { setItem } = stores.local;
    stores.local.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(await storage.save(B, { rememberKey: true })).toBe(false);
    stores.local.setItem = setItem;
    expect(pair(await storage.load())).toEqual([B.customEndpoint, KEY]);
    expect(pair(await secureStorage(options).load())).toEqual([A.customEndpoint, "key-of-a"]);
  });

  it("when another tab saved other settings", async () => {
    // Remembered keys: both tabs read the same database
    const first = secureStorage(options);
    await first.save({ ...A, apiKey: "key-of-a" }, { rememberKey: true });
    expect(pair(await first.load())).toEqual([A.customEndpoint, "key-of-a"]);
    await secureStorage(options).save(B, { rememberKey: true });
    expect(pair(await first.load())).toEqual([B.customEndpoint, KEY]);

    // Tab-only keys: the second tab has its own sessionStorage
    await first.save({ ...A, apiKey: "key-of-a" }, { rememberKey: false });
    const tab = globalThis.sessionStorage;
    const other = installStorages();
    globalThis.localStorage = stores.local;
    await secureStorage(options).save(B, { rememberKey: false });
    other.restore();
    globalThis.localStorage = stores.local;
    globalThis.sessionStorage = tab;
    expect(pair(await first.load())).toEqual([B.customEndpoint, ""]);
    expect(pair(await secureStorage(options).load())).toEqual([B.customEndpoint, ""]);
  });

  it("while a save is running", async () => {
    const storage = secureStorage(options);
    await storage.save({ ...A, apiKey: "key-of-a" }, { rememberKey: true });
    const saving = storage.save(B, { rememberKey: true });
    const seen = new Set<string>();
    let done = false;
    void saving.then(() => {
      done = true;
    });
    while (!done) {
      seen.add(pair(await storage.load()).join(" "));
      // Let the save progress: a load answered from memory never leaves the microtask queue
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    for (const loaded of seen)
      expect([`${A.customEndpoint} key-of-a`, `${B.customEndpoint} ${KEY}`]).toContain(loaded);
  });

  it("reads a tab-only key stored before keys were tied to their settings", async () => {
    await secureStorage(options).save(B, { rememberKey: false });
    stores.session.removeItem("prefs-key-target");
    expect(stores.session.length).toBe(1);
    expect(pair(await secureStorage(options).load())).toEqual([B.customEndpoint, KEY]);
    // Nor is a note left by another version's save believed
    stores.session.setItem("prefs-key-target", "another-record endpoint https://a.example/v1");
    expect(pair(await secureStorage(options).load())).toEqual([B.customEndpoint, KEY]);
  });
});

describe("secureStorage in a database shared with the app's own secrets", () => {
  it("clears its key only, then the encryption key once nothing else needs it", async () => {
    const storage = secureStorage(options);
    const secrets = sealedStore({ dbName: options.dbName });
    await storage.save({ apiKey: KEY, model: "m" }, { rememberKey: true });
    await secrets.set("github-token", "token");
    await storage.clear();
    expect(await secrets.get("github-token")).toBe("token");
    expect(await secrets.get("api-key")).toBeNull();
    expect(await readSecrets()).toHaveLength(2);

    await secrets.delete("github-token");
    await storage.clear();
    expect(await readSecrets()).toEqual([]);
  });
});
