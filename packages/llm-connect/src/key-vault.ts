// A passphrase-protected vault of secrets (API keys of several providers…).
// Every cryptographic operation goes through pqbox, following its integration
// guide: each secret is encrypted with XChaCha20-Poly1305 under a random 256-bit
// vault key; the vault key is wrapped by a key derived from the passphrase with
// Argon2id, whose costs are constants of the format version.
//
// Stored formats (version byte VAULT_FORMAT_VERSION = 2, labels in ./pqbox.ts):
//   header  = 0x02 ‖ vault id (16) ‖ salt (16) ‖ check (32) ‖ wrap (pqbox AEAD of the vault key)
//   secret  = 0x02 ‖ pqbox AEAD of the UTF-8 secret, AAD ctx("llm-connect/v2/vault-record", id, name)
//   device  = 0x02 ‖ device key (32) ‖ pqbox AEAD of the vault key, AAD ctx("llm-connect/v2/device-wrap", id)
//   passphrase key: Argon2id(NFKC(passphrase), salt, 64 MiB, t=3, p=1) → 32 bytes, expanded by
//     HKDF-SHA256 (salt = vault id) into the wrap key ("llm-connect/v2/wrap-key", AAD of the wrap
//     ctx("llm-connect/v2/dek-wrap", id)) and the check key ("llm-connect/v2/check-key");
//   check = HMAC-SHA256(check key, ctx("llm-connect/v2/passphrase-check", id)).

import { type Argon2WorkerOption, deriveVaultKey } from "./argon2.js";

export type { Argon2WorkerOption } from "./argon2.js";

import {
  AEAD_OVERHEAD,
  ctx,
  LABELS,
  loadPqbox,
  type Pqbox,
  toBytes,
  VAULT_FORMAT_VERSION,
  versioned,
} from "./pqbox.js";

const META = "meta";
const SECRETS = "secrets";
const HEADER_ID = "vault";
const DEVICE_ID = "device";
const KEY_BYTES = 32;
const ID_BYTES = 16;
const SALT_BYTES = 16;
const CHECK_BYTES = 32;
const WRAP_BYTES = KEY_BYTES + AEAD_OVERHEAD;
const HEADER_BYTES = 1 + ID_BYTES + SALT_BYTES + CHECK_BYTES + WRAP_BYTES;
const DEVICE_BYTES = 1 + KEY_BYTES + WRAP_BYTES;
/** Format string of the vaults of llm-connect 2.11 and earlier (AES-GCM, PBKDF2), refused. */
const LEGACY_FORMAT = "llm-connect-vault/1";

type Bytes = Uint8Array;
type StoreName = typeof META | typeof SECRETS;

export type KeyVaultErrorCode =
  /** No vault was created (or it was reset). */
  | "no-vault"
  /** `create` on a vault that already exists. */
  | "exists"
  /** A secret was read or written while the vault is locked. */
  | "locked"
  | "wrong-passphrase"
  /** An empty or malformed passphrase, or an empty secret name. */
  | "invalid-input"
  /** What is stored was modified: authentication failed or the data is malformed. */
  | "tampered"
  /**
   * A stored format this version does not read (another version byte, or llm-connect 2.11's).
   * Such a record is never overwritten: `set` refuses it, `delete` or `reset` remove it.
   */
  | "unsupported"
  /** IndexedDB refused a write. */
  | "storage";

export class KeyVaultError extends Error {
  readonly code: KeyVaultErrorCode;
  constructor(code: KeyVaultErrorCode, message: string = code) {
    super(message);
    this.name = "KeyVaultError";
    this.code = code;
  }
}

/**
 * - `loading`: storage not read yet (`load()` runs on first use);
 * - `empty`: no vault on this device, `create` makes one;
 * - `locked`: a vault exists, `unlock` opens it;
 * - `unlocked`: secrets can be read and written.
 */
export type KeyVaultState = "loading" | "empty" | "locked" | "unlocked";

export interface KeyVaultOptions {
  /** IndexedDB database of the vault. */
  dbName: string;
  /** Lock after this long without use (`get`, `set`, `delete`, `list`, `touch`). Off by default. */
  autoLockMs?: number;
  /**
   * Where Argon2id runs: `"auto"` (default) in llm-connect's own Web Worker on a
   * page's main thread and inline elsewhere; a function returning a `Worker` that
   * runs llm-connect's `argon2-worker.js` (for a bundler that does not follow
   * `new URL(…, import.meta.url)`); `false` always inline. A worker that cannot
   * start or answer falls back to inline.
   */
  argon2Worker?: Argon2WorkerOption;
}

