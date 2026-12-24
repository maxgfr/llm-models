import { type KeyVault, KeyVaultError } from "./key-vault.js";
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

export interface VaultStorageOptions {
  /** The vault holding the API keys (see `createKeyVault`). */
  vault: KeyVault;
  /** localStorage key of the non-secret preferences (JSON). */
  prefsKey: string;
  /** Name of the settings' key in the vault. Default: the provider id, or "custom" for a custom endpoint. */
  keyName?: (settings: Partial<LlmSettings>) => string;
}

/** The vault and key naming behind each `vaultStorage`, so `migrateToVault` can check where a key landed. */
const vaultOf = new WeakMap<
  object,
  { vault: KeyVault; keyName: (settings: Partial<LlmSettings>) => string }
>();

function isUnsupported(error: unknown): boolean {
  return error instanceof KeyVaultError && error.code === "unsupported";
}

/** The provider id, or "custom" for a custom endpoint; "openai" when neither is set. */
export function defaultKeyName(settings: Partial<LlmSettings>): string {
  if (settings.customEndpoint) return "custom";
  return settings.providerId || "openai";
}

/**
 * Settings whose API key lives in a {@link KeyVault}, under the provider's
 * name (`keyName`), so each provider keeps its own key. Preferences, without
 * the key, go to localStorage as with {@link secureStorage}.
 *
 * While the vault is locked the key reads as empty (`load()` gives null for a
 * provider, `loadDraft()` the preferences), and saving a key throws a
 * `KeyVaultError` with the code `locked`: unlock first. A key saved with
 * `rememberKey: false` stays in memory for the page and is forgotten on lock.
 * A key stored in a format this version does not read rejects with the code
 * `unsupported`, on load and on save (also while locked), and is never
 * overwritten or deleted by a save. A save that fails leaves the previous
 * preferences and key as they were.
 */
export function vaultStorage<E extends object = object>({
  vault,
  prefsKey,
  keyName = defaultKeyName,
}: VaultStorageOptions): SettingsStorage<E> {
  /**
   * Settings whose key lasts for the page, dropped when the vault locks: saved with `rememberKey:
   * false`, or whose preferences could not be stored (`stored` false).
   */
  let page: { settings: StoredSettings<E>; stored: boolean } | null = null;
  vault.subscribe((state) => {
    if (state !== "unlocked") page = null;
  });

  async function readKey(prefs: StoredSettings<E>): Promise<string> {
    // One name covers every custom endpoint: only the one this key was saved for gets it
    if (page && keyTarget(page.settings) === keyTarget(prefs)) return page.settings.apiKey;
    const name = keyName(prefs);
    await vault.load();
    if (vault.isLocked) return "";
    try {
      return (await vault.get(name)) ?? "";
    } catch (error) {
      // Another format: say so rather than ask for a key that would replace it
      if (isUnsupported(error)) throw error;
      // Tampered or locked meanwhile: ask for the key again
      return "";
    }
  }

  async function loadDraft(): Promise<StoredSettings<E> | null> {
    if (page && !page.stored) return { ...page.settings };
    const prefs = readPrefs<E>(prefsKey);
    if (!prefs) return null;
    return { ...prefs, apiKey: await readKey(prefs) };
  }

  const storage: SettingsStorage<E> = {
    loadDraft,
    async load() {
      const draft = await loadDraft();
      return isConfigured(draft) ? draft : null;
    },
    async save(settings, { rememberKey }) {
      const { apiKey, ...prefs } = settings;
      const name = keyName(settings);
      await vault.load();
      if (apiKey && vault.isLocked) throw new KeyVaultError("locked", "Unlock the vault first");
      // A record of another format is neither replaced nor deleted; the vault tells even while locked
      await vault.get(name).catch((error: unknown) => {
        if (isUnsupported(error)) throw error;
        return null;
      });
      const held = { ...settings, rememberKey } as StoredSettings<E>;
      const previous = readWeb("localStorage", prefsKey);
      // Preferences first: were they to fail after the key, the old endpoint would get the new key
      if (!writeWeb("localStorage", prefsKey, JSON.stringify({ ...prefs, rememberKey }))) {
        page = { settings: held, stored: false };
        return false;
      }
      try {
        if (apiKey && rememberKey) await vault.set(name, apiKey);
        else await vault.delete(name);
      } catch (error) {
        if (previous === null) removeWeb("localStorage", prefsKey);
        else writeWeb("localStorage", prefsKey, previous);
        throw error;
      }
      page = apiKey && !rememberKey ? { settings: held, stored: true } : null;
      // A key to remember that the vault only holds for the page is gone at the next reload
      return !(apiKey && rememberKey) || vault.persistent;
    },
    async clear() {
      const prefs = readPrefs<E>(prefsKey);
      page = null;
      removeWeb("localStorage", prefsKey);
      if (!prefs) return;
      const name = keyName(prefs);
      try {
        await vault.delete(name);
      } catch {
        // Nothing to clean up
      }
    },
  };
  vaultOf.set(storage, { vault, keyName });
  return storage;
}

/**
 * Whether `to` holds `apiKey` where it survives a reload: for a `vaultStorage`,
 * a vault kept in IndexedDB (`vault.persistent`) that gives the key back when
 * read from it; for any other storage, the key read back through it.
 */
async function storedDurably<E extends object>(
  to: SettingsStorage<E>,
  settings: LlmSettings & E,
): Promise<boolean> {
  const backing = vaultOf.get(to);
  try {
    if (backing) {
      // In memory (IndexedDB blocked) or unencrypted for the page (no WebAssembly): gone at reload
      if (!backing.vault.persistent) return false;
      return (await backing.vault.get(backing.keyName(settings))) === settings.apiKey;
    }
    const read = await (to.loadDraft ?? to.load)();
    return read?.apiKey === settings.apiKey;
  } catch {
    return false;
  }
}

/**
 * Move saved settings from another storage (`secureStorage`, `webStorage`…) to
 * a vault-backed one: the key goes into the vault (`to` must be unlocked), is
 * read back from it, then `from` is cleared, which erases its copy of the key,
 * and the preferences are written again through `to` (both may share a
 * `prefsKey`). Resolves to whether a key moved. The old copy is left in place
 * when there is no key, when `to` could not store the preferences (storage
 * full), and when the vault only lives for the page (`vault.persistent` false:
 * IndexedDB blocked, or no WebAssembly for pqbox), since clearing it then would
 * lose the key at the next reload.
 */
export async function migrateToVault<E extends object = object>(
  from: SettingsStorage<E>,
  to: SettingsStorage<E>,
): Promise<boolean> {
  const saved = await (from.loadDraft ?? from.load)();
  if (!saved?.apiKey) return false;
  const { rememberKey: _remembered, ...rest } = saved;
  const settings = rest as LlmSettings & E;
  const backing = vaultOf.get(to);
  if (backing) {
    await backing.vault.load();
    // A vault that only lives for the page: nothing to move the key to
    if (!backing.vault.persistent) return false;
  }
  // Stored first, so a locked vault or a failed write leaves the old copy in place
  const stored = await to.save(settings, { rememberKey: true });
  // Cleared only once the key is read back from storage that outlives the page
  if (stored === false || !(await storedDurably(to, settings))) {
    // `to` may share `from`'s prefsKey: put `from`'s own preferences back
    await from.save(settings, { rememberKey: saved.rememberKey === true });
    return false;
  }
  await from.clear();
  await to.save(settings, { rememberKey: true });
  return true;
}
