/**
 * Secrets sealed at rest with XChaCha20-Poly1305 (pqbox) under a random 256-bit
 * key kept in IndexedDB, with a fresh 192-bit nonce on every write and the
 * secret's name bound as additional data, so a record copied under another name
 * does not open. `secureStorage` keeps its API key here; an app keeps any other
 * secret (a sync token, a TURN password, a server key) the same way, without
 * writing its own crypto.
 *
 * What it protects: a sealed copy kept outside IndexedDB (sessionStorage, an
 * export) is opaque on its own. What it does not: the key lives in the same
 * browser profile, so a copy of the whole profile holds both the key and the
 * ciphertext, and script running on the same origin can read the key and
 * decrypt. On an origin shared by several sites (the project pages of a
 * user.github.io) that includes every one of them. Only a passphrase (see
 * `createKeyVault`) protects against that.
 */
import {
  AEAD_OVERHEAD,
  canUsePqbox,
  ctx,
  LABELS,
  loadPqbox,
  SEALED_FORMAT_VERSION,
  toBytes,
  versioned,
} from "./pqbox.js";

/**
 * A sealed value as stored: the format version byte ({@link SEALED_FORMAT_VERSION}),
 * then one pqbox XChaCha20-Poly1305 ciphertext whose AAD is
 * `ctx("llm-connect/v3/sealed-value", name)`.
 */
export type SealedRecord = Uint8Array;

export interface SealedStoreOptions {
  /** IndexedDB database holding the key and the sealed values. Prefix it with the app. */
  dbName: string;
}

export interface SealedStore {
  /** Whether IndexedDB, WebAssembly and a random source are there; without them nothing is stored. */
  readonly available: boolean;
  /** The value, or null when absent, tampered with or sealed under a key that is gone. */
  get(name: string): Promise<string | null>;
  /** Whether the value was stored (false: storage full, blocked or missing). Never stored in clear. */
  set(name: string, value: string): Promise<boolean>;
  delete(name: string): Promise<void>;
  /** Seal without storing, for a copy kept elsewhere (sessionStorage…). Throws when unavailable. */
  seal(name: string, value: string): Promise<SealedRecord>;
  /** Open a record from `seal`; null when it does not open. */
  unseal(name: string, record: SealedRecord | undefined): Promise<string | null>;
  /** Remove every value and the key: whatever was sealed with it no longer opens. */
  destroy(): Promise<void>;
}

const STORE = "kv";
const DATA_KEY_ID = "data-key";
const KEY_BYTES = 32;

function hasStorage(): boolean {
  try {
    return !!globalThis.indexedDB && canUsePqbox();
  } catch {
    return false;
  }
}

/** The 32-byte key of a stored key record (the version byte, then the key), or undefined. */
function keyOf(value: unknown): Uint8Array | undefined {
  const bytes = toBytes(value);
  if (bytes?.length !== 1 + KEY_BYTES || bytes[0] !== SEALED_FORMAT_VERSION) return undefined;
  return bytes.slice(1);
}

/**
 * Whether `value` is a record of the current format. Anything else (an older
 * format, another version byte) is refused: `get` and `unseal` read it as null.
 */
export function isSealedRecord(value: unknown): value is SealedRecord {
  const bytes = toBytes(value);
  return (
    bytes !== undefined && bytes.length >= 1 + AEAD_OVERHEAD && bytes[0] === SEALED_FORMAT_VERSION
  );
}

function aad(name: string): Uint8Array {
  return ctx(LABELS.sealedValue, new TextEncoder().encode(name));
}

/** Raised by `seal` when there is no IndexedDB, WebAssembly or random source to seal with. */
export class SealedStoreUnavailable extends Error {
  constructor() {
    super("No IndexedDB or WebAssembly to seal secrets with");
    this.name = "SealedStoreUnavailable";
  }
}

export function sealedStore({ dbName }: SealedStoreOptions): SealedStore {
  const available = hasStorage();
  const encoder = new TextEncoder();

  function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function withStore<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await openDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = run(tx.objectStore(STORE));
        // Resolved on commit only: a full quota aborts the transaction after the request succeeded
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new DOMException("Aborted", "AbortError"));
      });
    } finally {
      db.close();
    }
  }

  const idbGet = <T>(id: string) =>
    withStore<T | undefined>("readonly", (s) => s.get(id) as IDBRequest<T | undefined>);

  // Read on each use, not cached: another tab may have destroyed it meanwhile.
  // Returns a copy the caller wipes.
  async function dataKey(create: boolean): Promise<Uint8Array | undefined> {
    const existing = await idbGet<unknown>(DATA_KEY_ID);
    const stored = keyOf(existing);
    if (stored) return stored;
    // A key record of another format is never replaced: its values would be lost silently
    if (existing !== undefined || !create) return undefined;
    const key = (await loadPqbox()).generateKey();
    const record = versioned(SEALED_FORMAT_VERSION, key);
    try {
      // add, not put: another tab creating its key at the same moment must not replace ours
      await withStore("readwrite", (s) => s.add(record, DATA_KEY_ID));
      return key;
    } catch (error) {
      key.fill(0);
      const winner = await idbGet<unknown>(DATA_KEY_ID).catch(() => undefined);
      const won = keyOf(winner);
      if (won) return won;
      throw error;
    } finally {
      record.fill(0);
    }
  }

  async function seal(name: string, value: string): Promise<SealedRecord> {
    if (!available) throw new SealedStoreUnavailable();
    const pqbox = await loadPqbox().catch(() => {
      throw new SealedStoreUnavailable();
    });
    const key = await dataKey(true);
    if (!key) throw new SealedStoreUnavailable();
    const plain = encoder.encode(value);
    try {
      return versioned(SEALED_FORMAT_VERSION, pqbox.encrypt(key, plain, { aad: aad(name) }));
    } finally {
      plain.fill(0);
      key.fill(0);
    }
  }

  async function unseal(name: string, record: SealedRecord | undefined): Promise<string | null> {
    if (!available || !isSealedRecord(record)) return null;
    // A copy of this realm (IndexedDB may return bytes from another one)
    const bytes = toBytes(record) as Uint8Array;
    try {
      const pqbox = await loadPqbox();
      const key = await dataKey(false);
      if (!key) return null;
      try {
        const plain = pqbox.decrypt(key, bytes.subarray(1), { aad: aad(name) });
        const value = new TextDecoder().decode(plain);
        plain.fill(0);
        return value;
      } finally {
        key.fill(0);
      }
    } catch {
      // Tampered, copied under another name, or the key was cleared
      return null;
    }
  }

  return {
    available,
    seal,
    unseal,
    async get(name) {
      if (!available) return null;
      try {
        return await unseal(name, await idbGet<SealedRecord>(name));
      } catch {
        return null;
      }
    },
    async set(name, value) {
      if (!available) return false;
      try {
        const record = await seal(name, value);
        await withStore("readwrite", (s) => s.put(record, name));
        return true;
      } catch {
        return false;
      }
    },
    async delete(name) {
      if (!available) return;
      try {
        await withStore("readwrite", (s) => s.delete(name));
      } catch {
        // Nothing to clean up
      }
    },
    async destroy() {
      if (!available) return;
      try {
        await withStore("readwrite", (s) => s.clear());
      } catch {
        // Nothing to clean up
      }
    },
  };
}
