import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { encrypt, generateKey } from "pqbox";
import { ctx } from "../pqbox.js";
import {
  isSealedRecord,
  type SealedRecord,
  SealedStoreError,
  SealedStoreUnavailable,
  sealedStore,
} from "../sealed-store.js";

const SECRET = "ghp_secret-token-123";

/** Every value IndexedDB holds for a database, by key. */
function readAll(dbName: string): Promise<Map<string, unknown>> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(dbName);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const out = new Map<string, unknown>();
      if (!db.objectStoreNames.contains("kv")) {
        db.close();
        resolve(out);
        return;
      }
      const tx = db.transaction("kv", "readonly");
      const cursor = tx.objectStore("kv").openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) return;
        out.set(String(c.key), c.value);
        c.continue();
      };
      tx.oncomplete = () => {
        db.close();
        resolve(out);
      };
    };
  });
}

/** Overwrite one stored value. */
function write(dbName: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(dbName);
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

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

describe("sealedStore", () => {
  it("stores values sealed with pqbox, never in clear, with a fresh nonce each time", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    expect(await store.set("token", SECRET)).toBe(true);
    expect(await store.get("token")).toBe(SECRET);

    const first = (await readAll("app-secrets")).get("token") as SealedRecord;
    expect(isSealedRecord(first)).toBe(true);
    // The format version byte, then a pqbox ciphertext: "PQB", its version, AEAD, XChaCha20-Poly1305
    expect(first[0]).toBe(3);
    expect([...first.subarray(1, 4), first[5], first[6]]).toEqual([0x50, 0x51, 0x42, 0x31, 0x01]);
    expect(first).toHaveLength(1 + 6 + 24 + SECRET.length + 16);
    const key = (await readAll("app-secrets")).get("data-key") as Uint8Array;
    expect(key[0]).toBe(3);
    expect(key).toHaveLength(1 + 32);
    const decoder = new TextDecoder();
    for (const value of (await readAll("app-secrets")).values()) {
      const bytes = value as Uint8Array;
      expect(decoder.decode(bytes)).not.toContain(SECRET);
      expect(String.fromCharCode(...bytes)).not.toContain(SECRET);
    }
    await store.set("token", SECRET);
    const second = (await readAll("app-secrets")).get("token") as SealedRecord;
    expect([...second.subarray(7, 31)]).not.toEqual([...first.subarray(7, 31)]);
  });

  it("binds the name: a record copied under another name does not open", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    await store.set("token", SECRET);
    await write("app-secrets", "other", (await readAll("app-secrets")).get("token"));
    expect(await store.get("other")).toBeNull();
  });

  it("round-trips seal and unseal, and refuses another name", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    const record = await store.seal("token", SECRET);
    expect(await store.unseal("token", record)).toBe(SECRET);
    expect(await store.unseal("other", record)).toBeNull();
    expect(await store.unseal("token", undefined)).toBeNull();
  });

  it("does not open a value sealed under another key", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    await store.set("warm-up", "x"); // creates the key
    const aad = ctx("llm-connect/v3/sealed-value", new TextEncoder().encode("token"));
    const data = encrypt(generateKey(), new TextEncoder().encode(SECRET), { aad });
    await write("app-secrets", "token", new Uint8Array([3, ...data]));
    expect(await store.get("token")).toBeNull();
  });

  it("reads unreadable historical records as absent, and refuses any other version", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    const record = await store.seal("token", SECRET);
    // 2.11 stored { v: 2, iv, ciphertext } and before that { iv, ciphertext }
    const iv = new Uint8Array(12);
    await write("app-secrets", "token", { v: 2, iv, ciphertext: new ArrayBuffer(32) });
    expect(await store.get("token")).toBeNull();
    await write("app-secrets", "token", { iv, ciphertext: new ArrayBuffer(32) });
    expect(await store.get("token")).toBeNull();
    expect(await store.unseal("token", { iv } as never)).toBeNull();
    // The same ciphertext under another version byte is refused with a typed error, not tried
    for (const version of [0, 2, 4, 255]) {
      const other = new Uint8Array(record);
      other[0] = version;
      expect(isSealedRecord(other)).toBe(false);
      const error = await store.unseal("token", other).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SealedStoreError);
      expect(error).toMatchObject({ code: "unsupported", version });
    }
    expect(await store.unseal("token", record)).toBe(SECRET);
  });

  it("refuses a stored value of another version instead of reading it as absent, and never overwrites it", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    await store.set("token", SECRET);
    const future = new Uint8Array((await readAll("app-secrets")).get("token") as Uint8Array);
    future[0] = 4;
    await write("app-secrets", "token", future);

    await expect(store.get("token")).rejects.toMatchObject({
      name: "SealedStoreError",
      code: "unsupported",
      version: 4,
    });
    await expect(store.set("token", "another-secret")).rejects.toMatchObject({
      code: "unsupported",
    });
    expect((await readAll("app-secrets")).get("token")).toEqual(future);
    // Other names are untouched, and an explicit delete still removes it
    expect(await store.set("other", SECRET)).toBe(true);
    expect(await store.get("other")).toBe(SECRET);
    await store.delete("token");
    expect(await store.get("token")).toBeNull();
    expect(await store.set("token", SECRET)).toBe(true);
  });

  it("refuses a key record of another format and does not replace it", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    await store.set("warm-up", "x");
    const key = (await readAll("app-secrets")).get("data-key") as Uint8Array;
    const other = new Uint8Array(key);
    other[0] = 9;
    await write("app-secrets", "data-key", other);
    await expect(store.get("warm-up")).rejects.toMatchObject({ code: "unsupported", version: 9 });
    await expect(store.set("token", SECRET)).rejects.toBeInstanceOf(SealedStoreError);
    await expect(store.seal("token", SECRET)).rejects.toMatchObject({ code: "unsupported" });
    expect((await readAll("app-secrets")).get("data-key")).toEqual(other);
    expect((await readAll("app-secrets")).has("token")).toBe(false);
  });

  it("reads a tampered value, or one sealed under a destroyed key, as missing", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    await store.set("token", SECRET);
    const record = (await readAll("app-secrets")).get("token") as SealedRecord;
    for (const index of [1, 7, 31, record.length - 1]) {
      const data = new Uint8Array(record);
      data[index] = (data[index] ?? 0) ^ 1;
      await write("app-secrets", "token", data);
      expect(await store.get("token")).toBeNull();
    }
    await write("app-secrets", "token", record.subarray(0, 40));
    expect(await store.get("token")).toBeNull();
    await write("app-secrets", "token", record);
    expect(await store.get("token")).toBe(SECRET);

    const sealed = await store.seal("token", SECRET);
    await store.destroy();
    expect(await store.unseal("token", sealed)).toBeNull();
    expect((await readAll("app-secrets")).size).toBe(0);
  });

  it("deletes one value and leaves the others", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    await store.set("a", "1");
    await store.set("b", "2");
    await store.delete("a");
    expect(await store.get("a")).toBeNull();
    expect(await store.get("b")).toBe("2");
  });

  it("keeps one key when two stores of the same database start together", async () => {
    const one = sealedStore({ dbName: "app-secrets" });
    const two = sealedStore({ dbName: "app-secrets" });
    await Promise.all([one.set("a", "1"), two.set("b", "2")]);
    expect(await one.get("b")).toBe("2");
    expect(await two.get("a")).toBe("1");
  });

  it("says when nothing can be stored, and never falls back to clear text", async () => {
    const saved = globalThis.indexedDB;
    // @ts-expect-error: a browser without IndexedDB (some private modes)
    delete globalThis.indexedDB;
    try {
      const store = sealedStore({ dbName: "app-secrets" });
      expect(store.available).toBe(false);
      expect(await store.set("token", SECRET)).toBe(false);
      expect(await store.get("token")).toBeNull();
      await expect(store.seal("token", SECRET)).rejects.toBeInstanceOf(SealedStoreUnavailable);
    } finally {
      globalThis.indexedDB = saved;
    }
  });

  it("says when the write was refused (quota)", async () => {
    const store = sealedStore({ dbName: "app-secrets" });
    await store.set("token", "original");
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
    try {
      expect(await store.set("token", SECRET)).toBe(false);
      expect(await store.get("token")).toBe("original");
    } finally {
      IDBObjectStore.prototype.put = original;
    }
    expect(await store.set("token", SECRET)).toBe(true);
    expect(await store.get("token")).toBe(SECRET);
  });
});
