import { sealedStore } from "./sealed-store.js";
import { isConfigured, type LlmSettings } from "./settings.js";
import {
  keyTarget,
  readPrefs,
  readWeb,
  removeWeb,
  type SettingsStorage,
  type StoredSettings,
  writeWeb,
} from "./storage.js";

export interface SecureStorageOptions {
  /** localStorage key of the non-secret preferences (JSON). */
  prefsKey: string;
  /**
   * IndexedDB database holding the encryption key and a remembered API key (as `api-key`). It may
   * be the one of the app's own `sealedStore`; two `secureStorage`s need a database each.
   */
  dbName: string;
  /** sessionStorage key of a key kept for the tab only. Default `${prefsKey}-key`. */
  sessionKey?: string;
}

const API_KEY_ID = "api-key";
/** Start of a sealed record in base64 (version, header and nonce): enough to tell two apart. */
const RECORD_ID_LENGTH = 48;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Preferences in localStorage; the API key never in clear text anywhere. It is
 * encrypted with XChaCha20-Poly1305 (pqbox) under a random 256-bit key kept in
 * IndexedDB, with a fresh nonce on every save (see `sealedStore`). A remembered
 * key's ciphertext goes to IndexedDB; otherwise to sessionStorage, so it
 * survives a reload and goes away with the tab.
 *
 * Without IndexedDB or WebAssembly (some private modes, a CSP without
 * `'wasm-unsafe-eval'`), the key stays in memory for the page. Every access is
 * guarded.
 *
 * The encryption key sits in the same browser profile: code running inside the
 * page (an XSS) can read it and decrypt, and so can whoever copies the whole
 * profile. The Content-Security-Policy is what protects against the first; a
 * passphrase (`createKeyVault`) against both.
 *
 * A key stored in a format this version does not read (another version byte,
 * from a newer llm-connect) is not taken for an absent one: `load`, `loadDraft`
 * and `save` reject with a `SealedStoreError` whose code is `unsupported`, and
 * nothing overwrites or deletes it but `clear()`.
 *
 * A key is only given back with the provider or endpoint it was saved for.
 * Settings that could not be stored are kept whole for the page, and `clear()`
 * leaves the other secrets of the database alone.
 */
