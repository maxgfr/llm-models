// pqbox (https://github.com/maxgfr/pqbox) does every cryptographic operation of
// llm-connect: XChaCha20-Poly1305, Argon2id, HKDF-SHA256, HMAC-SHA256 and random
// keys, following pqbox's integration guide (docs/INTEGRATION.md). Its
// WebAssembly module is embedded in the package (about 0.5 MB), so it is
// imported on first use only: an app that never stores a secret never loads it.
//
// Every label, format version and cost of llm-connect's stored formats is a
// constant of this module, so a reviewer can list them in one place.

export type Pqbox = typeof import("pqbox");

/** First byte of a `sealedStore` value and of its key record. Older formats are refused. */
export const SEALED_FORMAT_VERSION = 3;
/** First byte of every record of a key vault (header, secrets, device copy). Older formats are refused. */
export const VAULT_FORMAT_VERSION = 2;

/**
 * Labels (`<app>/v<N>/<purpose>`) of every AAD, HKDF `info` and MAC input; one
 * purpose each. Changing one is a new format version.
 */
export const LABELS = Object.freeze({
  /** AAD of a `sealedStore` value; field: the value's name. */
  sealedValue: "llm-connect/v3/sealed-value",
  /** AAD of a vault secret; fields: vault id, the secret's name. */
  vaultRecord: "llm-connect/v2/vault-record",
  /** AAD of the vault key wrapped under the passphrase key; field: vault id. */
  vaultDekWrap: "llm-connect/v2/dek-wrap",
  /** AAD of the vault key wrapped under the device key; field: vault id. */
  vaultDeviceWrap: "llm-connect/v2/device-wrap",
  /** HKDF `info` of the key that wraps the vault key, from the Argon2id output. */
  vaultWrapKey: "llm-connect/v2/wrap-key",
  /** HKDF `info` of the key of the passphrase check, from the Argon2id output. */
  vaultCheckKey: "llm-connect/v2/check-key",
  /** HMAC-SHA256 input of the passphrase check; field: vault id. */
  vaultCheck: "llm-connect/v2/passphrase-check",
} as const);

/**
 * Argon2id costs of the vault format {@link VAULT_FORMAT_VERSION}: 64 MiB, 3
 * passes, 1 lane, a 32-byte key (pqbox's defaults). Never read from stored data;
 * raising them is a new format version.
 */
export const VAULT_ARGON2ID = Object.freeze({ mCost: 65_536, tCost: 3, pCost: 1, length: 32 });

/** Bytes pqbox adds to an AEAD plaintext: 6-byte header, 24-byte XChaCha20 nonce, 16-byte tag. */
export const AEAD_OVERHEAD = 46;

/**
 * pqbox's context encoding: `UTF-8(label) ‖ 0x00 ‖ for each field: u32_be(len) ‖ field`,
 * so no two different inputs give the same bytes.
 */
export function ctx(label: string, ...fields: Uint8Array[]): Uint8Array {
  const head = new TextEncoder().encode(label);
  const out = new Uint8Array(head.length + 1 + fields.reduce((n, f) => n + 4 + f.length, 0));
  out.set(head, 0);
  const view = new DataView(out.buffer);
  let i = head.length + 1; // out[head.length] is the 0x00 separator
  for (const field of fields) {
    view.setUint32(i, field.length);
    out.set(field, i + 4);
    i += 4 + field.length;
  }
  return out;
}

/** `version ‖ parts…` as one stored blob. */
export function versioned(version: number, ...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(1 + parts.reduce((n, p) => n + p.length, 0));
  out[0] = version;
  let i = 1;
  for (const part of parts) {
    out.set(part, i);
    i += part.length;
  }
  return out;
}

/**
 * `value` as a `Uint8Array` of this realm, or undefined when it is not one.
 * IndexedDB may hand back bytes from another realm (jsdom with fake-indexeddb,
 * other polyfills), which `instanceof Uint8Array` rejects: they are recognised
 * by their tag and copied.
 */
export function toBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (Object.prototype.toString.call(value) === "[object Uint8Array]")
    return new Uint8Array(value as ArrayLike<number>);
  return undefined;
}

let loading: Promise<Pqbox> | null = null;

/** Whether this runtime can run pqbox: WebAssembly and a random source. */
export function canUsePqbox(): boolean {
  try {
    return (
      typeof WebAssembly === "object" && typeof globalThis.crypto?.getRandomValues === "function"
    );
  } catch {
    return false;
  }
}

/**
 * pqbox, imported once. Rejects where WebAssembly is missing or blocked (a
 * Content-Security-Policy without `'wasm-unsafe-eval'`); a later call retries.
 */
export function loadPqbox(): Promise<Pqbox> {
  if (!canUsePqbox())
    return Promise.reject(new Error("pqbox needs WebAssembly and crypto.getRandomValues"));
  loading ??= import("pqbox").catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}
