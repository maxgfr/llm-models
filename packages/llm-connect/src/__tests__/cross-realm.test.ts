import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import { IDBFactory } from "fake-indexeddb";
import { createKeyVault } from "../key-vault.js";
import { toBytes } from "../pqbox.js";
import { sealedStore } from "../sealed-store.js";

// jsdom with fake-indexeddb hands back bytes from another realm, which
// `instanceof Uint8Array` rejects (issue #57). fake-indexeddb clones each value
// it returns with the global structuredClone: this one moves the bytes to a
// realm of node:vm, as jsdom does.
const otherRealm = runInNewContext("({ Uint8Array })") as { Uint8Array: Uint8ArrayConstructor };
const nativeClone = globalThis.structuredClone;

function foreign(value: unknown): unknown {
  if (value instanceof Uint8Array) return otherRealm.Uint8Array.from(value);
  if (Array.isArray(value)) return value.map(foreign);
  return value;
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});
afterEach(() => {
  globalThis.structuredClone = nativeClone;
});

function readFromOtherRealm() {
  globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) =>
    foreign(nativeClone(value, options))) as typeof structuredClone;
}

describe("bytes IndexedDB returns from another realm", () => {
  it("are copied into this realm, and anything else is refused", () => {
    const bytes = otherRealm.Uint8Array.from([3, 1, 2]);
    expect(bytes instanceof Uint8Array).toBe(false);
    const copy = toBytes(bytes);
    expect(copy instanceof Uint8Array).toBe(true);
    expect([...(copy ?? [])]).toEqual([3, 1, 2]);
    const same = new Uint8Array([1]);
    expect(toBytes(same)).toBe(same);
    for (const value of [
      undefined,
      null,
      "abc",
      [3, 1, 2],
      { 0: 3, length: 1 },
      new Uint16Array(2),
    ])
      expect(toBytes(value)).toBeUndefined();
  });

  it("open a sealedStore value", async () => {
    await sealedStore({ dbName: "app" }).set("token", "test-token");
    readFromOtherRealm();
    expect(await sealedStore({ dbName: "app" }).get("token")).toBe("test-token");
    const record = await sealedStore({ dbName: "app" }).seal("other", "x");
    expect(await sealedStore({ dbName: "app" }).unseal("other", foreign(record) as never)).toBe(
      "x",
    );
  });

  it("open a key vault, its secrets and its device copy", async () => {
    const vault = createKeyVault({ dbName: "vault" });
    await vault.create("correct horse battery staple", { rememberOnDevice: true });
    await vault.set("openai", "test-key-1");
    readFromOtherRealm();
    // The device copy unlocks it on load
    const reloaded = createKeyVault({ dbName: "vault" });
    expect(await reloaded.load()).toBe("unlocked");
    expect(await reloaded.get("openai")).toBe("test-key-1");
    // And the passphrase opens the header
    await reloaded.forgetDevice();
    const locked = createKeyVault({ dbName: "vault" });
    expect(await locked.load()).toBe("locked");
    await locked.unlock("correct horse battery staple");
    expect(await locked.get("openai")).toBe("test-key-1");
  });
});
