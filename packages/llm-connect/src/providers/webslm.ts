import {
  createWebslm,
  type WebslmProvider,
  type WebslmProviderSettings,
  webslm,
} from "webslm/ai-sdk";
import { type ProviderFactory, registerProvider } from "../registry.js";

let provider: WebslmProvider = webslm;

/**
 * webslm in the page: the settings' model is a Hugging Face repository id, downloaded on first
 * use into the browser's cache. No key, URL, headers or fetch: nothing goes to a provider's API.
 * Every model created for one id shares the loaded weights.
 */
export const factory: ProviderFactory = (config) => provider(config.model);

/**
 * Register webslm under `"webslm"`. Pass webslm's provider settings (`loadOptions`: device,
 * quant, context length…) to load its models with them instead of the defaults.
 */
export function register(options?: WebslmProviderSettings): void {
  provider = options ? createWebslm(options) : webslm;
  registerProvider("webslm", factory);
}
