import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");

describe("llm-connect/sealed-store entry", () => {
  it("is exported on its own subpath", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.exports["./sealed-store"]).toEqual({
      types: "./build/sealed-store.d.ts",
      default: "./build/sealed-store.js",
    });
  });

  it("imports only pqbox, so apps using it alone bundle no AI SDK", () => {
    const imports = (file: string) => {
      const source = readFileSync(join(root, "src", file), "utf8");
      const pattern = /\bfrom\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)|\brequire\(/g;
      const found = [...source.matchAll(pattern)].map((m) => m[1] ?? m[2] ?? "require");
      return [...new Set(found)];
    };
    expect(imports("sealed-store.ts")).toEqual(["./pqbox.js"]);
    // pqbox is loaded on first use, with a dynamic import
    expect(imports("pqbox.ts")).toEqual(["pqbox"]);
  });
});
