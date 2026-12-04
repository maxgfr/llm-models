import type { WebslmProvider, WebslmProviderSettings } from "webslm/ai-sdk";
// A namespace import, read on use: a bundler that stands in for the optional peer when it is not
// installed (Vite does) has no named export to find, so an app without webslm still builds.
import * as sdk from "webslm/ai-sdk";
import { type ProviderFactory, registerProvider } from "../registry.js";

let provider: WebslmProvider | undefined;

/**
 * webslm in the page: the settings' model is a Hugging Face repository id, downloaded on first
 * use into the browser's cache. No key, URL, headers or fetch: nothing goes to a provider's API.
 * Every model created for one id shares the loaded weights.
 */
export const factory: ProviderFactory = (config) => (provider ?? sdk.webslm)(config.model);

/**
 * Register webslm under `"webslm"`. Pass webslm's provider settings (`loadOptions`: device,
 * quant, context length…) to load its models with them instead of the defaults.
 */
export function register(options?: WebslmProviderSettings): void {
  provider = options ? sdk.createWebslm(options) : undefined;
  registerProvider("webslm", factory);
}