export interface UnlockOptions {
  /**
   * `true` also wraps the vault key with a random key of this device, stored next to it,
   * so the vault unlocks itself on the next load; `false` removes that copy;
   * left out, it stays as it is.
   */
  rememberOnDevice?: boolean;
}

export interface KeyVault {
  getState(): KeyVaultState;
  /** Whether secrets cannot be read: any state but `unlocked`. */
  readonly isLocked: boolean;
  /** Whether the vault lives in IndexedDB; false in memory (no IndexedDB or WebAssembly) or before `load`. */
  readonly persistent: boolean;
  /** Calls `listener` now and on every state change (the Svelte store contract); returns the unsubscribe. */
  subscribe(listener: (state: KeyVaultState) => void): () => void;
  /** Read storage once, and unlock with the device key when one is remembered. */
  load(): Promise<KeyVaultState>;
  create(passphrase: string, options?: UnlockOptions): Promise<void>;
  unlock(passphrase: string, options?: UnlockOptions): Promise<void>;
  /** Drop the vault key from memory. A remembered device copy stays: see `forgetDevice`. */
  lock(): void;
  /** Restart the auto-lock timer (user activity). */
  touch(): void;
  /** Rewrap the vault key under a new passphrase; secrets are not re-encrypted. Keeps the lock state. */
  changePassphrase(oldPassphrase: string, newPassphrase: string): Promise<void>;
  /** Whether the vault key is also wrapped by this device's key. */
  isRememberedOnDevice(): Promise<boolean>;
  /** Remove the device copy: the next load asks for the passphrase. */
  forgetDevice(): Promise<void>;
  /**
   * The secret stored under `name`, or null. Throws `locked` or `tampered`, and `unsupported` for a
   * record of another format, which shows without the key: also while locked.
   */
  get(name: string): Promise<string | null>;
  set(name: string, secret: string): Promise<void>;
  /** Also works while locked: removing a record needs no key. */
  delete(name: string): Promise<void>;
  /** Names of the stored secrets, never their values. Also works while locked: names are stored in clear. */
  list(): Promise<string[]>;
  /**
   * Delete the vault without the passphrase: the wrapped vault key, its salt,
   * the device copy and every secret. Irreversible, and the only
   * way out when the passphrase is lost. Works while locked; the state becomes `empty`.
   */
  reset(): Promise<void>;
  /** Same as `reset`. */
  destroy(): Promise<void>;
}

interface VaultHeader {
  /** 16 random bytes: bind every record and wrap to this vault. */
  id: Bytes;
  /** 16 random bytes of Argon2id, new for every passphrase. */
  salt: Bytes;
  /** HMAC-SHA256 under a key derived from the passphrase: tells a wrong passphrase from tampering. */
  check: Bytes;
  /** The vault key under the passphrase key (a pqbox XChaCha20-Poly1305 ciphertext). */
  wrap: Bytes;
}

interface Backend {
  persistent: boolean;
  get(store: StoreName, key: string): Promise<unknown>;
  put(store: StoreName, key: string, value: unknown): Promise<void>;
  /** Store a secret of the vault `id`; false, storing nothing, when it is not this vault any more. */
  putSecret(id: Bytes, name: string, value: unknown): Promise<boolean>;
  /** False when the key exists already. */
  add(store: StoreName, key: string, value: unknown): Promise<boolean>;
  delete(store: StoreName, key: string): Promise<void>;
  keys(store: StoreName): Promise<string[]>;
  clear(): Promise<void>;
}

const encoder = new TextEncoder();

function utf8(text: string): Bytes {
  return encoder.encode(text);
}

function normalizePassphrase(passphrase: string): Bytes {
  // A lone surrogate would encode as U+FFFD, so two passphrases would derive the same key
  if (typeof passphrase !== "string" || /\p{Cs}/u.test(passphrase))
    throw new KeyVaultError("invalid-input", "The passphrase is not well-formed text");
  const normalized = passphrase.normalize("NFKC");
  if (!normalized) throw new KeyVaultError("invalid-input", "The passphrase is empty");
  return utf8(normalized);
}

