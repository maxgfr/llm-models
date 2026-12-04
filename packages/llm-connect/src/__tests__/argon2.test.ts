import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { passwordDeriveKey } from "pqbox";
import { deriveVaultKey } from "../argon2.js";
import type { Argon2WorkerReply } from "../argon2-worker.js";
import { createKeyVault } from "../key-vault.js";
import { VAULT_ARGON2ID } from "../pqbox.js";

const PASSPHRASE = "correct horse battery staple";
const SALT = new Uint8Array(16).fill(7);
const PASSWORD = new TextEncoder().encode(PASSPHRASE);

/** llm-connect's real worker script, run by Bun's Web Worker. */
function realWorker(): Worker {
  return new Worker(new URL("../argon2-worker.ts", import.meta.url), { type: "module" });
}

type Behaviour = "derive" | "fail" | "error" | "silent";

/** A Worker stand-in that answers like the real one, fails, crashes or never answers. */
function fakeWorker(behaviour: Behaviour, log: { created: number; terminated: number }) {
  return () => {
    log.created++;
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onmessageerror: null as (() => void) | null,
      terminate() {
        log.terminated++;
      },
      postMessage(data: { password: Uint8Array; salt: Uint8Array }) {
        setTimeout(() => {
          if (behaviour === "silent") return;
          if (behaviour === "error") return worker.onerror?.(new Event("error"));
          const reply: Argon2WorkerReply =
            behaviour === "fail"
              ? { ok: false }
              : { ok: true, key: passwordDeriveKey(data.password, data.salt, VAULT_ARGON2ID) };
          worker.onmessage?.(new MessageEvent("message", { data: reply }));
        }, 0);
      },
    };
    return worker as unknown as Worker;
  };
}

const inline = () => passwordDeriveKey(PASSWORD, SALT, VAULT_ARGON2ID);

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

describe("deriveVaultKey", () => {
  it("derives in llm-connect's worker script the same key as inline", async () => {
    const key = await deriveVaultKey(PASSWORD, SALT, { worker: realWorker });
    expect(key).toHaveLength(32);
    expect(key).toEqual(inline());
    // The caller's buffers are copied, not transferred
    expect(PASSWORD).toHaveLength(new TextEncoder().encode(PASSPHRASE).length);
  });

  it("leaves the page's thread free while the worker derives", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      await deriveVaultKey(PASSWORD, SALT, { worker: realWorker });
    } finally {
      clearInterval(timer);
    }
    // Inline, the 64 MiB derivation holds the thread and no tick runs until it ends
    expect(ticks).toBeGreaterThan(2);
  });

  for (const behaviour of ["fail", "error", "silent"] as const) {
    it(`derives inline when the worker ${behaviour === "silent" ? "never answers" : behaviour === "fail" ? "reports a failure" : "crashes or does not load"}`, async () => {
      const log = { created: 0, terminated: 0 };
      const key = await deriveVaultKey(PASSWORD, SALT, {
        worker: fakeWorker(behaviour, log),
        timeoutMs: 50,
      });
      expect(key).toEqual(inline());
      expect(log).toEqual({ created: 1, terminated: 1 });
    });
  }

  it("derives inline when no worker can be created", async () => {
    const key = await deriveVaultKey(PASSWORD, SALT, {
      worker: () => {
        throw new Error("blocked by the Content-Security-Policy");
      },
    });
    expect(key).toEqual(inline());
  });

  it("stops the worker after one derivation, giving its memory back", async () => {
    const log = { created: 0, terminated: 0 };
    await deriveVaultKey(PASSWORD, SALT, { worker: fakeWorker("derive", log) });
    await deriveVaultKey(PASSWORD, SALT, { worker: fakeWorker("derive", log) });
    expect(log).toEqual({ created: 2, terminated: 2 });
  });

  describe("by default", () => {
    const g = globalThis as { Worker?: unknown; document?: unknown };
    const saved = { Worker: g.Worker, document: g.document };
    let urls: string[];

    beforeEach(() => {
      urls = [];
      g.Worker = class {
        constructor(url: URL, options: WorkerOptions) {
          urls.push(`${url.href} ${options.type}`);
          throw new Error("no such script in the test");
        }
      };
    });
    afterEach(() => {
      g.Worker = saved.Worker;
      g.document = saved.document;
    });

    it("runs inline outside a page (Node, Bun, inside a worker)", async () => {
      g.document = undefined;
      expect(await deriveVaultKey(PASSWORD, SALT)).toEqual(inline());
      expect(urls).toEqual([]);
    });

    it("starts llm-connect's module worker on a page's thread", async () => {
      g.document = {};
      expect(await deriveVaultKey(PASSWORD, SALT)).toEqual(inline());
      expect(urls).toHaveLength(1);
      expect(urls[0]).toMatch(/\/argon2-worker\.js module$/);
    });

    it("never starts one with argon2Worker: false", async () => {
      g.document = {};
      expect(await deriveVaultKey(PASSWORD, SALT, { worker: false })).toEqual(inline());
      expect(urls).toEqual([]);
    });
  });
});

describe("createKeyVault's argon2Worker", () => {
  it("creates, unlocks and changes the passphrase through the worker", async () => {
    const log = { created: 0, terminated: 0 };
    const vault = createKeyVault({ dbName: "vault", argon2Worker: fakeWorker("derive", log) });
    await vault.create(PASSPHRASE);
    await vault.set("openai", "test-key-1");
    vault.lock();
    await vault.unlock(PASSPHRASE);
    await vault.changePassphrase(PASSPHRASE, "a new passphrase");
    // One derivation each for create and unlock, two for changePassphrase (old, then new)
    expect(log).toEqual({ created: 4, terminated: 4 });

    // A vault sealed in the worker opens inline: the same derivation
    const reloaded = createKeyVault({ dbName: "vault", argon2Worker: false });
    await expect(reloaded.unlock(PASSPHRASE)).rejects.toMatchObject({ code: "wrong-passphrase" });
    await reloaded.unlock("a new passphrase");
    expect(await reloaded.get("openai")).toBe("test-key-1");
  });

  it("opens with llm-connect's real worker a vault created inline", async () => {
    await createKeyVault({ dbName: "vault", argon2Worker: false }).create(PASSPHRASE);
    const vault = createKeyVault({ dbName: "vault", argon2Worker: realWorker });
    await vault.unlock(PASSPHRASE);
    expect(vault.getState()).toBe("unlocked");
  });

  it("still unlocks when the worker cannot run", async () => {
    await createKeyVault({ dbName: "vault", argon2Worker: false }).create(PASSPHRASE);
    const log = { created: 0, terminated: 0 };
    const vault = createKeyVault({ dbName: "vault", argon2Worker: fakeWorker("error", log) });
    await vault.unlock(PASSPHRASE);
    expect(vault.getState()).toBe("unlocked");
    expect(log.created).toBe(1);
  });
});
