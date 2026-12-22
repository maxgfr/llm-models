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
  /**
   * The value, or null when absent, tampered with or sealed under a key that is gone.
   * Rejects with a {@link SealedStoreError} `unsupported` when the record or the key
   * is of a format this version does not read (another version byte).
   */
  get(name: string): Promise<string | null>;
  /**
   * Whether the value was stored (false: storage full, blocked or missing). Never stored in clear.
   * Rejects with a {@link SealedStoreError} `unsupported`, writing nothing, when the
   * record under `name` or the key is of another format: it is never overwritten.
   */
  set(name: string, value: string): Promise<boolean>;
  /** Remove the value, whatever its format. */
  delete(name: string): Promise<void>;
  /**
   * Seal without storing, for a copy kept elsewhere (sessionStorage…). Throws when unavailable,
   * or a {@link SealedStoreError} `unsupported` when the stored key is of another format.
   */
  seal(name: string, value: string): Promise<SealedRecord>;
  /**
   * Open a record from `seal`; null when absent or it does not open. Rejects with a
   * {@link SealedStoreError} `unsupported` for a record or key of another format.
   */
  unseal(name: string, record: unknown): Promise<string | null>;
  /**
   * Remove the value, whatever its format, and the key with it when the database holds no other
   * value: copies made with `seal` then no longer open.
   */
  forget(name: string): Promise<void>;
  /** Remove every value and the key: whatever was sealed with it no longer opens. */
  destroy(): Promise<void>;
}

const STORE = "kv";
const DATA_KEY_ID = "data-key";
const LEGACY_KEY_ID = "crypto-key";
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

export type SealedStoreErrorCode =
  /** A stored record or key of a format this version does not read (another version byte). */
  "unsupported";

/**
 * A stored record this version cannot read, as opposed to one that is absent:
 * the app can say so (a newer version of the app wrote it) instead of asking for
 * the value again, and the store never overwrites it.
 */
export class SealedStoreError extends Error {
  readonly code: SealedStoreErrorCode;
  /** The version byte found. */
  readonly version: number;
  constructor(code: SealedStoreErrorCode, message: string, version: number) {
    super(message);
    this.name = "SealedStoreError";
    this.code = code;
    this.version = version;
  }
}

/**
 * The version byte of a stored value of another format: bytes whose first byte
 * is not {@link SEALED_FORMAT_VERSION}. Null for absent or malformed values, and
 * for the historical AES-GCM objects, which can be read and migrated.
 */
function foreignVersion(value: unknown): number | null {
  const bytes = toBytes(value);
  if (bytes && bytes.length > 0 && bytes[0] !== SEALED_FORMAT_VERSION) return bytes[0] as number;
  if (
    value &&
    typeof value === "object" &&
    "v" in value &&
    "iv" in value &&
    "ciphertext" in value
  ) {
    const version = value.v;
    if (version !== undefined && version !== 2) return typeof version === "number" ? version : 0;
  }
  return null;
}

/** Throws `unsupported` when `value` is a record or key of another format. */
function refuseForeign(value: unknown, what: string): void {
  const version = foreignVersion(value);
  if (version === null) return;
  throw new SealedStoreError("unsupported", `Unknown ${what} format version ${version}`, version);
}

/**
 * Whether `value` is a record of the current format. `get` and `unseal` refuse
 * another version byte with a {@link SealedStoreError} `unsupported`, and read
 * anything else that is not a record as null.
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

/** Read-only compatibility with llm-connect 2.x. New writes always use PQBox. */
interface LegacyRecord {
  v?: 2;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
}

function legacyRecord(value: unknown): LegacyRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { v?: unknown; iv?: unknown; ciphertext?: unknown };
  if (record.v !== undefined && record.v !== 2) return undefined;
  const iv = toBytes(record.iv);
  if (
    !iv ||
    iv.length !== 12 ||
    Object.prototype.toString.call(record.ciphertext) !== "[object ArrayBuffer]"
  )
    return undefined;
  const ciphertext = new Uint8Array(record.ciphertext as ArrayBuffer);
  if (ciphertext.length < 16) return undefined;
  return {
    ...(record.v === 2 ? { v: 2 as const } : {}),
    iv: new Uint8Array(iv),
    ciphertext: new Uint8Array(ciphertext),
  };
}

