import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { createKeyVault, type KeyVaultErrorCode, type KeyVaultState } from "../key-vault.js";
import { VAULT_ARGON2ID } from "../pqbox.js";

const DB = "vault";
/** Offsets in the stored header: version, id (16), salt (16), check (32), wrap (78). */
const HEADER = { id: 1, salt: 17, check: 33, wrap: 65, length: 143 } as const;
/** Offsets in a stored secret: version, then the pqbox ciphertext (6-byte header, 24-byte nonce). */
const RECORD = { nonce: 7, body: 31 } as const;
const PASSPHRASE = "correct horse battery staple";
const SECRETS = { openai: "test-key-1", anthropic: "test-key-2", mistral: "test-key-3" };

type Records = Record<"meta" | "secrets", Map<string, unknown>>;

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Every record of the vault database, by store. */
async function readRecords(name = DB): Promise<Records> {
  const db = await openDb(name);
  const records: Records = { meta: new Map(), secrets: new Map() };
  try {
    for (const store of ["meta", "secrets"] as const) {
      if (!db.objectStoreNames.contains(store)) continue;
      await new Promise<void>((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve();
          records[store].set(String(cursor.key), cursor.value);
          cursor.continue();
        };
        request.onerror = () => reject(request.error);
      });
    }
  } finally {
    db.close();
  }
  return records;
}

async function writeRecord(store: "meta" | "secrets", key: string, value: unknown) {
  const db = await openDb(DB);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Every string a value could reveal: JSON, and its bytes as UTF-8, Latin-1 and base64. */
function texts(value: unknown, out: string[] = []): string[] {
  if (value instanceof Uint8Array) {
    out.push(new TextDecoder().decode(value));
    out.push(String.fromCharCode(...value));
    out.push(btoa(String.fromCharCode(...value)));
  } else if (value instanceof ArrayBuffer) {
    texts(new Uint8Array(value), out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      texts(item, out);
    }
  } else {
    out.push(String(value));
  }
  return out;
}

async function rejectsWith(promise: Promise<unknown>, code: KeyVaultErrorCode) {
  await expect(promise).rejects.toMatchObject({ name: "KeyVaultError", code });
}

function flip(bytes: Uint8Array, index = 0): Uint8Array {
  const copy = new Uint8Array(bytes);
  copy[index] = (copy[index] ?? 0) ^ 1;
  return copy;
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});
afterEach(() => {
  jest.useRealTimers();
});

