// The Web Worker that runs the vault's Argon2id derivation off the page's thread
// (pqbox docs/INTEGRATION.md: "Run the derivation off the UI thread"). It is
// started by ./argon2.ts with `new Worker(new URL("./argon2-worker.js",
// import.meta.url), { type: "module" })`, the form bundlers (Vite, webpack 5,
// Next.js, Parcel) recognise and emit as a separate chunk.
//
// Protocol: the page posts `{ password, salt }` (Uint8Arrays); the worker answers
// `{ ok: true, key }` (the 32-byte key, its buffer transferred) or `{ ok: false }`.
// The costs are the constants of the vault format (VAULT_ARGON2ID), never read
// from the message, so a page cannot ask the worker for weaker or ruinous costs.

import { passwordDeriveKey } from "pqbox";
import { toBytes, VAULT_ARGON2ID } from "./pqbox.js";

/** What a worker answers: the derived key, or a failure the page recovers from inline. */
export type Argon2WorkerReply = { ok: true; key: Uint8Array } | { ok: false };

interface WorkerScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: Argon2WorkerReply, transfer?: Transferable[]): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event) => {
  const data = (event.data ?? {}) as { password?: unknown; salt?: unknown };
  const password = toBytes(data.password);
  const salt = toBytes(data.salt);
  if (!password || !salt) {
    scope.postMessage({ ok: false });
    return;
  }
  try {
    const key = passwordDeriveKey(password, salt, VAULT_ARGON2ID);
    scope.postMessage({ ok: true, key }, [key.buffer as ArrayBuffer]);
  } catch {
    // The page derives inline instead, and reports pqbox's error itself
    scope.postMessage({ ok: false });
  } finally {
    password.fill(0);
  }
};
