import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { isSealedRecord, sealedStore } from "../sealed-store.js";
import { secureStorage } from "../secure-storage.js";
import { installStorages } from "./memory-storage.js";

const DB = "migration-test";
const sample = "dummy-value-for-migration";
const enc = new TextEncoder();
let stores: ReturnType<typeof installStorages>;
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  stores = installStorages();
});
afterEach(() => stores.restore());

async function putLegacy(name: string, bound = true) {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, ...(bound ? { additionalData: enc.encode(name) } : {}) },
    key,
    enc.encode(sample),
  );
  const record = { ...(bound ? { v: 2 } : {}), iv, ciphertext };
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(key, "crypto-key");
      tx.objectStore("kv").put(record, name);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
  });
  return record;
}
async function stored(name: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const read = db.transaction("kv").objectStore("kv").get(name);
      read.onsuccess = () => {
        db.close();
        resolve(read.result);
      };
      read.onerror = () => reject(read.error);
    };
  });
}
describe("legacy sealed-store migration", () => {
  for (const bound of [true, false]) {
    it(`reads and migrates legacy format (name-bound: ${bound})`, async () => {
      await putLegacy("token", bound);
      expect(await sealedStore({ dbName: DB }).get("token")).toBe(sample);
      expect(isSealedRecord(await stored("token"))).toBe(true);
      expect(await sealedStore({ dbName: DB }).get("token")).toBe(sample);
      expect(await stored("crypto-key")).toBeDefined(); // still needed for other legacy copies
    });
  }
  it("does not replace an unreadable record", async () => {
    const r = await putLegacy("token");
    expect(await sealedStore({ dbName: DB }).unseal("different-name", r)).toBeNull();
    expect(isSealedRecord(await stored("token"))).toBe(false);
  });
  it("retains a legacy tab-only copy until it can save a new sealed record", async () => {
    const r = await putLegacy("api-key");
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
    stores.local.setItem("prefs", JSON.stringify({ model: "model", rememberKey: false }));
    stores.session.setItem(
      "prefs-key",
      JSON.stringify({ v: 2, iv: b64(r.iv), ciphertext: b64(new Uint8Array(r.ciphertext)) }),
    );
    expect((await secureStorage({ dbName: DB, prefsKey: "prefs" }).load())?.apiKey).toBe(sample);
    expect(atob(stores.session.getItem("prefs-key")!).charCodeAt(0)).toBe(3);
    expect((await secureStorage({ dbName: DB, prefsKey: "prefs" }).load())?.apiKey).toBe(sample);
  });
});

it("clearing the settings keeps the historical key other legacy records need", async () => {
  await putLegacy("token");
  await secureStorage({ prefsKey: "prefs", dbName: DB }).clear();
  expect(await sealedStore({ dbName: DB }).get("token")).toBe(sample);
});