function checkName(name: string): void {
  if (typeof name !== "string" || !name)
    throw new KeyVaultError("invalid-input", "A secret needs a name");
}

/**
 * A stored blob of the current format, as bytes of this realm: `unsupported`
 * for any other version byte (llm-connect 2.11's objects included), `tampered`
 * when it is not a blob at all.
 */
function readBlob(value: unknown, what: string): Bytes {
  const bytes = toBytes(value);
  if (bytes) {
    if (bytes.length === 0) throw new KeyVaultError("tampered", `Empty ${what}`);
    if (bytes[0] !== VAULT_FORMAT_VERSION)
      throw new KeyVaultError("unsupported", `Unknown ${what} format version ${bytes[0]}`);
    return bytes;
  }
  if (
    value &&
    typeof value === "object" &&
    (value as { format?: unknown }).format === LEGACY_FORMAT
  )
    throw new KeyVaultError(
      "unsupported",
      `A vault of llm-connect 2.11 or earlier (${LEGACY_FORMAT})`,
    );
  if (value && typeof value === "object" && "iv" in value)
    throw new KeyVaultError("unsupported", `A ${what} of llm-connect 2.11 or earlier`);
  throw new KeyVaultError("tampered", `Malformed ${what}`);
}

function parseHeader(stored: unknown): VaultHeader {
  const value = readBlob(stored, "vault header");
  if (value.length !== HEADER_BYTES) throw new KeyVaultError("tampered", "Malformed vault header");
  const at = (start: number, length: number) => value.slice(start, start + length);
  const salt = 1 + ID_BYTES;
  const check = salt + SALT_BYTES;
  const wrap = check + CHECK_BYTES;
  return {
    id: at(1, ID_BYTES),
    salt: at(salt, SALT_BYTES),
    check: at(check, CHECK_BYTES),
    wrap: at(wrap, WRAP_BYTES),
  };
}

function encodeHeader(header: VaultHeader): Bytes {
  return versioned(VAULT_FORMAT_VERSION, header.id, header.salt, header.check, header.wrap);
}

/** The plaintext, or a `tampered` error when authentication fails. */
function open(pqbox: Pqbox, key: Bytes, sealed: Bytes, aad: Bytes): Bytes {
  try {
    return pqbox.decrypt(key, sealed, { aad });
  } catch {
    throw new KeyVaultError("tampered", "Authentication failed");
  }
}

/**
 * The wrap key and the check key of a passphrase: Argon2id with the costs of
 * the format version (never read from storage), off the page's thread when it
 * can (see `deriveVaultKey`), then HKDF-SHA256.
 */
async function passphraseKeys(
  pqbox: Pqbox,
  passphrase: string,
  salt: Bytes,
  id: Bytes,
  worker: Argon2WorkerOption,
): Promise<{ wrapKey: Bytes; checkKey: Bytes }> {
  const password = normalizePassphrase(passphrase);
  let material: Bytes | undefined;
  try {
    material = await deriveVaultKey(password, salt, { worker });
    const hkdf = (info: string) =>
      pqbox.hkdfSha256(material as Bytes, { salt: id, info: utf8(info), length: KEY_BYTES });
    return { wrapKey: hkdf(LABELS.vaultWrapKey), checkKey: hkdf(LABELS.vaultCheckKey) };
  } finally {
    password.fill(0);
    material?.fill(0);
  }
}

/** Whether a stored header is the one of the vault `id`. */
function isHeaderOf(id: Bytes, stored: unknown): boolean {
  const found = toBytes(stored)?.subarray(1, 1 + ID_BYTES);
  return found?.length === id.length && id.every((byte, i) => byte === found[i]);
}

function memoryBackend(): Backend {
  const stores: Record<StoreName, Map<string, unknown>> = { meta: new Map(), secrets: new Map() };
  return {
    persistent: false,
    get: async (store, key) => stores[store].get(key),
    put: async (store, key, value) => void stores[store].set(key, value),
    async putSecret(id, name, value) {
      if (!isHeaderOf(id, stores.meta.get(HEADER_ID))) return false;
      stores.secrets.set(name, value);
      return true;
    },
    async add(store, key, value) {
      if (stores[store].has(key)) return false;
      stores[store].set(key, value);
      return true;
    },
    delete: async (store, key) => void stores[store].delete(key),
    keys: async (store) => [...stores[store].keys()],
    async clear() {
      stores.meta.clear();
      stores.secrets.clear();
    },
  };
}

