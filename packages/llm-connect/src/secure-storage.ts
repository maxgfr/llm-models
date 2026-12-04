import { type SealedRecord, sealedStore } from "./sealed-store.js";
import { isConfigured } from "./settings.js";
import {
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
  /** IndexedDB database holding the encryption key and a remembered API key. */
  dbName: string;
  /** sessionStorage key of a key kept for the tab only. Default `${prefsKey}-key`. */
  sessionKey?: string;
}

const API_KEY_ID = "api-key";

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
 */
export function secureStorage<E extends object = object>({
  prefsKey,
  dbName,
  sessionKey = `${prefsKey}-key`,
}: SecureStorageOptions): SettingsStorage<E> {
  // The key as last saved or decrypted; null until read once
  let memoryKey: string | null = null;
  const sealed = sealedStore({ dbName });

  function sessionSecret(): SealedRecord | undefined {
    const raw = readWeb("sessionStorage", sessionKey);
    if (!raw) return undefined;
    // The sealed record (version byte first) in base64; `unseal` refuses any other version
    try {
      return fromBase64(raw);
    } catch {
      return undefined;
    }
  }

  async function readKey(rememberKey: boolean): Promise<string> {
    if (!sealed.available) return "";
    // A record of another format rejects (SealedStoreError "unsupported") rather than read as absent
    const key = rememberKey
      ? await sealed.get(API_KEY_ID)
      : await sealed.unseal(API_KEY_ID, sessionSecret());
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
  async function writeKey(apiKey: string, rememberKey: boolean): Promise<boolean> {
    removeWeb("sessionStorage", sessionKey);
    if (!sealed.available) return !apiKey;
    if (!apiKey || !rememberKey) await sealed.delete(API_KEY_ID);
    if (!apiKey) return true;
    if (rememberKey) return sealed.set(API_KEY_ID, apiKey);
    try {
      const secret = await sealed.seal(API_KEY_ID, apiKey);
      return writeWeb("sessionStorage", sessionKey, toBase64(secret));
    } catch {
      // IndexedDB blocked or full: the key lasts for this page
      return false;
    }
  }

  async function loadDraft(): Promise<StoredSettings<E> | null> {
    const prefs = readPrefs<E>(prefsKey);
    if (!prefs) return null;
    if (memoryKey === null) memoryKey = await readKey(prefs.rememberKey === true);
    return { ...prefs, apiKey: memoryKey };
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
      const stored = writeWeb("localStorage", prefsKey, JSON.stringify({ ...prefs, rememberKey }));
      memoryKey = apiKey;
      return (await writeKey(apiKey, rememberKey)) && stored;
    },
    async clear() {
      memoryKey = null;
      removeWeb("localStorage", prefsKey);
      removeWeb("sessionStorage", sessionKey);
      await sealed.destroy();
    },
  };
}
