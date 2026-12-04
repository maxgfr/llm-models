import { describe, expect, it } from "bun:test";
import { ctx, LABELS, SEALED_FORMAT_VERSION, VAULT_FORMAT_VERSION, versioned } from "../pqbox.js";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

describe("pqbox conventions", () => {
  it("encodes contexts as pqbox's integration guide does (its test vector)", () => {
    expect(hex(ctx("demo/v1/record", new TextEncoder().encode("id-42")))).toBe(
      "64656d6f2f76312f7265636f7264000000000569642d3432",
    );
    // Field boundaries are part of the bytes
    const a = ctx("x/v1/y", new Uint8Array([1, 2]), new Uint8Array([3]));
    const b = ctx("x/v1/y", new Uint8Array([1]), new Uint8Array([2, 3]));
    expect(hex(a)).not.toBe(hex(b));
  });

  it("names every label <app>/v<N>/<purpose>, with the version of its format, once each", () => {
    const labels = Object.values(LABELS);
    for (const label of labels) expect(label).toMatch(/^llm-connect\/v\d+\/[a-z0-9-]+$/);
    expect(new Set(labels).size).toBe(labels.length);
    expect(LABELS.sealedValue).toStartWith(`llm-connect/v${SEALED_FORMAT_VERSION}/`);
    for (const [name, label] of Object.entries(LABELS))
      if (name.startsWith("vault"))
        expect(label).toStartWith(`llm-connect/v${VAULT_FORMAT_VERSION}/`);
  });

  it("puts the format version byte first", () => {
    expect([...versioned(7, new Uint8Array([1, 2]), new Uint8Array([3]))]).toEqual([7, 1, 2, 3]);
  });
});
