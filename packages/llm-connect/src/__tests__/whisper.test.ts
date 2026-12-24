import { afterEach, describe, expect, it } from "bun:test";
import { WHISPER_PRESETS, whisperDownloadSize } from "../whisper.js";

const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const browser = (value: object) =>
  Object.defineProperty(globalThis, "navigator", { value, configurable: true });

afterEach(() => {
  if (real) Object.defineProperty(globalThis, "navigator", real);
});

describe("whisperDownloadSize", () => {
  it("announces the larger files WebGPU takes, and the 8-bit ones elsewhere", async () => {
    browser({});
    expect(await whisperDownloadSize("fast")).toBe(80);
    browser({ gpu: { requestAdapter: async () => ({ features: new Set() }) } });
    expect(await whisperDownloadSize("fast")).toBe(210);
    expect(await whisperDownloadSize("accurate")).toBe(1610);
  });

  it("gives every preset more to download with WebGPU", () => {
    for (const p of Object.values(WHISPER_PRESETS)) expect(p.size).toBeGreaterThan(p.wasmSize);
  });
});