// Only compare public ciphertext bytes when upgrading a particular record.
function sameLegacy(a: LegacyRecord, b: LegacyRecord): boolean {
  return (
    a.v === b.v &&
    a.iv.length === b.iv.length &&
    a.ciphertext.length === b.ciphertext.length &&
    a.iv.every((byte, i) => byte === b.iv[i]) &&
    a.ciphertext.every((byte, i) => byte === b.ciphertext[i])
  );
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
    refuseForeign(existing, "key");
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

  async function openLegacy(name: string, record: LegacyRecord): Promise<string | null> {
    try {
      const key = await idbGet<CryptoKey>(LEGACY_KEY_ID);
      if (!key || key.algorithm.name !== "AES-GCM" || !key.usages.includes("decrypt")) return null;
      // Historical v2 records bound the name; v1 had no AAD. Never fall back between them.
      const params: AesGcmParams = {
        name: "AES-GCM",
        iv: record.iv,
        ...(record.v === 2 ? { additionalData: encoder.encode(name) } : {}),
      };
      const plaintext = new Uint8Array(await crypto.subtle.decrypt(params, key, record.ciphertext));
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
      } finally {
        plaintext.fill(0);
      }
    } catch {
      return null;
    }
  }

  async function unseal(name: string, record: unknown): Promise<string | null> {
    if (!available) return null;
    refuseForeign(record, "sealed value");
    const legacy = legacyRecord(record);
    if (legacy) return openLegacy(name, legacy);
    if (!isSealedRecord(record)) return null;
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
    } catch (error) {
      if (error instanceof SealedStoreError) throw error;
      // Tampered, copied under another name, or the key was cleared
      return null;
    }
  }

  /**
   * Write `record` under `name` unless what is there is of another format, in
   * one transaction so another tab cannot slip a record in between.
   */
  async function putUnlessForeign(name: string, record: SealedRecord): Promise<void> {
    let foreign: unknown;
    await withStore("readwrite", (s) => {
      const existing = s.get(name);
      existing.onsuccess = () => {
        try {
          if (foreignVersion(existing.result) !== null) foreign = existing.result;
          else s.put(record, name);
        } catch {
          // A synchronous quota failure in an event handler would otherwise escape
          // as an uncaught page error. Abort to reject the awaiting transaction.
          s.transaction.abort();
        }
      };
      return existing;
    });
    if (foreign !== undefined) refuseForeign(foreign, "sealed value");
  }

  return {
    available,
    seal,
    unseal,
    async get(name) {
      if (!available) return null;
      try {
        const stored = await idbGet<unknown>(name);
        const legacy = legacyRecord(stored);
        const value = await unseal(name, stored);
        if (legacy && value !== null) {
          // Encrypt first, then replace only the exact record that was read. Keep the historical
          // CryptoKey because other records (or tab-only copies) may still need it. On failure
          // leave the old record intact and retry later.
          try {
            const upgraded = await seal(name, value);
            await withStore("readwrite", (s) => {
              const current = s.get(name);
              current.onsuccess = () => {
                try {
                  const previous = legacyRecord(current.result);
                  if (previous && sameLegacy(previous, legacy)) s.put(upgraded, name);
                } catch {
                  s.transaction.abort();
                }
              };
              return current;
            });
          } catch (error) {
            if (error instanceof SealedStoreError) throw error;
            // Storage unavailable/full: the authenticated legacy value is still readable.
          }
        }
        return value;
      } catch (error) {
        if (error instanceof SealedStoreError) throw error;
        return null;
      }
    },
    async set(name, value) {
      if (!available) return false;
      try {
        const record = await seal(name, value);
        await putUnlessForeign(name, record);
        return true;
      } catch (error) {
        if (error instanceof SealedStoreError) throw error;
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
    async forget(name) {
      if (!available) return;
      try {
        // One transaction: a value another tab stores meanwhile keeps its key
        await withStore("readwrite", (s) => {
          s.delete(name);
          const left = s.getAllKeys();
          left.onsuccess = () => {
            if (left.result.every((id) => id === DATA_KEY_ID || id === LEGACY_KEY_ID)) s.clear();
          };
          return left;
        });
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