describe("createKeyVault", () => {
  it("stores secrets that a reloaded page reads after unlocking", async () => {
    const vault = createKeyVault({ dbName: DB });
    expect(await vault.load()).toBe("empty");
    expect(vault.isLocked).toBe(true);
    await vault.create(PASSPHRASE);
    expect(vault.getState()).toBe("unlocked");
    expect(vault.persistent).toBe(true);
    await vault.set("openai", SECRETS.openai);
    expect(await vault.get("openai")).toBe(SECRETS.openai);
    expect(await vault.get("missing")).toBeNull();

    const reloaded = createKeyVault({ dbName: DB });
    expect(await reloaded.load()).toBe("locked");
    await rejectsWith(reloaded.get("openai"), "locked");
    await reloaded.unlock(PASSPHRASE);
    expect(await reloaded.get("openai")).toBe(SECRETS.openai);

    const header = (await readRecords()).meta.get("vault") as Uint8Array;
    expect(header).toBeInstanceOf(Uint8Array);
    expect(header).toHaveLength(HEADER.length);
    // The format version byte, then the id, the salt, the check and the wrapped key
    expect(header[0]).toBe(2);
    // A pqbox ciphertext: "PQB", a format version, the AEAD type, XChaCha20-Poly1305
    const wrap = header.subarray(HEADER.wrap);
    expect([...wrap.subarray(0, 3), wrap[4], wrap[5]]).toEqual([0x50, 0x51, 0x42, 0x31, 0x01]);
    const record = (await readRecords()).secrets.get("openai") as Uint8Array;
    expect(record[0]).toBe(2);
    expect(record).toHaveLength(1 + 6 + 24 + SECRETS.openai.length + 16);
  });

  it("refuses a wrong passphrase and stays locked", async () => {
    await createKeyVault({ dbName: DB }).create(PASSPHRASE);
    const vault = createKeyVault({ dbName: DB });
    await rejectsWith(vault.unlock("not the passphrase"), "wrong-passphrase");
    expect(vault.getState()).toBe("locked");
    await vault.unlock(PASSPHRASE);
    expect(vault.getState()).toBe("unlocked");
  });

  it("normalises the passphrase and refuses an empty one", async () => {
    const vault = createKeyVault({ dbName: DB });
    await rejectsWith(vault.create(""), "invalid-input");
    await rejectsWith(vault.create("a\uD800b"), "invalid-input");
    await vault.create("café");
    await rejectsWith(vault.create(PASSPHRASE), "exists");
    vault.lock();
    await vault.unlock("café");
    expect(vault.isLocked).toBe(false);
  });

  it("says when there is no vault", async () => {
    const vault = createKeyVault({ dbName: DB });
    await rejectsWith(vault.unlock(PASSPHRASE), "no-vault");
    await rejectsWith(vault.changePassphrase(PASSPHRASE, "other"), "no-vault");
    await rejectsWith(vault.get("openai"), "locked");
  });

  it("keeps several providers apart and lists names only", async () => {
    const vault = createKeyVault({ dbName: DB });
    await vault.create(PASSPHRASE);
    for (const [name, secret] of Object.entries(SECRETS)) await vault.set(name, secret);
    expect(await vault.list()).toEqual(["anthropic", "mistral", "openai"]);
    for (const [name, secret] of Object.entries(SECRETS))
      expect(await vault.get(name)).toBe(secret);
    await vault.set("openai", "test-key-4");
    expect(await vault.get("openai")).toBe("test-key-4");
    await vault.delete("mistral");
    expect(await vault.list()).toEqual(["anthropic", "openai"]);
    await rejectsWith(vault.set("", "test-key-5"), "invalid-input");
  });

  it("uses a fresh nonce for every write", async () => {
    const vault = createKeyVault({ dbName: DB });
    await vault.create(PASSPHRASE);
    await vault.set("openai", SECRETS.openai);
    const first = (await readRecords()).secrets.get("openai") as Uint8Array;
    await vault.set("openai", SECRETS.openai);
    const second = (await readRecords()).secrets.get("openai") as Uint8Array;
    expect(second.subarray(RECORD.nonce, RECORD.body)).not.toEqual(
      first.subarray(RECORD.nonce, RECORD.body),
    );
    expect(second).not.toEqual(first);
  });

  describe("detects tampering", () => {
    async function setup() {
      const vault = createKeyVault({ dbName: DB });
      await vault.create(PASSPHRASE);
      await vault.set("openai", SECRETS.openai);
      await vault.set("anthropic", SECRETS.anthropic);
      const record = (await readRecords()).secrets.get("openai") as Uint8Array;
      return { vault, record };
    }

    it("of a pqbox header, nonce, ciphertext or tag byte", async () => {
      const { vault, record } = await setup();
      for (const index of [1, 6, RECORD.nonce, RECORD.body - 1, RECORD.body, record.length - 1]) {
        await writeRecord("secrets", "openai", flip(record, index));
        await rejectsWith(vault.get("openai"), "tampered");
      }
      await writeRecord("secrets", "openai", record);
      expect(await vault.get("openai")).toBe(SECRETS.openai);
    });

    it("of the version byte: refused, not guessed", async () => {
      const { vault, record } = await setup();
      for (const version of [0, 1, 3, 255]) {
        const other = new Uint8Array(record);
        other[0] = version;
        await writeRecord("secrets", "openai", other);
        await rejectsWith(vault.get("openai"), "unsupported");
      }
    });

    it("of a truncated or malformed record", async () => {
      const { vault, record } = await setup();
      await writeRecord("secrets", "openai", record.subarray(0, record.length - 1));
      await rejectsWith(vault.get("openai"), "tampered");
      await writeRecord("secrets", "openai", record.subarray(0, 20));
      await rejectsWith(vault.get("openai"), "tampered");
      await writeRecord("secrets", "openai", new Uint8Array(0));
      await rejectsWith(vault.get("openai"), "tampered");
      await writeRecord("secrets", "openai", "not bytes");
      await rejectsWith(vault.get("openai"), "tampered");
    });

    it("of a name (a record moved to another provider)", async () => {
      const { vault, record } = await setup();
      await writeRecord("secrets", "anthropic", record);
      await rejectsWith(vault.get("anthropic"), "tampered");
      expect(await vault.get("openai")).toBe(SECRETS.openai);
    });

    it("of a record copied from another vault", async () => {
      const { record } = await setup();
      await createKeyVault({ dbName: DB }).reset();
      const other = createKeyVault({ dbName: DB });
      await other.create(PASSPHRASE);
      await writeRecord("secrets", "openai", record);
      await rejectsWith(other.get("openai"), "tampered");
    });

    it("of the wrapped vault key", async () => {
      await setup();
      const header = (await readRecords()).meta.get("vault") as Uint8Array;
      await writeRecord("meta", "vault", flip(header, HEADER.wrap + 40));
      await rejectsWith(createKeyVault({ dbName: DB }).unlock(PASSPHRASE), "tampered");
    });

    it("of the salt, the vault id or the check: read as a wrong passphrase", async () => {
      await setup();
      const header = (await readRecords()).meta.get("vault") as Uint8Array;
      for (const index of [HEADER.id, HEADER.salt, HEADER.check, HEADER.wrap - 1]) {
        await writeRecord("meta", "vault", flip(header, index));
        await rejectsWith(createKeyVault({ dbName: DB }).unlock(PASSPHRASE), "wrong-passphrase");
      }
      await writeRecord("meta", "vault", header);
      await createKeyVault({ dbName: DB }).unlock(PASSPHRASE);
    });

    it("of the header's version byte or length", async () => {
      await setup();
      const header = (await readRecords()).meta.get("vault") as Uint8Array;
      for (const version of [1, 3, 9]) {
        const other = new Uint8Array(header);
        other[0] = version;
        await writeRecord("meta", "vault", other);
        await rejectsWith(createKeyVault({ dbName: DB }).unlock(PASSPHRASE), "unsupported");
      }
      await writeRecord("meta", "vault", header.subarray(0, HEADER.length - 1));
      await rejectsWith(createKeyVault({ dbName: DB }).unlock(PASSPHRASE), "tampered");
      // No room for Argon2id costs: they are constants of the format version
      const longer = new Uint8Array(HEADER.length + 12);
      longer.set(header);
      await writeRecord("meta", "vault", longer);
      await rejectsWith(createKeyVault({ dbName: DB }).unlock(PASSPHRASE), "tampered");
    });
  });

  it("wipes the vault key on lock, even for a read in flight", async () => {
    const vault = createKeyVault({ dbName: DB });
    const states: KeyVaultState[] = [];
    vault.subscribe((state) => states.push(state));
    await vault.create(PASSPHRASE);
    await vault.set("openai", SECRETS.openai);

    const inFlight = vault.get("openai");
    vault.lock();
    await rejectsWith(inFlight, "locked");
    expect(vault.isLocked).toBe(true);
    await rejectsWith(vault.get("openai"), "locked");
    await rejectsWith(vault.set("openai", SECRETS.openai), "locked");
    // Names are stored in clear and deleting needs no key
    expect(await vault.list()).toEqual(["openai"]);
    expect(states).toEqual(["loading", "empty", "unlocked", "locked"]);

    await vault.unlock(PASSPHRASE);
    expect(await vault.get("openai")).toBe(SECRETS.openai);
  });

  it("changes the passphrase by rewrapping the vault key only", async () => {
    const vault = createKeyVault({ dbName: DB });
    await vault.create(PASSPHRASE);
    await vault.set("openai", SECRETS.openai);
    const before = await readRecords();
    vault.lock();

    await rejectsWith(vault.changePassphrase("not the passphrase", "new one"), "wrong-passphrase");
    await rejectsWith(vault.changePassphrase(PASSPHRASE, ""), "invalid-input");
    await vault.changePassphrase(PASSPHRASE, "a new passphrase");
    expect(vault.isLocked).toBe(true);

    const after = await readRecords();
    expect(after.secrets.get("openai")).toEqual(before.secrets.get("openai"));
    const oldHeader = before.meta.get("vault") as Uint8Array;
    const newHeader = after.meta.get("vault") as Uint8Array;
    // Same vault id, a fresh salt
    expect(newHeader.subarray(HEADER.id, HEADER.salt)).toEqual(
      oldHeader.subarray(HEADER.id, HEADER.salt),
    );
    expect(newHeader.subarray(HEADER.salt, HEADER.check)).not.toEqual(
      oldHeader.subarray(HEADER.salt, HEADER.check),
    );

    const reloaded = createKeyVault({ dbName: DB });
    await rejectsWith(reloaded.unlock(PASSPHRASE), "wrong-passphrase");
    await reloaded.unlock("a new passphrase");
    expect(await reloaded.get("openai")).toBe(SECRETS.openai);
  });

  it("unlocks itself on this device when remembered", async () => {
    const vault = createKeyVault({ dbName: DB });
    await vault.create(PASSPHRASE, { rememberOnDevice: true });
    await vault.set("openai", SECRETS.openai);
    expect(await vault.isRememberedOnDevice()).toBe(true);
    // Version byte, the 32-byte device key, the wrapped vault key
    const device = (await readRecords()).meta.get("device") as Uint8Array;
    expect(device[0]).toBe(2);
    expect(device).toHaveLength(1 + 32 + 6 + 24 + 32 + 16);

    const reloaded = createKeyVault({ dbName: DB });
    expect(await reloaded.load()).toBe("unlocked");
    expect(await reloaded.get("openai")).toBe(SECRETS.openai);
    // An explicit lock holds for the page
    reloaded.lock();
    expect(await reloaded.load()).toBe("locked");

    // Changing the passphrase keeps the device copy
    await reloaded.changePassphrase(PASSPHRASE, "a new passphrase");
    expect(await createKeyVault({ dbName: DB }).load()).toBe("unlocked");

    await reloaded.forgetDevice();
    expect(await createKeyVault({ dbName: DB }).load()).toBe("locked");

    // Turned on, then off, from unlock
    await createKeyVault({ dbName: DB }).unlock("a new passphrase", { rememberOnDevice: true });
    expect(await createKeyVault({ dbName: DB }).load()).toBe("unlocked");
    await createKeyVault({ dbName: DB }).unlock("a new passphrase", { rememberOnDevice: false });
    expect(await createKeyVault({ dbName: DB }).isRememberedOnDevice()).toBe(false);
    expect(await createKeyVault({ dbName: DB }).load()).toBe("locked");
  });

  it("asks for the passphrase when the device copy does not open", async () => {
    await createKeyVault({ dbName: DB }).create(PASSPHRASE, { rememberOnDevice: true });
    const device = (await readRecords()).meta.get("device") as Uint8Array;
    // The version byte, the device key, the wrapped key
    for (const index of [0, 1, 40, device.length - 1]) {
      await writeRecord("meta", "device", flip(device, index));
      expect(await createKeyVault({ dbName: DB }).load()).toBe("locked");
    }
    await writeRecord("meta", "device", device.subarray(0, 50));
    expect(await createKeyVault({ dbName: DB }).load()).toBe("locked");
    await writeRecord("meta", "device", device);
    expect(await createKeyVault({ dbName: DB }).load()).toBe("unlocked");
  });

  it("locks after autoLockMs without use", async () => {
    jest.useFakeTimers();
    const vault = createKeyVault({ dbName: DB, autoLockMs: 60_000 });
    await vault.create(PASSPHRASE);
    await vault.set("openai", SECRETS.openai);

    jest.advanceTimersByTime(59_999);
    expect(vault.getState()).toBe("unlocked");
    // Any use restarts the timer
    expect(await vault.get("openai")).toBe(SECRETS.openai);
    jest.advanceTimersByTime(59_999);
    expect(vault.getState()).toBe("unlocked");
    vault.touch();
    jest.advanceTimersByTime(59_999);
    expect(vault.getState()).toBe("unlocked");
    jest.advanceTimersByTime(1);
    expect(vault.getState()).toBe("locked");
    await rejectsWith(vault.get("openai"), "locked");

    // No timer while locked, a new one after unlocking
    jest.advanceTimersByTime(120_000);
    await vault.unlock(PASSPHRASE);
    jest.advanceTimersByTime(60_000);
    expect(vault.getState()).toBe("locked");
  });

  it("never locks on its own without autoLockMs", async () => {
    jest.useFakeTimers();
    const vault = createKeyVault({ dbName: DB });
    await vault.create(PASSPHRASE);
    jest.advanceTimersByTime(24 * 3_600_000);
    expect(vault.getState()).toBe("unlocked");
  });

  it("derives the passphrase key with pqbox's Argon2id defaults, fixed by the format", () => {
    expect(VAULT_ARGON2ID).toEqual({ mCost: 65_536, tCost: 3, pCost: 1, length: 32 });
    expect(Object.isFrozen(VAULT_ARGON2ID)).toBe(true);
  });

  describe("data of llm-connect 2.11 and earlier (AES-GCM, PBKDF2)", () => {
    /** A vault header as llm-connect 2.11 stored it. */
    const legacyHeader = () => ({
      format: "llm-connect-vault/1",
      id: "0123456789abcdef0123456789abcdef",
      kdf: { id: "pbkdf2-sha256", params: { iterations: 600_000 }, salt: new Uint8Array(16) },
      wrap: { iv: new Uint8Array(12), ciphertext: new Uint8Array(48) },
      check: new Uint8Array(32),
    });

    it("refuses an old vault with an explicit error, and lets it be reset", async () => {
      // The database and its stores, as 2.11 created them
      await createKeyVault({ dbName: DB }).load();
      await writeRecord("meta", "vault", legacyHeader());
      await writeRecord("secrets", "openai", {
        iv: new Uint8Array(12),
        ciphertext: new Uint8Array(40),
      });
      const vault = createKeyVault({ dbName: DB });
      expect(await vault.load()).toBe("locked");
      await rejectsWith(vault.unlock(PASSPHRASE), "unsupported");
      await rejectsWith(vault.changePassphrase(PASSPHRASE, "other"), "unsupported");
      expect(vault.getState()).toBe("locked");
      await vault.reset();
      await vault.create(PASSPHRASE);
      expect(await vault.list()).toEqual([]);
    });

    it("refuses an old record in a new vault", async () => {
      const vault = createKeyVault({ dbName: DB });
      await vault.create(PASSPHRASE);
      await writeRecord("secrets", "openai", {
        iv: new Uint8Array(12),
        ciphertext: new Uint8Array(40),
      });
      await rejectsWith(vault.get("openai"), "unsupported");
    });

    it("ignores an old device copy and asks for the passphrase", async () => {
      await createKeyVault({ dbName: DB }).create(PASSPHRASE, { rememberOnDevice: true });
      await writeRecord("meta", "device", {
        key: new Uint8Array(32),
        wrap: { iv: new Uint8Array(12), ciphertext: new Uint8Array(48) },
      });
      const vault = createKeyVault({ dbName: DB });
      expect(await vault.load()).toBe("locked");
      await vault.unlock(PASSPHRASE);
      expect(vault.getState()).toBe("unlocked");
    });
  });

  it("stores no secret or passphrase in clear", async () => {
    const vault = createKeyVault({ dbName: DB });
    await vault.create(PASSPHRASE, { rememberOnDevice: true });
    for (const [name, secret] of Object.entries(SECRETS)) await vault.set(name, secret);
    const records = await readRecords();
    const all = [...records.meta.values(), ...records.secrets.values()].flatMap((value) =>
      texts(value),
    );
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [...Object.values(SECRETS), PASSPHRASE])
      expect(all.some((text) => text.includes(secret))).toBe(false);
  });

  it("keeps the vault in memory without IndexedDB", async () => {
    const g = globalThis as { indexedDB?: IDBFactory };
    g.indexedDB = undefined;
    const vault = createKeyVault({ dbName: DB });
    await vault.create(PASSPHRASE, { rememberOnDevice: true });
    expect(vault.persistent).toBe(false);
    await vault.set("openai", SECRETS.openai);
    vault.lock();
    await rejectsWith(vault.unlock("not the passphrase"), "wrong-passphrase");
    await vault.unlock(PASSPHRASE);
    expect(await vault.get("openai")).toBe(SECRETS.openai);
    expect(await vault.isRememberedOnDevice()).toBe(false);
    // A reload loses it
    expect(await createKeyVault({ dbName: DB }).load()).toBe("empty");
  });

  it("keeps secrets in memory, unencrypted, without a random source for pqbox", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
    try {
      const vault = createKeyVault({ dbName: DB });
      expect(await vault.load()).toBe("empty");
      await vault.create(PASSPHRASE);
      await vault.set("openai", SECRETS.openai);
      expect(await vault.get("openai")).toBe(SECRETS.openai);
      expect(await vault.list()).toEqual(["openai"]);
      // Nothing to unlock from: locking forgets them
      vault.lock();
      expect(vault.getState()).toBe("empty");
      await rejectsWith(vault.get("openai"), "locked");
      await rejectsWith(vault.unlock(PASSPHRASE), "no-vault");
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
    }
    expect((await readRecords()).meta.size).toBe(0);
  });

  describe("reset", () => {
    async function seed() {
      const vault = createKeyVault({ dbName: DB });
      await vault.create(PASSPHRASE, { rememberOnDevice: true });
      for (const [name, secret] of Object.entries(SECRETS)) await vault.set(name, secret);
      return vault;
    }

    async function writeOther() {
      const request = indexedDB.open("other-db", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("kv");
      const db = await new Promise<IDBDatabase>((resolve) => {
        request.onsuccess = () => resolve(request.result);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction("kv", "readwrite");
        tx.objectStore("kv").put("kept", "item");
        tx.oncomplete = () => resolve();
      });
      db.close();
    }

    async function readOther(): Promise<unknown> {
      const db = await openDb("other-db");
      const value = await new Promise((resolve) => {
        const request = db.transaction("kv").objectStore("kv").get("item");
        request.onsuccess = () => resolve(request.result);
      });
      db.close();
      return value;
    }

    it("deletes everything while locked, without the passphrase", async () => {
      await seed();
      await writeOther();
      await createKeyVault({ dbName: DB }).forgetDevice();
      const vault = createKeyVault({ dbName: DB });
      const states: KeyVaultState[] = [];
      vault.subscribe((state) => states.push(state));
      expect(await vault.load()).toBe("locked");

      await vault.reset();
      expect(vault.getState()).toBe("empty");
      expect(states).toEqual(["loading", "locked", "empty"]);
      const records = await readRecords();
      expect(records.meta.size + records.secrets.size).toBe(0);
      expect(await readOther()).toBe("kept");
      expect(await createKeyVault({ dbName: DB }).load()).toBe("empty");
    });

    it("deletes everything while unlocked and wipes memory", async () => {
      const vault = await seed();
      await vault.destroy();
      expect(vault.getState()).toBe("empty");
      await rejectsWith(vault.get("openai"), "locked");
      expect(await vault.list()).toEqual([]);
      const records = await readRecords();
      expect(records.meta.size + records.secrets.size).toBe(0);
    });

    it("lets a new vault be created afterwards", async () => {
      const vault = await seed();
      await vault.reset();
      await vault.create("another passphrase");
      expect(await vault.list()).toEqual([]);
      expect(await vault.get("openai")).toBeNull();
      await vault.set("openai", "test-key-6");
      const reloaded = createKeyVault({ dbName: DB });
      expect(await reloaded.load()).toBe("locked");
      await rejectsWith(reloaded.unlock(PASSPHRASE), "wrong-passphrase");
      await reloaded.unlock("another passphrase");
      expect(await reloaded.get("openai")).toBe("test-key-6");
    });

    it("in another tab, stops this one from writing under the old vault key", async () => {
      const stale = createKeyVault({ dbName: DB });
      await stale.create(PASSPHRASE);
      const other = createKeyVault({ dbName: DB });
      await other.load();
      await other.reset();
      // Reset only: nothing to write to
      await expect(stale.set("openai", "lost")).rejects.toMatchObject({ code: "locked" });
      expect(stale.getState()).toBe("empty");
      expect(await other.list()).toEqual([]);

      await stale.create(PASSPHRASE);
      await other.load();
      await other.reset();
      await other.create("another passphrase");
      await other.set("openai", "test-key-1");
      // Replaced: the new vault could not read a record of the old one
      await expect(stale.set("openai", "test-key-2")).rejects.toMatchObject({ code: "locked" });
      expect(stale.getState()).toBe("locked");
      expect(await other.get("openai")).toBe("test-key-1");
      await stale.unlock("another passphrase");
      await stale.set("openai", "test-key-3");
      expect(await other.get("openai")).toBe("test-key-3");
    });

    it("works on a vault whose header is unreadable", async () => {
      await seed();
      await writeRecord("meta", "vault", new Uint8Array([2, 1, 2, 3]));
      const vault = createKeyVault({ dbName: DB });
      expect(await vault.load()).toBe("locked");
      await rejectsWith(vault.unlock(PASSPHRASE), "tampered");
      await vault.reset();
      await vault.create(PASSPHRASE);
      expect(vault.getState()).toBe("unlocked");
    });
  });
});