export function secureStorage<E extends object = object>({
  prefsKey,
  dbName,
  sessionKey = `${prefsKey}-key`,
}: SecureStorageOptions): SettingsStorage<E> {
  // Settings that could not be stored, whole: their key must not meet the preferences still stored
  let page: StoredSettings<E> | null = null;
  const sealed = sealedStore({ dbName });
  // Beside a tab-only key: which record it is about, and where its key goes. Preferences are shared
  // by every tab, this key is not: another tab may have saved another provider since.
  const targetKey = `${sessionKey}-target`;
  const targetNote = (raw: string, settings: Partial<StoredSettings<E>>) =>
    `${raw.slice(0, RECORD_ID_LENGTH)} ${keyTarget(settings)}`;

  /** Whether the tab-only key was saved for other settings; false when nothing says so (older versions). */
  function sessionKeyIsForeign(prefs: StoredSettings<E>): boolean {
    const raw = readWeb("sessionStorage", sessionKey);
    const note = readWeb("sessionStorage", targetKey);
    if (!raw || !note?.startsWith(`${raw.slice(0, RECORD_ID_LENGTH)} `)) return false;
    return note !== targetNote(raw, prefs);
  }

  function removeSessionKey(): void {
    removeWeb("sessionStorage", sessionKey);
    removeWeb("sessionStorage", targetKey);
  }

  function sessionSecret(): unknown {
    const raw = readWeb("sessionStorage", sessionKey);
    if (!raw) return undefined;
    // Historical tab-only copies were JSON with base64 fields. Preserve their exact version;
    // new copies are a versioned PQBox record encoded as base64.
    try {
      if (raw.startsWith("{")) {
        const legacy = JSON.parse(raw) as { v?: unknown; iv?: unknown; ciphertext?: unknown };
        if (typeof legacy.iv !== "string" || typeof legacy.ciphertext !== "string")
          return undefined;
        return {
          ...(legacy.v !== undefined ? { v: legacy.v } : {}),
          iv: fromBase64(legacy.iv),
          ciphertext: fromBase64(legacy.ciphertext).buffer,
        };
      }
      return fromBase64(raw);
    } catch {
      return undefined;
    }
  }

  async function readKey(rememberKey: boolean): Promise<string> {
    if (!sealed.available) return "";
    // A record of another format rejects (SealedStoreError "unsupported") rather than read as absent
    const previous = readWeb("sessionStorage", sessionKey);
    const key = rememberKey
      ? await sealed.get(API_KEY_ID)
      : await sealed.unseal(API_KEY_ID, sessionSecret());
    if (!rememberKey && key !== null && previous?.startsWith("{")) {
      try {
        const upgraded = toBase64(await sealed.seal(API_KEY_ID, key));
        // Do not replace a copy that changed across the asynchronous sealing step.
        if (readWeb("sessionStorage", sessionKey) === previous)
          writeWeb("sessionStorage", sessionKey, upgraded);
      } catch {
        // The old authenticated copy is still there; retry next load.
      }
    }
    // Tampered or undecryptable (the encryption key was cleared): ask for the key again
    return key ?? "";
  }

  /** Rejects with `unsupported` when either copy of the key is of another format, before any write. */
  async function refuseForeignKey(): Promise<void> {
    if (!sealed.available) return;
    await sealed.get(API_KEY_ID);
    await sealed.unseal(API_KEY_ID, sessionSecret());
  }

  /** Whether the key will survive a reload (no key to keep counts as kept). */
  async function writeKey(
    settings: LlmSettings & E,
    apiKey: string,
    rememberKey: boolean,
  ): Promise<boolean> {
    if (!sealed.available) return !apiKey;
    if (!apiKey) {
      await sealed.delete(API_KEY_ID);
      removeSessionKey();
      return true;
    }
    if (rememberKey) {
      const saved = await sealed.set(API_KEY_ID, apiKey);
      if (saved) removeSessionKey();
      return saved;
    }
    try {
      const secret = toBase64(await sealed.seal(API_KEY_ID, apiKey));
      const saved = writeWeb("sessionStorage", sessionKey, secret);
      if (saved) {
        writeWeb("sessionStorage", targetKey, targetNote(secret, settings));
        await sealed.delete(API_KEY_ID);
      }
      return saved;
    } catch {
      // IndexedDB blocked or full: the key lasts for this page
      return false;
    }
  }

  async function loadDraft(): Promise<StoredSettings<E> | null> {
    for (let attempt = 0; ; attempt++) {
      if (page) return { ...page };
      const raw = readWeb("localStorage", prefsKey);
      const prefs = readPrefs<E>(prefsKey);
      if (!prefs) return null;
      const remembered = prefs.rememberKey === true;
      if (!remembered && sessionKeyIsForeign(prefs)) return prefs;
      const apiKey = await readKey(remembered);
      // Saved again meanwhile (here or in another tab): this key may not be theirs
      if (!page && readWeb("localStorage", prefsKey) === raw) return { ...prefs, apiKey };
      if (attempt === 5) return prefs;
    }
  }

  return {
    loadDraft,
    async load() {
      const draft = await loadDraft();
      return isConfigured(draft) ? draft : null;
    },
    async save(settings, { rememberKey }) {
      await refuseForeignKey();
      const { apiKey, ...prefs } = settings;
      const previous = readWeb("localStorage", prefsKey);
      // Held until both halves are stored: a load in between must not pair new preferences and old key
      const held = { ...settings, rememberKey } as StoredSettings<E>;
      page = held;
      if (!writeWeb("localStorage", prefsKey, JSON.stringify({ ...prefs, rememberKey })))
        return false;
      let kept = false;
      try {
        kept = await writeKey(settings, apiKey, rememberKey);
      } catch (error) {
        // A record of another format, written meanwhile: nothing was saved
        if (page === held) page = null;
        if (previous === null) removeWeb("localStorage", prefsKey);
        else writeWeb("localStorage", prefsKey, previous);
        throw error;
      }
      // If replacement fails, preserve both the old secret and the preference that selects it.
      if (!kept && previous !== null) writeWeb("localStorage", prefsKey, previous);
      if (kept && page === held) page = null;
      return kept;
    },
    async clear() {
      page = null;
      removeWeb("localStorage", prefsKey);
      removeSessionKey();
      await sealed.forget(API_KEY_ID);
    },
  };
}
