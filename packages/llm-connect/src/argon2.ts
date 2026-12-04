// The vault's Argon2id derivation, off the page's thread where there is one.
// pqbox runs Argon2id synchronously in WebAssembly (64 MiB, 3 passes: a fraction
// of a second to about a second), and its integration guide (docs/INTEGRATION.md)
// asks for the derivation off the UI thread. On a page's main thread it runs in a
// module Web Worker (./argon2-worker.ts), started for one derivation and stopped
// right after, so its 64 MiB of WebAssembly memory is given back. Elsewhere
// (Node, Bun, tests, inside a worker already) and whenever the worker cannot
// start or answer, it runs inline: the result is the same key.

import type { Argon2WorkerReply } from "./argon2-worker.js";
import { loadPqbox, toBytes, VAULT_ARGON2ID } from "./pqbox.js";

/**
 * Where the vault runs Argon2id:
 * - `"auto"` (default): in llm-connect's own Web Worker on a page's main thread,
 *   inline elsewhere;
 * - a function returning a `Worker` that runs `llm-connect`'s Argon2id script
 *   (for a bundler that does not follow `new URL(…, import.meta.url)`);
 * - `false`: always inline.
 */
export type Argon2WorkerOption = "auto" | false | (() => Worker);

/** Longest wait for a worker's answer before deriving inline (a worker that never started). */
export const ARGON2_WORKER_TIMEOUT_MS = 30_000;

/** Whether this is a page's main thread with Web Workers: where a long derivation freezes the UI. */
function onPageThread(): boolean {
  try {
    return typeof Worker === "function" && typeof document === "object" && document !== null;
  } catch {
    return false;
  }
}

/** llm-connect's own worker; the literal `new URL(…, import.meta.url)` is what bundlers look for. */
function bundledWorker(): Worker {
  return new Worker(new URL("./argon2-worker.js", import.meta.url), {
    type: "module",
    name: "llm-connect-argon2id",
  });
}

/** The key from a worker, or null when it could not start, failed or took too long. */
function deriveInWorker(
  create: () => Worker,
  password: Uint8Array,
  salt: Uint8Array,
  timeoutMs: number,
): Promise<Uint8Array | null> {
  let worker: Worker;
  try {
    worker = create();
  } catch {
    return Promise.resolve(null);
  }
  return new Promise<Uint8Array | null>((resolve) => {
    let done = false;
    const finish = (key: Uint8Array | null) => {
      if (done) {
        key?.fill(0);
        return;
      }
      done = true;
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try {
        worker.terminate();
      } catch {
        // Already gone
      }
      resolve(key);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    worker.onmessage = (event: MessageEvent) => {
      const reply = event.data as Argon2WorkerReply | undefined;
      const key = reply?.ok ? toBytes(reply.key) : undefined;
      finish(key && key.length === VAULT_ARGON2ID.length ? key : null);
    };
    // A script that does not load (a bundler that left the URL as is) or a crash
    worker.onerror = (event: Event) => {
      event.preventDefault?.();
      finish(null);
    };
    worker.onmessageerror = () => finish(null);
    try {
      // Copies: the caller wipes its own buffers, the worker wipes its copy of the password
      worker.postMessage({ password: new Uint8Array(password), salt: new Uint8Array(salt) });
    } catch {
      finish(null);
    }
  });
}

/**
 * Argon2id of the vault format (`VAULT_ARGON2ID`) over `password` and `salt`:
 * in a Web Worker per `worker` (see {@link Argon2WorkerOption}), inline when
 * there is none or it fails. The caller owns and wipes `password` and the key.
 */
export async function deriveVaultKey(
  password: Uint8Array,
  salt: Uint8Array,
  {
    worker = "auto",
    timeoutMs = ARGON2_WORKER_TIMEOUT_MS,
  }: { worker?: Argon2WorkerOption; timeoutMs?: number } = {},
): Promise<Uint8Array> {
  const create =
    typeof worker === "function"
      ? worker
      : worker === "auto" && onPageThread()
        ? bundledWorker
        : null;
  if (create) {
    const key = await deriveInWorker(create, password, salt, timeoutMs);
    if (key) return key;
  }
  return (await loadPqbox()).passwordDeriveKey(password, salt, VAULT_ARGON2ID);
}