/** IndexedDB, opened for each operation (so nothing blocks another tab's upgrade), or null when unusable. */
async function indexedDbBackend(dbName: string): Promise<Backend | null> {
  function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(META);
        request.result.createObjectStore(SECRETS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function run<T>(
    stores: StoreName[],
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => IDBRequest<T> | undefined,
  ): Promise<T | undefined> {
    const db = await openDb();
    try {
      return await new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(stores, mode);
        const request = body(tx);
        tx.oncomplete = () => resolve(request?.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  try {
    if (!globalThis.indexedDB) return null;
    (await openDb()).close();
  } catch {
    // Blocked (some private modes): the vault lives in memory
    return null;
  }

  return {
    persistent: true,
    get: (store, key) => run([store], "readonly", (tx) => tx.objectStore(store).get(key)),
    async put(store, key, value) {
      await run([store], "readwrite", (tx) => tx.objectStore(store).put(value, key));
    },
    async putSecret(id, name, value) {
      let stored = false;
      // One transaction: another tab cannot replace the vault in between
      await run([META, SECRETS], "readwrite", (tx) => {
        const current = tx.objectStore(META).get(HEADER_ID);
        current.onsuccess = () => {
          if (!isHeaderOf(id, current.result)) return;
          tx.objectStore(SECRETS).put(value, name);
          stored = true;
        };
        return undefined;
      });
      return stored;
    },
    async add(store, key, value) {
      let added = false;
      await run([store], "readwrite", (tx) => {
        const objects = tx.objectStore(store);
        const existing = objects.getKey(key);
        existing.onsuccess = () => {
          if (existing.result !== undefined) return;
          objects.add(value, key);
          added = true;
        };
        return undefined;
      });
      return added;
    },
    async delete(store, key) {
      await run([store], "readwrite", (tx) => tx.objectStore(store).delete(key));
    },
    async keys(store) {
      const keys = await run([store], "readonly", (tx) => tx.objectStore(store).getAllKeys());
      return (keys ?? []).filter((key): key is string => typeof key === "string");
    },
    async clear() {
      await run([META, SECRETS], "readwrite", (tx) => {
        tx.objectStore(META).clear();
        tx.objectStore(SECRETS).clear();
        return undefined;
      });
    },
  };
}

/**
 * A vault of secrets behind a passphrase, kept in IndexedDB (`dbName`), every
 * cryptographic operation done by pqbox:
 *
 * - each secret is encrypted with XChaCha20-Poly1305 under a random 256-bit
 *   vault key, with a fresh 192-bit nonce on every write and the vault id and the
 *   secret's name in the AAD, so a record moved to another name or vault fails to
 *   decrypt;
 * - the vault key is wrapped (XChaCha20-Poly1305) by a key derived from the
 *   passphrase: Argon2id (64 MiB, 3 passes, 1 lane, a random 16-byte salt; fixed
 *   by the format version), then HKDF-SHA256, with an HMAC-SHA256 check that
 *   tells a wrong passphrase from tampering;
 * - every stored record starts with the format version byte; any other version
 *   is refused (`unsupported`);
 * - `lock()` (or `autoLockMs` without use) wipes the vault key from memory;
 * - `rememberOnDevice` adds a copy wrapped by a random device key stored next to
 *   it, so the vault unlocks itself on load: same-origin script, or a copy of the
 *   browser profile, can then open it, as with {@link secureStorage}.
 *
 * Without IndexedDB the vault lives in memory for the page; without WebAssembly
 * or a random source (pqbox cannot run) secrets are kept in memory unencrypted
 * and `lock()` forgets them.
 */
export function createKeyVault({
  dbName,
  autoLockMs,
  argon2Worker = "auto",
}: KeyVaultOptions): KeyVault {
  let state: KeyVaultState = "loading";
  let backend: Backend | null = null;
  let pqbox: Pqbox | null = null;
  /** No pqbox: plain secrets in memory, null when no vault. */
  let plain: Map<string, string> | null = null;
  let header: VaultHeader | null = null;
  let vaultKey: Bytes | null = null;
  /** Bumped by every lock: an operation started before it does not hand out plaintext. */
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<KeyVaultState> | null = null;
  const listeners = new Set<(state: KeyVaultState) => void>();

  function setState(next: KeyVaultState): void {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener(state);
  }

  function stopTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function touch(): void {
    if (!autoLockMs || state !== "unlocked") return;
    stopTimer();
    timer = setTimeout(lock, autoLockMs);
  }

  /** Wipe the vault key and stop the timer, without a state change. */
  function wipe(): void {
    generation++;
    stopTimer();
    vaultKey?.fill(0);
    vaultKey = null;
  }

  /** Keep `raw` (copied) as the vault key. */
  function keep(raw: Bytes): void {
    vaultKey?.fill(0);
    vaultKey = new Uint8Array(raw);
  }

  function lock(): void {
    wipe();
    if (!backend) {
      plain = null;
      if (state !== "loading") setState("empty");
      return;
    }
    if (state === "unlocked") setState(header ? "locked" : "empty");
  }

  async function storage<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof KeyVaultError) throw error;
      throw new KeyVaultError("storage", error instanceof Error ? error.message : "Storage failed");
    }
  }

  /** A header wrapping `raw` under `passphrase`, with a fresh salt. */
  async function sealHeader(
    pq: Pqbox,
    id: Bytes,
    raw: Bytes,
    passphrase: string,
  ): Promise<VaultHeader> {
    const salt = pq.passwordGenerateSalt();
    const { wrapKey, checkKey } = await passphraseKeys(pq, passphrase, salt, id, argon2Worker);
    try {
      return {
        id,
        salt,
        check: pq.hmacSha256(checkKey, ctx(LABELS.vaultCheck, id)),
        wrap: pq.encrypt(wrapKey, raw, { aad: ctx(LABELS.vaultDekWrap, id) }),
      };
    } finally {
      wrapKey.fill(0);
      checkKey.fill(0);
    }
  }

  /** The raw vault key of `stored`, or `wrong-passphrase` / `tampered`. */
  async function openHeader(pq: Pqbox, stored: VaultHeader, passphrase: string): Promise<Bytes> {
    const { wrapKey, checkKey } = await passphraseKeys(
      pq,
      passphrase,
      stored.salt,
      stored.id,
      argon2Worker,
    );
    try {
      if (!pq.hmacSha256Verify(checkKey, ctx(LABELS.vaultCheck, stored.id), stored.check))
        throw new KeyVaultError("wrong-passphrase", "Wrong passphrase");
      const raw = open(pq, wrapKey, stored.wrap, ctx(LABELS.vaultDekWrap, stored.id));
      if (raw.length !== KEY_BYTES) throw new KeyVaultError("tampered", "Bad vault key");
      return raw;
    } finally {
      wrapKey.fill(0);
      checkKey.fill(0);
    }
  }

  async function readHeader(): Promise<VaultHeader | null> {
    const value = await backend?.get(META, HEADER_ID);
    return value === undefined ? null : parseHeader(value);
  }

  async function rememberDevice(pq: Pqbox, raw: Bytes, id: Bytes): Promise<void> {
    if (!backend?.persistent) return;
    const key = pq.generateKey();
    const record = versioned(
      VAULT_FORMAT_VERSION,
      key,
      pq.encrypt(key, raw, { aad: ctx(LABELS.vaultDeviceWrap, id) }),
    );
    try {
      await storage(() => (backend as Backend).put(META, DEVICE_ID, record));
    } finally {
      key.fill(0);
      record.fill(0);
    }
  }

  async function forgetDevice(): Promise<void> {
    if (backend) await storage(() => (backend as Backend).delete(META, DEVICE_ID));
  }

  async function unlockWithDevice(pq: Pqbox, stored: VaultHeader): Promise<void> {
    const device = await backend?.get(META, DEVICE_ID);
    if (device === undefined) return;
    try {
      const record = readBlob(device, "device record");
      if (record.length !== DEVICE_BYTES) return;
      const key = record.slice(1, 1 + KEY_BYTES);
      try {
        const raw = open(
          pq,
          key,
          record.subarray(1 + KEY_BYTES),
          ctx(LABELS.vaultDeviceWrap, stored.id),
        );
        keep(raw);
        raw.fill(0);
      } finally {
        key.fill(0);
      }
      setState("unlocked");
      touch();
    } catch {
      // A device copy that does not open, or of another format: ask for the passphrase
    }
  }

  async function applyDeviceOption(pq: Pqbox, raw: Bytes, id: Bytes, options?: UnlockOptions) {
    if (options?.rememberOnDevice === true) await rememberDevice(pq, raw, id);
    else if (options?.rememberOnDevice === false) await forgetDevice();
  }

  function load(): Promise<KeyVaultState> {
    loading ??= (async () => {
      pqbox = await loadPqbox().catch(() => null);
      if (!pqbox) {
        setState("empty");
        return state;
      }
      backend = (await indexedDbBackend(dbName)) ?? memoryBackend();
      try {
        header = await readHeader();
      } catch {
        // Unreadable or malformed: locked, and unlock says why
        header = null;
        setState("locked");
        return state;
      }
      setState(header ? "locked" : "empty");
      if (header) await unlockWithDevice(pqbox, header).catch(() => {});
      return state;
    })();
    return loading.then(() => state);
  }

  /**
   * The vault key and header of an unlocked vault, or a `locked` error. Use the
   * key synchronously after {@link stillUnlocked}: a lock wipes it.
   */
  async function unlocked(): Promise<{ pq: Pqbox; id: Bytes; at: number }> {
    await load();
    if (state !== "unlocked" || !vaultKey || !header || !pqbox)
      throw new KeyVaultError("locked", "The vault is locked");
    return { pq: pqbox, id: header.id, at: generation };
  }

  /** The vault key, when no lock happened since `at`. */
  function stillUnlocked(at: number): Bytes {
    if (at !== generation || !vaultKey) throw new KeyVaultError("locked", "The vault was locked");
    return vaultKey;
  }

  /**
   * The record stored under `name`, or undefined. Throws `unsupported` when it is of another
   * format (a newer llm-connect), so that it is neither read as absent nor replaced.
   */
  async function readRecord(name: string): Promise<unknown> {
    const stored = await (backend as Backend).get(SECRETS, name);
    if (stored === undefined) return undefined;
    try {
      readBlob(stored, `record ${name}`);
    } catch (error) {
      if (error instanceof KeyVaultError && error.code === "unsupported") throw error;
      // Malformed or tampered: for the caller to report or replace
    }
    return stored;
  }

  /** Another tab reset the vault: its old key is worth nothing, start again from what is stored. */
  async function vaultReplaced(): Promise<void> {
    wipe();
    let next: KeyVaultState = "locked";
    try {
      header = await readHeader();
      if (!header) next = "empty";
    } catch {
      // Unreadable: locked, and unlock says why
      header = null;
    }
    setState(next);
  }

  async function reset(): Promise<void> {
    await load();
    wipe();
    if (backend) await storage(() => (backend as Backend).clear());
    header = null;
    plain = null;
    setState("empty");
  }

  return {
    getState: () => state,
    get isLocked() {
      return state !== "unlocked";
    },
    get persistent() {
      return !!backend?.persistent;
    },

    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },

    load,

    async create(passphrase, options) {
      await load();
      if (!backend || !pqbox) {
        normalizePassphrase(passphrase);
        if (plain) throw new KeyVaultError("exists", "A vault exists already");
        plain = new Map();
        setState("unlocked");
        touch();
        return;
      }
      if (state !== "empty") throw new KeyVaultError("exists", "A vault exists already");
      const pq = pqbox;
      const id = pq.generateKey().slice(0, ID_BYTES);
      const raw = pq.generateKey();
      try {
        const sealed = await sealHeader(pq, id, raw, passphrase);
        const added = await storage(() =>
          (backend as Backend).add(META, HEADER_ID, encodeHeader(sealed)),
        );
        if (!added) {
          header = await readHeader().catch(() => null);
          // Another create of this page may have won meanwhile: keep it unlocked
          if ((state as KeyVaultState) !== "unlocked") setState("locked");
          throw new KeyVaultError("exists", "A vault exists already");
        }
        // Stale records of a vault reset elsewhere would never decrypt
        for (const name of await (backend as Backend).keys(SECRETS))
          await (backend as Backend).delete(SECRETS, name);
        header = sealed;
        await applyDeviceOption(pq, raw, id, options);
        generation++;
        keep(raw);
      } finally {
        raw.fill(0);
      }
      // Ask the browser not to evict the vault under storage pressure (best effort)
      void globalThis.navigator?.storage?.persist?.().catch(() => false);
      setState("unlocked");
      touch();
    },

    async unlock(passphrase, options) {
      await load();
      if (!backend || !pqbox) {
        if (!plain) throw new KeyVaultError("no-vault", "No vault on this device");
        return;
      }
      const pq = pqbox;
      const stored = await readHeader();
      if (!stored) {
        header = null;
        setState("empty");
        throw new KeyVaultError("no-vault", "No vault on this device");
      }
      const raw = await openHeader(pq, stored, passphrase);
      try {
        await applyDeviceOption(pq, raw, stored.id, options);
        header = stored;
        generation++;
        keep(raw);
      } finally {
        raw.fill(0);
      }
      setState("unlocked");
      touch();
    },

    lock,
    touch,

    async changePassphrase(oldPassphrase, newPassphrase) {
      await load();
      if (!backend || !pqbox) {
        if (!plain) throw new KeyVaultError("no-vault", "No vault on this device");
        normalizePassphrase(newPassphrase);
        return;
      }
      const pq = pqbox;
      const stored = await readHeader();
      if (!stored) throw new KeyVaultError("no-vault", "No vault on this device");
      normalizePassphrase(newPassphrase);
      const raw = await openHeader(pq, stored, oldPassphrase);
      try {
        const next = await sealHeader(pq, stored.id, raw, newPassphrase);
        await storage(() => (backend as Backend).put(META, HEADER_ID, encodeHeader(next)));
        header = next;
        // The vault may be another one than when this page unlocked it
        if (state === "unlocked") keep(raw);
      } finally {
        raw.fill(0);
      }
      touch();
    },

    async isRememberedOnDevice() {
      await load();
      return (await backend?.get(META, DEVICE_ID)) !== undefined;
    },

    async forgetDevice() {
      await load();
      await forgetDevice();
    },

    async get(name) {
      checkName(name);
      await load();
      if (!backend) {
        if (!plain) throw new KeyVaultError("locked", "The vault is locked");
        touch();
        return plain.get(name) ?? null;
      }
      const stored = await readRecord(name);
      const { pq, id, at } = await unlocked();
      if (stored === undefined) return null;
      const record = readBlob(stored, `record ${name}`);
      if (record.length < 1 + AEAD_OVERHEAD)
        throw new KeyVaultError("tampered", `Malformed record ${name}`);
      const plainBytes = open(
        pq,
        stillUnlocked(at),
        record.subarray(1),
        ctx(LABELS.vaultRecord, id, utf8(name)),
      );
      touch();
      const secret = new TextDecoder().decode(plainBytes);
      plainBytes.fill(0);
      return secret;
    },

    async set(name, secret) {
      checkName(name);
      if (typeof secret !== "string")
        throw new KeyVaultError("invalid-input", "A secret is a string");
      await load();
      if (!backend) {
        if (!plain) throw new KeyVaultError("locked", "The vault is locked");
        plain.set(name, secret);
        touch();
        return;
      }
      const { pq, id, at } = await unlocked();
      await readRecord(name);
      const bytes = utf8(secret);
      const record = versioned(
        VAULT_FORMAT_VERSION,
        pq.encrypt(stillUnlocked(at), bytes, { aad: ctx(LABELS.vaultRecord, id, utf8(name)) }),
      );
      bytes.fill(0);
      if (!(await storage(() => (backend as Backend).putSecret(id, name, record)))) {
        await vaultReplaced();
        throw new KeyVaultError("locked", "The vault was reset or replaced in another tab");
      }
      touch();
    },

    async delete(name) {
      checkName(name);
      await load();
      if (!backend) {
        plain?.delete(name);
        return;
      }
      await storage(() => (backend as Backend).delete(SECRETS, name));
      touch();
    },

    async list() {
      await load();
      touch();
      if (!backend) return [...(plain?.keys() ?? [])].sort();
      return (await backend.keys(SECRETS)).sort();
    },

    reset,
    destroy: reset,
  };
}
