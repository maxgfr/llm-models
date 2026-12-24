# llm-connect

Let the users of a web app bring their own LLM: pick a provider and a model from a catalog, paste
a key (or point at Ollama / LM Studio, or run a small model in the page with webslm), test the
connection, save, then call the model through the [AI SDK](https://ai-sdk.dev) straight from the
browser.

- **Framework-free core**: provider registry, `createModel` / `loadModel`, `testConnection`, and
  a settings store you can drive from any UI. `llm-connect/react` binds it to React; Svelte reads it
  as a store.
- **Five providers built in**: OpenAI, Anthropic (and Anthropic-compatible APIs), Google, Mistral,
  and every provider of the generic `@ai-sdk/openai-compatible` SDK (DeepSeek, Z.ai, Groq…).
  Each SDK loads only when used.
- **Models in the page, no key**: [webslm](https://github.com/maxgfr/webslm) as a provider: a
  small model (SmolLM2, Qwen3, LFM2…) downloaded once from Hugging Face into the browser's cache,
  then run on WebGPU or WebAssembly. Its connection test is the download, with progress.
- **The catalog comes from [llm-models](https://github.com/maxgfr/llm-models/tree/main/packages/llm-models)**, built live in the browser
  (`liveCatalog`) with a static `models.json` as fallback, and a recommended model per provider.
- **The key is not stored in clear text**: `secureStorage` encrypts it with XChaCha20-Poly1305
  under a key kept in the same browser storage (see [what that stops](#storage)),
  `createKeyVault` keeps the keys of several providers behind a passphrase (key derived with
  Argon2id), all through [pqbox](https://github.com/maxgfr/pqbox), and a custom endpoint must be
  https (plain http only on this machine).
- **Each provider's request rules**: reasoning effort per provider and model, what each model
  accepts (sampling, prefill, tools, web search), Claude's adaptive thinking, stateless OpenAI
  Responses calls, headers that pass a browser's CORS preflight, and errors classified without
  the key.
- **Video**: `startVideo` / `checkVideo` (`llm-connect/video`) render with any video model
  [llm-models](https://github.com/maxgfr/llm-models/tree/main/packages/llm-models) lists, at
  OpenRouter, the Vercel AI Gateway, fal.ai, Google (Veo), xAI or Replicate, as jobs a server stores
  and checks later from any process.
- **Images**: `generateImages` (`llm-connect/image`) with the image models of OpenRouter, the
  Vercel AI Gateway, fal.ai, OpenAI, Google (Gemini), xAI or Replicate, as bytes with their media
  type and the cost when the provider reports it.
- **Speech**: `generateSpeechAudio` (`llm-connect/speech`) speaks a text with the speech models of
  the AI Gateway, fal.ai, OpenAI, Google (Gemini TTS) or ElevenLabs; `listVoices` gives the voices.
- **Speech to text**: `transcribe` with the provider's own transcription model (OpenAI, Gemini,
  Mistral, Groq), or on the device with NVIDIA Parakeet or Canary (`llm-connect/nemo`) or Whisper
  (`llm-connect/whisper`), all in one shape and timed to the word.

## Install

```bash
npm install llm-connect llm-models ai @ai-sdk/openai @ai-sdk/anthropic @ai-sdk/google @ai-sdk/mistral @ai-sdk/openai-compatible
```

For images, speech or video, add the SDKs of the providers you call (see [Images](#images),
[Speech](#speech) and [Video](#video)).

`ai` (v7), the `@ai-sdk/*` packages (v4) and `@ai-sdk/openai-compatible` (v3) are optional peers:
install the ones your users can pick. Add `webslm` to offer [models that run in the
page](#models-in-the-page-webslm).
`react` (18+) is only needed for `llm-connect/react`.

The store builds the catalog in the browser when settings open (see
[The catalog](#the-catalog)). Write the fallback at build time:

```bash
npx llm-models catalog --npm callable --require openai,anthropic,google,mistral --out public/models.json
```

## Call a model

```ts
import { generateText } from "ai";
import { loadModel } from "llm-connect";

const model = await loadModel(settings); // imports @ai-sdk/anthropic on first use
const { text } = await generateText({ model, prompt: "Hello" });
```

`settings` is what the store saves (`LlmSettings`):

| Field | |
|-------|-|
| `apiKey`, `model` | The key and the catalog model id |
| `providerId`, `providerName`, `providerNpm`, `providerApi` | The catalog provider: its SDK package and base URL |
| `customEndpoint`, `customModel` | An OpenAI-compatible server (Ollama, LM Studio, `webslm serve`, vLLM…); wins over the provider |
| `headers` | Extra request headers |
| `language` | Code of the language answers are written in (`"fr"`) |

Both take options as a second argument:

| Option | Default | |
|--------|---------|-|
| `fetch` | `globalThis.fetch` | The fetch every request of the model goes through: route them through your own wrapper (logging, a proxy, a network policy) |
| `strictHeaders` | `false` | Send only the headers the provider's API defines (plus `content-type` and `accept`); the settings' `headers` are dropped |

`createModel(settings)` does the same synchronously, for providers you registered yourself:

```ts
import { createModel, registerProvider, fromSDK } from "llm-connect";
import { register as registerAnthropic } from "llm-connect/providers/anthropic";
import { createOpenAI } from "@ai-sdk/openai";

registerAnthropic(); // or "llm-connect/providers/all" for the five
registerProvider("openai", fromSDK(createOpenAI));
registerProvider("my-llm", (config) => myLanguageModel(config.apiKey, config.model));
```

The registry is shared by every copy of llm-connect loaded in the page, so a library and the app
that resolve different installs still see the same providers.

What the built-in providers take care of:

- A custom endpoint goes through the OpenAI SDK with Chat Completions; the official OpenAI URL
  keeps the Responses API.
- Every request goes through `guardedFetch`, which removes the `user-agent` header the AI SDK adds
  (no provider's CORS preflight allows it, and Firefox sends it).
- Anthropic's own API gets the `anthropic-dangerous-direct-browser-access` header. An
  Anthropic-compatible provider (MiniMax…) gets its own base URL, so its key never goes to
  Anthropic, and not that header, which its preflight does not allow. Its base URL works with
  or without the trailing `/v1` (`anthropicBaseUrl`): gateways document it without, for
  Anthropic's own clients, as Z.ai does with `https://api.z.ai/api/anthropic`.
- A gateway that answers an error with HTTP 200 and a JSON body (Z.ai:
  `{"code":500,"msg":"404 NOT_FOUND","success":false}`) gets the status the body stands for
  (`maskedErrorStatus`), so the call fails with the provider's message instead of a parse error
  or a stream that ends without a finish.
- The generic SDK refuses a provider without URL, asks for the usage chunk at the end of a stream
  (`stream_options.include_usage`), and turns structured output (`json_schema`) into
  `json_object` plus the schema in a system message, for APIs such as GLM.

`guardedFetch(kind, { fetch, strictHeaders })` is exported for providers you register yourself:
pass it as their `fetch`.

## Models in the page: webslm

[webslm](https://github.com/maxgfr/webslm) runs small language models in the browser, straight from
their Hugging Face checkpoints: no server, no key, nothing sent to a provider. llm-connect offers it
as the provider `webslm` ("webslm (in this browser)"), next to the catalog's.

```bash
npm install llm-connect llm-models ai webslm
```

```ts
const store = createLlmSettingsStore({
  catalog: liveCatalog({ fallbackUrl: "/models.json" }),
  storage: secureStorage({ prefsKey: "my-app-ai", dbName: "my-app-secrets" }),
  webslm: true, // the provider "webslm", listed after the recommended ones
});

store.selectProvider("webslm"); // webslm's recommended model (SmolLM2 360M)
await store.searchWebslm("qwen"); // add Hugging Face models webslm runs to the list
await store.test(); // downloads and loads the model: state.loadProgress follows it
await store.save(); // no key needed
```

- **Models**: webslm's curated list (`CURATED_MODELS`: name, download size, `reasoning` for the
  models that think first), then whatever `searchWebslm(query)` finds on Hugging Face: supported
  architectures with safetensors weights, up to 2B parameters, not gated (`state.searchingWebslm`
  while it runs). The model id is the Hugging Face repository id.
- **Settings**: `{ providerId: "webslm", providerNpm: "webslm", model: "<repo id>", apiKey: "" }`.
  `isConfigured`, `canSave` and `canTest` need a model and no key; the key typed for another
  provider is not saved with it.
- **Test**: `testConnection` downloads the model (once: later loads read the browser's cache, even
  offline) and loads it, calling `onProgress` with webslm's progress (`phase`: `resolve`,
  `download`, `load`, `ready`; `overallLoadedBytes` / `overallTotalBytes`). The store exposes it as
  `state.loadProgress` while `test()` runs. No timeout unless `timeoutMs` sets one. A gated
  repository fails with `auth`, a missing one with `http` 404, no network with `cors`, an
  unsupported checkpoint with `config` and webslm's message. `mode: "generate"` runs a short
  generation as well.
- **Call**: `loadModel(settings)` imports `llm-connect/providers/webslm` (and `webslm`) on first use
  and returns webslm's AI SDK model. Every model for one repository shares the weights loaded in
  the page; generations run one after the other. Streaming, stop sequences, `maxOutputTokens`,
  temperature, top-p, top-k, penalties, seed, abort signals and reasoning parts work as with any
  provider; the reasoning effort sets a thinking budget. JSON output (`Output.object`, a
  `responseFormat` with a schema) is constrained to its schema by webslm's grammar, token by
  token. Tools are called only when `toolChoice` forces a single one; otherwise they are
  `unsupported` (a warning), so the capabilities say `tools: false`. `isWebslmModel(model)` tells it apart, and
  `model.load({ onProgress })` loads it ahead of the first call.
- **Load options**: `register({ loadOptions: { device: "cpu", quant: "q4" } })` from
  `llm-connect/providers/webslm` before the first call (see webslm's `loadModel` options).
- **Page setup**: webslm downloads from Hugging Face, so a CSP needs `https://huggingface.co
  https://*.hf.co` in `connect-src`, plus `'wasm-unsafe-eval'` in `script-src`. Its fastest CPU build needs a
  cross-origin isolated page (COOP/COEP headers); without it webslm picks a slower one.
- **Apps without webslm**: llm-connect still imports `webslm/ai-sdk` on use, so a bundler sees it.
  Vite builds with nothing to configure. `Bun.build` and Next.js (Turbopack) stop at the missing
  package: mark it external (`external: ["webslm", "webslm/*"]` in `Bun.build`), or alias it to a
  module that throws (`turbopack: { resolveAlias: { "webslm/ai-sdk": "./src/no-webslm.ts" } }`, a
  file that exports `webslm` and `createWebslm` and throws). Picking webslm then fails with that
  error; every other provider works.

`webslmCatalogProvider()` and `searchWebslmModels(query)` give the same lists without the store.

### `webslm serve`

The webslm command-line tool also serves models as an OpenAI-compatible endpoint, like LM Studio:
`webslm serve HuggingFaceTB/SmolLM2-360M-Instruct --cors` listens on `http://127.0.0.1:8080/v1`.
`ENDPOINT_PRESETS.webslm` fills that endpoint and model in a custom endpoint; `--cors` lets the
page call it, and `--api-key` sets the key the dialog then sends.

## Call options

What a call may carry depends on the provider and the model. `callOptions` builds the provider
options for the model the settings point to, to spread into `streamText` or `generateText`:

```ts
import { streamText } from "ai";
import { callOptions, callProblem, loadModel, resolveCapabilities, providerKindOf } from "llm-connect";

const capabilities = resolveCapabilities({
  kind: providerKindOf(settings), // "anthropic" | "openai" | "google" | "mistral" | "openai-compatible"
  modelId: settings.model,
  catalog: slimModel, // the catalog's entry, optional
});
const call = { effort: "high", messages } as const;
const problem = callProblem(settings, call, capabilities); // null, or { code, message }
if (problem) throw new Error(problem.message);

const result = streamText({
  model: await loadModel(settings),
  messages,
  ...callOptions(settings, { effort: "high", capabilities }),
});
```

Per protocol, `callOptions` sends:

| Protocol | Options |
|----------|---------|
| Anthropic | Claude 4.6 and later: `output_config.effort` and adaptive thinking with `display: "summarized"` (left out when the call sets a sampling parameter, which thinking refuses). Earlier models: a thinking budget, with the output cap lowered so the sum stays within the model's limit. `refusalFallback: true` opts in to the server-side refusal fallback (`fallbacks: "default"`) on Anthropic's own API, for the models that have one |
| OpenAI (Responses, official URL) | `store: false`, so OpenAI keeps no conversation state. On a reasoning model, `include: ["reasoning.encrypted_content"]` and a reasoning summary; the effort as `reasoning.effort` |
| Gemini | Thought summaries on a reasoning model; the effort as `thinkingLevel` (Gemini 3) or a thinking budget (Gemini 2.5) |
| Mistral, OpenAI-compatible | Nothing: a server may refuse a parameter it does not know |

Replaying a conversation needs nothing more: pass back each turn's `response.messages`. Their
reasoning parts carry Anthropic's thinking signatures, OpenAI's encrypted reasoning and Gemini's
thought signatures, and the SDK sends them back unchanged.

`callOptions` throws `LlmCallError` (`code: "effort"`) for an effort the model does not take.
`callProblem(settings, call, capabilities?)` checks the rest before any network call, rather than
letting a parameter be dropped: an effort or sampling parameter the model refuses, a sampling
parameter next to a thinking budget, an assistant message last (prefill), a system message after
the first one, tools, a forced tool choice, web search, images, PDFs, audio, video, and the output
cap.

### Reasoning effort

`EFFORTS` is the scale, weakest first: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
`effortLevels(kind, modelId)` gives the levels a model takes, from the makers' documentation, and
an empty list for a model nobody documented (hide the control then):

| Models | Levels | Sent as |
|--------|--------|---------|
| Claude Opus 4.7 and later, Claude 5 | `low` to `max`, `xhigh` included | `output_config.effort` |
| Claude Opus and Sonnet 4.6 | `low`, `medium`, `high`, `max` | `output_config.effort` |
| Claude 4 to 4.5 | `low`, `medium`, `high` | `thinking.budget_tokens` (2048, 8192, 24576) |
| GPT-5 and later, o-series | per model (`none` / `minimal` to `xhigh`, never `max`) | `reasoning.effort` |
| Gemini 3 | per model (`minimal` to `high`) | `thinkingConfig.thinkingLevel` |
| Gemini 2.5 | `low`, `medium`, `high` | `thinkingConfig.thinkingBudget` (1024, 8192, 24576) |
| Mistral, OpenAI-compatible servers | none | |

Model ids match without case, dots, `:variant` or date suffix (`modelKey`), so
`claude-sonnet-4-6-20260115` and `gemini-2.5-flash` resolve like their bare names.
`effortWire(kind, modelId, effort)` says where a level goes, and `usableEffort(effort, levels)`
keeps a saved level only when the model takes it.

### Capabilities

`resolveCapabilities({ kind, modelId, catalog?, override? })` says what a model accepts: `vision`,
`pdf`, `audio`, `video`, `tools`, `reasoning`, `effort` (`levels`, `default`), `thinkingDisplay`, `sampling`,
`prefill`, `forcedToolChoice`, `webSearch`, `midConversationSystem`, `toolChanges`,
`refusalFallback`, `contextWindow`, `maxOutput` and `cost`.

- Current Claude models are pinned from Anthropic's documentation (`KNOWN_ANTHROPIC_MODELS`), and
  win over the catalog: Claude 4.6 and later take no prefill, Opus 4.7 and later no sampling
  parameter, and some refuse a forced tool choice.
- Every other model follows its catalog entry (a `SlimModel`, or a richer `CatalogModelInfo` with
  limits, input modalities and prices), with conservative defaults for what it leaves out: no
  prefill, no forced tool choice unless the API documents it, no mid-conversation system message.
- `override`, a user's corrections, is applied last.

Audio and video in a message (a recording the model hears, a clip it watches) need two things: the
catalog says the model takes them (`input`, see llm-models' `acceptsInput`), and the protocol's SDK
puts them in a chat message:

| Protocol | Audio | Video |
|----------|-------|-------|
| Gemini | yes, any format | yes |
| OpenAI-compatible (`@ai-sdk/openai-compatible`: OpenRouter, Groq…) | WAV or MP3 | yes |
| A custom endpoint, or the OpenAI package on another URL (Chat Completions) | WAV or MP3 | no |
| OpenAI (Responses), Mistral, Anthropic | no | no |

OpenAI and Mistral hear through their transcription models instead (`transcribe`). `callProblem`
answers `audio` or `video` before any request when a part cannot go.

### Web search

`webSearchTools(capabilities.webSearch, { maxUses })` returns the provider's own search tool, keyed
`web_search`, to spread into `tools`; `{}` when the model has none. It imports only that
provider's SDK: Anthropic's dynamic-filtering search (Claude 4.6 and later) or its basic one,
capped at `maxUses` searches per answer (5); OpenAI's `web_search`; Gemini's Google Search. A Gemini
model before 3 cannot combine it with function tools (`callProblem` says so). Anthropic's results
come back encrypted in `response.messages` and are replayed unchanged on the next turn.

### Stop reasons and errors

`stopReasonOf(kind, finishReason, rawFinishReason)` reads a step's or a response's end: `end`,
`length`, `tool-calls`, `stop-sequence`, `refusal` (Anthropic's `stop_reason: "refusal"`; its
category and explanation come from `refusalOf(providerMetadata)`), `content-filter`, `pause`
(Anthropic's `pause_turn`), `truncated` (the stream closed before the provider's finish event) or
`other`.

`describeError(error, apiKey)` classifies any failed call as `{ code, message, status?, retryable }`:

| Code | |
|------|-|
| `auth` | Key refused: 401, 403, or Gemini's 400 "API key not valid" |
| `auth-or-network` | No readable answer: offline, DNS, a CORS refusal, or a key refused by a server that answers errors without CORS headers. A page cannot tell these apart: show "key refused or network" |
| `rate-limit`, `overloaded`, `server` | Retryable |
| `context-length`, `invalid-request`, `not-found`, `unknown` | Not retryable |

It reads the provider's error body (Anthropic, OpenAI, Gemini and Z.ai shapes), an error event inside a
stream, and a `RetryError` through its last attempt. The message is the provider's, untrusted:
show it as text. It is cut to 500 characters, and the key is replaced by `***` in case a server
echoed it back.

## Test a connection

```ts
import { testConnection } from "llm-connect";

const result = await testConnection(settings); // lists the models: costs nothing
if (!result.ok) console.log(result.reason); // "auth" | "cors" | "http" | "timeout" | "config" | "insecure"
```

A test is free unless you ask for a generation:

- `models` (default): `GET {base}/models` with the provider's own auth headers (`x-api-key` for
  Anthropic, `x-goog-api-key` for Google, a bearer token otherwise). 5 s for a custom endpoint, 10 s
  for a provider. Returns the model ids a server lists, OpenAI's `data` or Gemini's `models`. Never
  runs a generation.
- `generate`: a short generation through the AI SDK, exactly as the app will call the model. It
  spends a few tokens of the user's quota, so it only runs when you pass `mode: "generate"`.
- `auto`: `models` first, then the generation only when the server has no model list to give
  (404, 405 or 501, the request blocked by the browser, or no API URL). A refused key (401/403),
  another status or a timeout stays the verdict. Passing `auto` opts in to that generation.

A custom endpoint in plain http to another machine is not called at all (`insecure`), nor is a
provider API in plain http when there is a key.

webslm settings are tested by downloading and loading the model, with progress (see
[Models in the page](#models-in-the-page-webslm)).

`cors` means the request failed without a readable answer: offline, a CORS refusal, or a key
refused by a server that sends its errors without CORS headers. Show it as "key refused or
network". `fetch` is used for every request of the test, the listing and the generation, and a
message never contains the key. A listing answered with HTTP 200 and an error body fails with
that error's status and message.

`listEndpointModels(endpoint, apiKey?)` lists the models of an OpenAI-compatible server. With a key,
plain http to another machine is refused the same way (`insecure`).

## The settings store

`createLlmSettingsStore` holds everything a settings dialog needs: catalog download (one request,
retried on demand), provider and model choice with the recommended model applied, model search,
two key slots (the provider's and the custom endpoint's, so toggling keeps both), local endpoint
presets, connection test, validation and storage.

A key stays with what it was given for. `selectProvider` empties the key field, or fills it with the
key typed for that provider since `open()` or saved for it; so choose the provider before setting its
key. `setEndpoint` and `applyPreset` do the same when the endpoint's origin changes. Without a
catalog, a provider llm-connect does not know cannot be tested: its key is not sent to OpenAI.

```ts
import { createLlmSettingsStore, liveCatalog, secureStorage } from "llm-connect";

const store = createLlmSettingsStore({
  catalog: liveCatalog({ fallbackUrl: "/models.json" }),
  storage: secureStorage({ prefsKey: "my-app-ai", dbName: "my-app-secrets" }),
});

await store.load(); // saved settings → draft
store.open(); // a dialog opens: drop unsaved edits, load the catalog
store.selectProvider("anthropic"); // and its recommended model
store.setApiKey("sk-ant-…");
store.setLanguage("fr");
await store.test();
const result = await store.save({ theme: "dark" }); // your own fields are kept too
if (!result.ok) console.log(result.reason); // "incomplete" | "invalid-endpoint" | "insecure-endpoint"
else if (!result.persisted) console.log("Storage full or blocked: kept for this page only");
```

`save()` resolves to `{ ok: true, settings, persisted }`. `persisted` is false when the storage
refused the write (quota used up, site data blocked): the settings work for the page and are gone
after a reload, so say so rather than "Saved". On an origin several sites share (all the project
pages of a `user.github.io`), one of them filling `localStorage` is enough.

Options:

| Option | Default | |
|--------|---------|-|
| `catalog` | required | A URL (`"/models.json"`) or a loader such as `liveCatalog(…)`; `catalogUrl` is a deprecated alias |
| `storage` | required | `secureStorage(…)`, `vaultStorage(…)` or your own `SettingsStorage` (`webStorage(…)` is deprecated: migrate from it) |
| `recommended` | `DEFAULT_RECOMMENDED` | Provider ids listed first: OpenAI, Anthropic, Google, Mistral |
| `testMode` | `"models"` | The `testConnection` mode of `test()`: `models` (free), `auto` (model list, a generation only when there is none) or `generate` |
| `defaults` | | `providerId`, `model`, `rememberKey` (false), `language` (the browser's) |
| `webslm` | `false` | Offer webslm, models that run in the page (`true`, or `{ webslm }`: how to import it) |

State (`store.getState()`): `catalog`, `catalogStatus` (`idle | loading | error | ready`),
`catalogError`, `saved`, `draft`, `search`, `testing`, `testResult`, `loadProgress` (webslm's
download while testing), `searchingWebslm`, and derived `provider`,
`providers` (`recommended` / `others`), `isRecommendedProvider`, `models` (filtered by `search`),
`recommendedModel`, `apiKey` (active slot), `canSave`, `canTest`.

Actions: `load`, `reset(settings)` (for settings the app already holds), `open`, `retryCatalog`, `selectProvider`, `selectModel`, `setApiKey`, `setSearch`,
`toggleCustom`, `applyPreset(ENDPOINT_PRESETS.ollama)` (also `lmstudio`, `jan` and `webslm` for
`webslm serve`), `setEndpoint`, `setCustomModel`, `setRememberKey`, `setLanguage`, `settings`,
`test`, `searchWebslm`, `save`, `clear` (also resets the language).

### The catalog

`liveCatalog({ fallbackUrl, npm, required })` returns a loader that imports `llm-models` on first
call (so Zod and the API clients stay out of the main bundle), fetches models.dev and OpenRouter,
and keeps the providers whose SDK llm-connect calls (`CALLABLE_NPM`). If that fails (offline, an
API down, a `required` provider missing), it downloads `fallbackUrl`. Every caller shares one
request; a failure is forgotten, so retrying works. The page's `connect-src` must allow
`https://models.dev` and `https://openrouter.ai`.

The two API responses (models.dev's is about 5.7 MB) are kept in Cache Storage, keyed by URL, so
the next page load or PWA launch does not download them again:

- for `cacheTtlMs` (1 hour, as in llm-models) a stored response is used without a request;
- after that it is revalidated: with `If-None-Match` and its ETag on the page's own origin (a 304
  keeps it), and through the browser's HTTP cache across origins, where a manual `If-None-Match`
  would need a CORS preflight that models.dev and OpenRouter refuse;
- when the network fails or an API errors, the stored response is used however old it is.

`cacheName` (default `"llm-connect-catalog"`) names the cache, `false` turns it off, and
`cacheStorage` replaces `globalThis.caches`. Without Cache Storage (outside a browser, or in an
insecure context) the responses stay in llm-models' in-memory cache, as before. `fetch` is used for
these requests and for `fallbackUrl`.

### Storage

`secureStorage({ prefsKey, dbName, sessionKey? })` (recommended):

- preferences, without the key, in `localStorage` (JSON under `prefsKey`);
- the key encrypted with XChaCha20-Poly1305 ([pqbox](https://github.com/maxgfr/pqbox)) under a
  random 256-bit key kept in IndexedDB (`dbName`), with a fresh 192-bit nonce on every save. A
  remembered key's ciphertext goes to IndexedDB; otherwise to `sessionStorage`, so it survives a
  reload and goes away with the tab;
- without IndexedDB or WebAssembly (some private modes, or a Content-Security-Policy without
  `'wasm-unsafe-eval'`), the key lasts for the page, in memory;
- a key is only given back with the settings it was saved with: when `save` resolves to `false` the
  page keeps the new settings whole and a reload finds the previous ones whole, and a tab-only key is
  not used for the provider or endpoint another tab saved since (`${sessionKey}-target` notes, in
  clear, the one it is for);
- `clear()` removes the preferences and the ciphertext, and the encryption key when `dbName` holds no
  other secret: those an app keeps there with `sealedStore` stay readable. Copies it made with `seal`
  and keeps elsewhere are not seen: give those a database of their own. Two `secureStorage`s also need
  one each.
- a key saved by llm-connect 2.11 or earlier (AES-GCM) is read and re-sealed on first successful use. The previous record remains intact if the PQBox write fails. New saves use PQBox only.
- a key sealed in a format this version does not read (another version byte, from a newer
  llm-connect) is not taken for a missing one: `load`, `loadDraft` and `save` reject with a
  `SealedStoreError` whose `code` is `unsupported`, and nothing overwrites or deletes it but
  `clear()`. Tell the user the key was saved by a newer version of the app.

The key never appears in clear in cookies, `localStorage`, `sessionStorage` or IndexedDB, and a
copy of `sessionStorage` alone is opaque. The encryption key sits in the same browser profile,
though: script running in the page (an XSS) can read it and decrypt, so can any other page of the
same origin (on `<user>.github.io`, every project site of that user), and so can whoever copies the
whole profile. A strict Content-Security-Policy protects against the first only; a passphrase (the
[key vault](#key-vault)) protects the stored key against all three.

pqbox is imported on first use (its WebAssembly module, embedded in the package, is about 0.5 MB):
an app that never stores a secret does not load it. Pages with a Content-Security-Policy need
`'wasm-unsafe-eval'` in `script-src`.

`webStorage({ prefsKey, apiKeyKey })` is **deprecated**: it keeps the key in clear text, in
`sessionStorage` or in `localStorage` when remembered, where any script of the origin, a browser
extension or a copy of the profile reads it. It stays exported (until the next major version) only
as a source to migrate from: `migrateToVault(webStorage(…), vaultStorage(…))`, or read it once and
save through `secureStorage`, then `clear()` it. Any other scheme fits the
`SettingsStorage` interface (`load`, optional `loadDraft`, `save`, `clear`); its `save` resolves
to `false` when it could only keep the settings for the page.

`vaultStorage({ vault, prefsKey, keyName? })` keeps the key in a passphrase-protected vault (see
[Key vault](#key-vault)).

### Other secrets: `sealedStore`

The sealing `secureStorage` uses, for any other secret of an app (a sync token, a TURN password,
a server key), so no app writes its own crypto:

```ts
import { sealedStore } from "llm-connect";

const secrets = sealedStore({ dbName: "my-app-secrets" });
if (!(await secrets.set("github-token", token))) showError("Storage full: not kept");
const token = await secrets.get("github-token"); // null when absent or no longer readable
await secrets.delete("github-token");
```

- `get` and `unseal` resolve to null for a value that is absent, tampered with or sealed under a
  key that is gone. A value or key of another format (another version byte, written by a newer
  llm-connect) rejects with a `SealedStoreError` (`code: "unsupported"`, `version`: the byte
  found) instead of reading as absent, and `set` rejects the same way rather than overwrite it;
  only `delete(name)` or `destroy()` remove it.

- Historical AES-GCM records from 2.x are supported only for reading; `get` migrates them after authentication, never overwriting a record changed by another tab. The historical key remains until explicit destruction because other saved or tab-only copies may still need it.
- XChaCha20-Poly1305 (pqbox) under a random 256-bit key kept in the IndexedDB database `dbName`, a
  fresh 192-bit nonce on every write, and the name bound as additional data: a record copied under
  another name does not open.
- `set` resolves to whether the value was stored (false: storage full, blocked, or no
  IndexedDB/WebAssembly); a value is never written in clear.
- `seal(name, value)` / `unseal(name, record)` seal without storing, for a copy kept elsewhere
  (`secureStorage` keeps a tab-only key in `sessionStorage` this way). `destroy()` removes every
  value and the key; `forget(name)` removes one value, and the key when it was the last.
- The same limit as `secureStorage`: script on the same origin can read the key and decrypt.
  Prefix `dbName` with the app on a shared origin, and use the vault where a passphrase is acceptable.
- `llm-connect/sealed-store` exports it alone, importing only pqbox: an app that only seals a
  secret does not bundle the AI SDK or install its peer dependencies.

```ts
import { sealedStore } from "llm-connect/sealed-store";
```

### Choosing a storage

| | `webStorage` (deprecated) | `secureStorage` | `vaultStorage` + `createKeyVault` |
|-|-|-|-|
| Key at rest | In clear | XChaCha20-Poly1305 under a random key stored next to it | XChaCha20-Poly1305 under a vault key wrapped by a key derived from the passphrase (Argon2id) |
| Keys | One | One | One per provider (any name) |
| The user types | Nothing | Nothing | A passphrase on each load (unless remembered on the device) |
| Copy of the browser profile (backup, stolen disk, forensic dump) | Reads the key | Reads the key: the encryption key is in the same profile | Gets ciphertext; has to guess the passphrase, at the cost of one Argon2id derivation (64 MiB) per guess |
| Script in the page (XSS, a compromised dependency) | Reads the key | Reads the encryption key and decrypts at any time | Reads keys only while the vault is unlocked; nothing while locked |
| A browser extension or the OS | Reads the key | Reads the key | Reads the key while unlocked, or captures the passphrase |

- `webStorage`: deprecated; only to migrate the keys an app already stored this way.
- `secureStorage`: the default. No prompt and never in clear, but whoever reads the whole profile,
  or a script running in the page, can still decrypt the key.
- The vault: keys worth a prompt (paid accounts, several providers), shared or unmanaged devices,
  and apps where a script loaded later should not be able to read keys at any time. It does not
  protect against a script that runs while the vault is unlocked, or that shows a fake passphrase
  prompt: a strict Content-Security-Policy is still what keeps foreign code out of the page.

### Key vault

```ts
import { createKeyVault, createLlmSettingsStore, vaultStorage } from "llm-connect";

const vault = createKeyVault({ dbName: "my-app-vault", autoLockMs: 15 * 60_000 });
// Options: dbName, autoLockMs, argon2Worker ("auto" by default, see below)
if ((await vault.load()) === "empty") await vault.create(passphrase);
else if (vault.isLocked) await vault.unlock(passphrase);

await vault.set("anthropic", key); // any name; vaultStorage uses the provider id
await vault.get("anthropic"); // the key, or null
await vault.list(); // ["anthropic"]: names, never values

const store = createLlmSettingsStore({
  catalog: "/models.json",
  storage: vaultStorage({ vault, prefsKey: "my-app-ai" }),
});
```

States (`vault.getState()`, `vault.subscribe(listener)`, `vault.isLocked`): `loading` (storage not
read yet), `empty` (no vault: `create`), `locked` (`unlock`), `unlocked`.

| Method | |
|--------|-|
| `load()` | Read storage once, and unlock with the device key when one is remembered; the other methods call it |
| `create(passphrase, { rememberOnDevice? })` | A new vault, unlocked; `exists` when there is one |
| `unlock(passphrase, { rememberOnDevice? })` | `wrong-passphrase` on a wrong one, and the vault stays locked |
| `lock()` | Wipe the vault key from memory; reads that were in flight fail with `locked` |
| `touch()` | Restart the `autoLockMs` timer (user activity); every read and write also does |
| `changePassphrase(old, new)` | Rewrap the vault key under the new passphrase; secrets are not re-encrypted |
| `get(name)`, `set(name, secret)` | Need the vault unlocked (`locked` otherwise); `get` says `unsupported` even while locked |
| `delete(name)`, `list()` | Also work while locked: names are stored in clear, and deleting needs no key |
| `isRememberedOnDevice()`, `forgetDevice()` | Whether the vault unlocks itself on load; remove that copy |
| `reset()` (alias `destroy()`) | Delete the vault and every secret, without the passphrase |

Errors are `KeyVaultError`s with a `code`: `no-vault`, `exists`, `locked`, `wrong-passphrase`,
`invalid-input` (an empty passphrase or name), `tampered`, `unsupported` (a stored format this
version does not read: another version byte, or a vault of llm-connect 2.11 and earlier; `set`
refuses to overwrite such a record, `delete` and `reset` remove it) or `storage` (IndexedDB
refused a write).

**A lost passphrase cannot be recovered.** Nothing else unwraps the vault key, so the secrets are
gone with it. `reset()` is the only way out: it works while locked, asks for no passphrase, and
deletes the wrapped vault key, its salt, the device copy and every secret from
IndexedDB, then returns the vault to `empty`. It cannot be undone. Other databases are not touched.

How it is built (every operation through [pqbox](https://github.com/maxgfr/pqbox), no hand-written
cryptography):

- **Secrets**: each one is encrypted with XChaCha20-Poly1305 under a random 256-bit vault key, with
  a fresh 192-bit nonce on every write. The additional data,
  `ctx("llm-connect/v2/vault-record", vault id, name)`, binds the record to the format version, the
  vault (16 random bytes) and its name, so a record that is edited, moved to another name or
  copied from another vault fails to decrypt (`tampered`).
- **Passphrase**: normalised to NFKC, then Argon2id with a random 16-byte salt and pqbox's default
  costs (64 MiB, 3 passes, 1 lane, a 32-byte key). The costs are constants of the format version
  (`VAULT_ARGON2ID`), never read from storage, so stored data cannot ask for weaker or ruinous
  costs; raising them is a new format version. HKDF-SHA256 expands the output into a key that wraps
  the vault key (XChaCha20-Poly1305) and an HMAC-SHA256 key whose tag tells a wrong passphrase
  (`wrong-passphrase`) from tampering (`tampered`).
- **Off the page's thread**: pqbox runs Argon2id synchronously in WebAssembly (64 MiB, a fraction
  of a second to about a second), so on a page's main thread `create`, `unlock` and
  `changePassphrase` run it in a module Web Worker, as pqbox's integration guide asks. The worker
  (`argon2-worker.js`, next to the vault in the package) is started with
  `new Worker(new URL("./argon2-worker.js", import.meta.url), { type: "module" })`, the form Vite,
  webpack 5, Next.js and Parcel emit as a separate chunk; it is stopped after each derivation so its
  64 MiB are given back, and it uses the format's costs, never costs sent to it. Where there is no
  page (Node, Bun, tests, inside a worker already), or when the worker cannot start or answer
  within 30 s, the derivation runs inline: the same key, only the pause. `argon2Worker` changes
  this: `false` always inline, or a function returning your own `Worker` running that script,
  for a bundler that does not follow `new URL(…, import.meta.url)` (Vite's dependency
  pre-bundling in dev is one: add `llm-connect` to `optimizeDeps.exclude`). A CSP needs
  `worker-src 'self'` (or `blob:` if your bundler inlines workers).
- **Formats**: every stored record starts with a version byte (`VAULT_FORMAT_VERSION`, 2), and any
  other version is refused (`unsupported`), never guessed. Vaults written by llm-connect 2.11 and
  earlier (AES-GCM, PBKDF2) are refused the same way: `reset()` and create a new one.

  ```text
  header = 0x02 ‖ vault id (16) ‖ salt (16) ‖ check (32) ‖ wrapped vault key (pqbox AEAD, 78)
  secret = 0x02 ‖ pqbox AEAD of the secret, AAD ctx("llm-connect/v2/vault-record", id, name)
  device = 0x02 ‖ device key (32) ‖ pqbox AEAD of the vault key, AAD ctx("llm-connect/v2/device-wrap", id)
  ```

- **In memory**: only the vault key while unlocked, wiped (zeroed) on `lock()`. Secrets are
  decrypted on each `get` and not cached. JavaScript cannot guarantee that no other copy remains
  in the heap.
- **`rememberOnDevice: true`** also wraps the vault key with a random device key stored in
  IndexedDB, so the vault unlocks itself on the next load. This is a convenience: it gives up the
  protection of the passphrase, against same-origin script and against a copy of the browser
  profile, exactly as with `secureStorage`. `lock()` holds for the page; `forgetDevice()` or
  `unlock(passphrase, { rememberOnDevice: false })` removes the copy.
- **Fallbacks**: without IndexedDB (some private modes) the vault works in memory for the page
  (`vault.persistent` is false); without WebAssembly (a Content-Security-Policy without
  `'wasm-unsafe-eval'`) secrets are kept in memory unencrypted and `lock()` forgets them, as
  `secureStorage` keeps its key for the page (`vault.persistent` is false too).

The encryption is symmetric with 256-bit keys, which is considered resistant to quantum
computers; nothing here is a key exchange.

`create` also asks the browser to keep the site's storage (`navigator.storage.persist()`), so the
vault is not evicted under storage pressure; browsers may decline.

`vaultStorage` stores the key of the saved settings under `keyName(settings)` (the provider id, or
`"custom"` for a custom endpoint), so each provider keeps its own; preferences go to `localStorage`
without the key. While the vault is locked the key reads as empty (`load()` gives null for a
provider) and saving a key throws `locked`. A save never replaces or deletes a record of another
format (`unsupported`), locked or not, and one that fails leaves the previous preferences and key. A key saved with `rememberKey: false` stays in memory
for the page and is forgotten on lock. `clear()` removes the saved provider's key only; the vault
keeps the others (`vault.reset()` removes everything). To fill the form when the user switches
provider, read `vault.get(providerId)` and pass it to `store.setApiKey`.

`migrateToVault(from, to)` moves saved settings from `secureStorage` or `webStorage` to a
`vaultStorage`: the key is written to the (unlocked) vault first and read back from IndexedDB, then
`from.clear()` erases the old copy (and `secureStorage`'s encryption key when nothing else uses it), then the preferences are
written again. It resolves to whether a key moved. The old copy stays in place (and it resolves to
`false`) when there is no key, when the preferences could not be stored, and when the vault only
lives for the page (`vault.persistent` is false: IndexedDB blocked, or pqbox could not load), since
the key would otherwise be gone at the next reload: call it again on a later load. For a target
that is not a `vaultStorage`, the key is read back through it before `from` is cleared.

```ts
const legacy = secureStorage({ prefsKey: "my-app-ai", dbName: "my-app-secrets" });
const storage = vaultStorage({ vault, prefsKey: "my-app-ai" });
await vault.unlock(passphrase);
await migrateToVault(legacy, storage);
```

`isConfigured(settings)` tells whether settings can call a model: a provider key, or a custom
endpoint **with a model name** (local servers need no key).

### Security

- `endpointProblem(url)` / `validateEndpoint(url)` accept https anywhere and http only on this
  machine (`localhost`, `127.0.0.0/8`, `[::1]`), so a key never crosses the network in clear.
  `save()` answers `insecure-endpoint` and `testConnection` does not call such an endpoint. A URL
  with a user name or password is `invalid-endpoint`: fetch refuses it.
- `strictHeaders` keeps every request to the headers the provider's API defines, so nothing
  identifying leaves and nothing fails the CORS preflight.
- A matching CSP: `connect-src 'self' https: http://localhost:* http://127.0.0.1:*`.
- Storage belongs to the origin, not the path. Every project page of `user.github.io` shares one
  `localStorage`, IndexedDB and quota, and any of them can run the code that decrypts a
  `secureStorage` key. Give each app its own origin (a custom subdomain) when keys matter; on a
  shared one, prefix `prefsKey`/`dbName` with the app, and prefer the vault for remembered keys.

### Cryptography

Every cryptographic operation of llm-connect goes through [pqbox](https://github.com/maxgfr/pqbox)
(`^1.2.0`), following its [integration guide](https://github.com/maxgfr/pqbox/blob/main/docs/INTEGRATION.md).
The labels, format versions and Argon2id costs are constants of `src/pqbox.ts`, exported as
`LABELS`, `SEALED_FORMAT_VERSION`, `VAULT_FORMAT_VERSION` and `VAULT_ARGON2ID`:

| Label | Use |
|-|-|
| `llm-connect/v3/sealed-value` | AAD of a `sealedStore` value (field: its name) |
| `llm-connect/v2/vault-record` | AAD of a vault secret (fields: vault id, name) |
| `llm-connect/v2/dek-wrap` | AAD of the vault key wrapped under the passphrase key (field: vault id) |
| `llm-connect/v2/device-wrap` | AAD of the vault key wrapped under the device key (field: vault id) |
| `llm-connect/v2/wrap-key` | HKDF-SHA256 `info` of the wrapping key |
| `llm-connect/v2/check-key` | HKDF-SHA256 `info` of the passphrase-check key |
| `llm-connect/v2/passphrase-check` | HMAC-SHA256 input of the passphrase check (field: vault id) |

Each AAD and MAC input is pqbox's `ctx(label, fields…)` encoding. A `sealedStore` value is
`0x03 ‖ pqbox AEAD`, its key record `0x03 ‖ 32-byte key`.

What stays outside pqbox:

- **TLS** (HTTPS to the providers and to the catalog): imposed by the transport, done by the
  browser or the runtime.
- **Provider authentication** (API keys in `Authorization` / `x-api-key` headers): the providers'
  protocols; the key is stored with pqbox as above.
- **Argon2id inline as a fallback**: pqbox's integration guide asks for the derivation off the UI
  thread. On a page it runs in llm-connect's Web Worker; it falls back to the calling thread only
  where the worker cannot start or answer (see [Key vault](#key-vault), `argon2Worker`).

### Response language

`RESPONSE_LANGUAGES` lists 16 languages as `{ code, name, label }` (`fr`, `French`, `Français`).
Settings store the code; `languageName(codeOrName)` gives the English name for a prompt (it also
reads the names older settings stored), `toLanguageCode(value)` migrates them, and
`browserLanguage()` is the default.

```ts
const system = `Answer in ${languageName(settings.language)}.`;
```

## Video

`llm-connect/video` renders through the AI SDK's start/status flow: `startVideo` answers as soon as
the provider has the job, and the job is plain JSON a server stores; `checkVideo` asks once where it
stands, from any process, as often as you like. A render survives a restart; nothing waits on an
open connection.

```bash
npm install llm-connect llm-models ai @ai-sdk/fal @ai-sdk/gateway @ai-sdk/google @ai-sdk/xai @ai-sdk/replicate
```

```typescript
import { listVideoModels } from "llm-models";
import { checkVideo, downloadVideo, startVideo, testVideoKey } from "llm-connect/video";

const settings = { provider: "openrouter", apiKey, model: "kwaivgi/kling-v3.0-pro" } as const;
await testVideoKey(settings); // { ok: true, message: "OpenRouter accepts the key." }, renders nothing

const job = await startVideo(settings, {
  prompt: "Dawn over a harbour, slow dolly-in.",
  aspectRatio: "9:16", // the model's aspectRatios, resolutions and durations, from listVideoModels
  resolution: "720p",
  durationS: 5,
  audio: true,
});
await db.save(job); // { provider, model, operation, warnings }

// Later, anywhere:
const status = await checkVideo(settings, job);
if (status.status === "completed") {
  const { data } = await downloadVideo(status.videos[0]); // sends the key when the URL needs it
}
```

| `provider` | Through | Key |
|------------|---------|-----|
| `openrouter` | llm-connect itself (`POST /videos`, `GET /videos/{id}`) | [OpenRouter key](https://openrouter.ai/settings/keys) |
| `gateway` | `@ai-sdk/gateway` | AI Gateway key |
| `fal` | `@ai-sdk/fal` | [fal.ai key](https://fal.ai/dashboard/keys) |
| `google` | `@ai-sdk/google` (Veo) | [Gemini API key](https://aistudio.google.com/apikey) |
| `xai` | `@ai-sdk/xai` | [xAI key](https://console.x.ai) |
| `replicate` | `@ai-sdk/replicate` | [Replicate token](https://replicate.com/account/api-tokens) |

Each SDK loads on first use. A request speaks llm-models' words (`resolution: "720p"`); llm-connect
passes it the way each provider takes it: a `WxH` size to the Gateway, the name to Google and
OpenRouter, the name in the provider's options for fal, xAI and Replicate. `providerOptions` adds
a provider's own body fields. `checkVideo` answers `pending`, `completed` (the videos, and the cost
when the provider reports it) or `error` (its message, the key scrubbed out). `VIDEO_PROVIDER_INFO`
names each provider, its key page and its environment variable.

## Images

`llm-connect/image` generates through the AI SDK's `generateImage`, with the provider's own image
model; each SDK loads on first use.

```bash
npm install llm-connect ai @ai-sdk/openai @ai-sdk/fal @ai-sdk/gateway @ai-sdk/google @ai-sdk/xai @ai-sdk/replicate
```

```typescript
import { generateImages, testImageKey } from "llm-connect/image";

const settings = { provider: "openrouter", apiKey, model: "bytedance-seed/seedream-4.5" } as const;
await testImageKey(settings); // { ok: true, message: "OpenRouter accepts the key." }, generates nothing

const { images, warnings, costUsd } = await generateImages(settings, {
  prompt: "A lighthouse at dusk, oil painting.",
  aspectRatio: "16:9", // or size: "1024x1024" for a model that takes pixels
  n: 2,
  seed: 7,
});
// images: [{ data: Uint8Array, mediaType: "image/png" }, …]
```

| `provider` | Through | Key |
|------------|---------|-----|
| `openrouter` | llm-connect itself (`POST /images`; chat completions with `modalities` for a model the Image API does not serve) | [OpenRouter key](https://openrouter.ai/settings/keys) |
| `gateway` | `@ai-sdk/gateway` | AI Gateway key |
| `fal` | `@ai-sdk/fal` | [fal.ai key](https://fal.ai/dashboard/keys) |
| `openai` | `@ai-sdk/openai` | [OpenAI key](https://platform.openai.com/api-keys) |
| `google` | `@ai-sdk/google` (Gemini image models, `gemini-*-image*`) | [Gemini API key](https://aistudio.google.com/apikey) |
| `xai` | `@ai-sdk/xai` | [xAI key](https://console.x.ai) |
| `replicate` | `@ai-sdk/replicate` | [Replicate token](https://replicate.com/account/api-tokens) |

`n` images are asked in as many calls as the model needs (OpenRouter: one image a call, since
its `n` is only an upper bound). `providerOptions` adds a provider's own body fields
(`{ openai: { quality: "high" } }`). A failed call throws an error whose message never holds the
key, with `code` and `status` as `describeError` gives them. Google's SDK serves Gemini image
models only; an Imagen id is refused before any request. `IMAGE_PROVIDER_INFO` names each
provider, its key page, its environment variable and its package; `loadImageModel` gives the
AI SDK model itself.

## Speech

`llm-connect/speech` speaks a text through the AI SDK's `generateSpeech`, with the provider's own
speech model; each SDK loads on first use.

```bash
npm install llm-connect ai @ai-sdk/openai @ai-sdk/google @ai-sdk/elevenlabs @ai-sdk/fal @ai-sdk/gateway
```

```typescript
import { generateSpeechAudio, listVoices, testSpeechKey } from "llm-connect/speech";

const settings = { provider: "elevenlabs", apiKey, model: "eleven_multilingual_v2" } as const;
await testSpeechKey(settings); // { ok: true, message: "ElevenLabs accepts the key." }

const voices = await listVoices(settings); // [{ id, name, language?, gender?, description? }] or null
const { audio, warnings } = await generateSpeechAudio(settings, {
  text: "Bonjour, et bienvenue.",
  voice: voices?.[0]?.id,
  language: "fr",
});
// audio: { data: Uint8Array, mediaType: "audio/mpeg" }
```

| `provider` | Through | Voices (`listVoices`) | Key |
|------------|---------|-----------------------|-----|
| `openai` | `@ai-sdk/openai` | the 13 built-in voices (9 for `tts-1`, `tts-1-hd`) | [OpenAI key](https://platform.openai.com/api-keys) |
| `google` | `@ai-sdk/google` (Gemini TTS) | the 30 prebuilt voices | [Gemini API key](https://aistudio.google.com/apikey) |
| `elevenlabs` | `@ai-sdk/elevenlabs` | the account's voices (`GET /v2/voices`) | [ElevenLabs key](https://elevenlabs.io/app/settings/api-keys) |
| `gateway` | `@ai-sdk/gateway` | OpenAI's or Gemini's for `openai/*` and `google/*` models, else `null` | AI Gateway key |
| `fal` | `@ai-sdk/fal` | `null` | [fal.ai key](https://fal.ai/dashboard/keys) |

`null` means there is no list to give: the model speaks with its own default voice unless
`voice` names one. `instructions`, `speed`, `language` and `format` go to the models that take
them; a setting a model ignores comes back in `warnings`. The media type is read from the audio
itself. `SPEECH_PROVIDER_INFO` names each provider; `loadSpeechModel` gives the AI SDK model.

`testImageKey`, `testSpeechKey` and `testVideoKey` are one check, `testMediaKey`: one free `GET`
per provider (OpenRouter `/key`, AI Gateway `/credits`, fal.ai pricing, OpenAI `/models`, Gemini
`/models`, xAI `/api-key`, Replicate `/account`, ElevenLabs `/user`), the key always in a header.

## Speech to text

`transcribe(settings, audio, options)` sends audio to the transcription model of the provider the
settings already point to, with the same key and the same guarded fetch, and always answers one
shape:

```ts
import { transcribe, transcriptionProblem, toWebVtt } from "llm-connect";

const problem = transcriptionProblem(settings); // null, or { code, message } to show
const t = await transcribe(settings, recordingBlob, { language: "fr", vocabulary: ["stepcast"] });
// t.text, t.language, t.duration
// t.segments: [{ text, start, end }]  about a sentence each, in seconds
// t.words:    [{ text, start, end }]
// t.wordTimings: "exact" | "estimated" | "none"
const vtt = toWebVtt(t);
```

| Provider | Model (default) | Word timings |
| --- | --- | --- |
| OpenAI | `whisper-1` (`gpt-4o-transcribe` on request) | exact with Whisper |
| Gemini | `gemini-3.5-transcribe` | exact |
| Mistral | `voxtral-mini-latest` | exact |
| Groq | `whisper-large-v3-turbo` | exact |
| A custom OpenAI-compatible server | the `model` you name | when it sends them |
| Anthropic | none: `transcriptionProblem` says so | |

Mistral refuses a spoken language next to timings: with `words` (the default) the timings are
asked and Voxtral finds the language itself; with `words: false`, `language` is sent instead.

A `MediaRecorder` blob works as is: its own type is sent (the AI SDK does not recognise WebM or
MP4 audio from their bytes). When a model gives only segments, words are estimated inside them;
when it gives words, segments are rebuilt at sentence ends and pauses. Providers cap uploads (25 MB
for OpenAI and Groq), so cut long recordings first. `loadTranscriptionModel(settings)` returns the
AI SDK model itself, and `transcriptionTargetOf(settings)` the SDK, model and URL it uses.

### NVIDIA Parakeet and Canary in the page

`llm-connect/nemo` runs NVIDIA's NeMo speech models in the browser with
[onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) (install `onnxruntime-web`): no
key, nothing leaves the device, same `Transcript` shape. They hear better than Whisper and keep
the fillers ("euh", "um") that text-based editing removes.

| Model | Languages | Word timings | Download |
| --- | --- | --- | --- |
| `parakeet` (default): Parakeet TDT 0.6B v3 | 25 European ones, found by the model | exact (transducer frames, 80 ms) | ~670 MB |
| `canary`: Canary 180M Flash | English, French, German, Spanish | spread over each phrase | ~215 MB |

```ts
// On the page
import { decodeAudio } from "llm-connect/nemo";
const samples = await decodeAudio(blob); // 16 kHz mono
worker.postMessage(samples, [samples.buffer]);

// In a worker
import { loadNemo, nemoSupports } from "llm-connect/nemo";
const nemo = await loadNemo({
  model: "parakeet",
  wasmPaths: "/ort/", // serve onnxruntime-web's .wasm files yourself
  onProgress: ({ ratio }) => postMessage({ progress: ratio }),
});
const transcript = await nemo.transcribe(samples, { onProgress: (r) => postMessage({ done: r }) });
```

The files (istupakov's ONNX exports, int8; NeMo's mel front end is computed in TypeScript) come from Hugging Face once,
then from Cache Storage (`llm-connect-models`); pass `baseUrl` to serve them yourself and `cache:
null` to keep nothing. Long audio is cut at its quietest moments (30 s at most for Parakeet).
Canary's own timestamp tokens drift in the ONNX export, so it is cut at every pause and each
phrase's time is spread over its words: pick it for a smaller download, Parakeet for editing to
the word. Canary needs the spoken language (`language`, the browser's by default); Parakeet does
not. `nemoSupports(model, language)` says whether one fits, so an app can fall back to Whisper.

It runs on WebAssembly, about three times faster than real time on a laptop. Any onnxruntime with
the same API fits (`runtime`, for instance onnxruntime-node with `executionProviders: ["cpu"]`).
A CSP needs `'wasm-unsafe-eval'` in `script-src` and `https:` (or `https://huggingface.co
https://*.hf.co`) in `connect-src`.

### Whisper in the page

`llm-connect/whisper` runs Whisper in the browser with
[transformers.js](https://github.com/huggingface/transformers.js) (install
`@huggingface/transformers`): no key, nothing leaves the device, same `Transcript` shape.

| Preset | Model | Download with WebGPU | On WebAssembly |
| --- | --- | --- | --- |
| `fast` | `onnx-community/whisper-base_timestamped` | ~210 MB | ~80 MB |
| `balanced` | `onnx-community/whisper-small_timestamped` | ~590 MB | ~250 MB |
| `accurate` | `onnx-community/whisper-large-v3-turbo_timestamped` | ~1.6 GB | too slow |

`await whisperDownloadSize(preset)` gives the one that applies to the browser, in MB, to show it
before the download.

```ts
// On the page: decode any audio or video file to 16 kHz mono samples
import { decodeAudio } from "llm-connect/whisper";
const samples = await decodeAudio(blob);
worker.postMessage(samples, [samples.buffer]);

// In a worker
import { loadWhisper, recommendedWhisperPreset } from "llm-connect/whisper";
const whisper = await loadWhisper({
  preset: await recommendedWhisperPreset(), // accurate on WebGPU, fast otherwise
  wasmPaths: "/ort/", // serve onnxruntime-web's .wasm files yourself
  onProgress: ({ ratio }) => postMessage({ progress: ratio }),
});
const transcript = await whisper.transcribe(samples, { language: "fr" });
```

Whisper in the page does not detect the spoken language, and without one it decodes in English
(French speech comes back translated). Pass `language` when you know it; otherwise the browser's
language is used (`spokenLanguage()`).

The model is downloaded once from Hugging Face, then served from the browser's cache. WebGPU is used
when the browser has it, WebAssembly otherwise. A CSP needs `'wasm-unsafe-eval'` in `script-src`
and `https:` (or `https://huggingface.co https://*.hf.co`) in `connect-src`.

## React

```tsx
import { useEffect } from "react";
import { liveCatalog } from "llm-connect";
import { useLlmStore } from "llm-connect/react";

function Settings({ storage }) {
  const { state, store } = useLlmStore({ catalog: liveCatalog({ fallbackUrl: "/models.json" }), storage });
  useEffect(() => {
    store.load().then(() => store.open());
  }, [store]);

  return (
    <>
      <select value={state.draft.providerId} onChange={(e) => store.selectProvider(e.target.value)}>
        {[...state.providers.recommended, ...state.providers.others].map((p) => (
          <option key={p.id} value={p.id}>{p.name}</option>
        ))}
      </select>
      {state.models.map((m) => (
        <button key={m.id} aria-pressed={state.draft.model === m.id} onClick={() => store.selectModel(m.id)}>
          {m.name}
        </button>
      ))}
      <input type="password" value={state.apiKey} onChange={(e) => store.setApiKey(e.target.value)} />
      <button disabled={!state.canSave} onClick={() => store.save()}>Save</button>
    </>
  );
}
```

`useLlmSettings(store)` subscribes to a store created elsewhere.

`useKeyVault(vault)` reads the vault's storage on mount and returns `{ state, isLocked, create,
unlock, lock, reset, vault }`, re-rendering on every state change:

```tsx
import { useKeyVault } from "llm-connect/react";

function VaultGate({ vault, children }) {
  const { state, unlock, create, reset } = useKeyVault(vault);
  if (state === "loading") return null;
  if (state === "unlocked") return children;
  return (
    <form onSubmit={(e) => { e.preventDefault(); const p = e.currentTarget.passphrase.value; state === "empty" ? create(p) : unlock(p); }}>
      <input name="passphrase" type="password" autoComplete="current-password" />
      <button>{state === "empty" ? "Create" : "Unlock"}</button>
      {state === "locked" && <button type="button" onClick={reset}>Forgot it: delete every key</button>}
    </form>
  );
}
```

## Svelte

The store follows Svelte's store contract (`subscribe` calls back at once and returns the
unsubscribe), so `$store` is its state:

```svelte
<script>
  import { createLlmSettingsStore, secureStorage } from "llm-connect";
  const store = createLlmSettingsStore({
    catalog: "/models.json",
    storage: secureStorage({ prefsKey: "ai", dbName: "ai-secrets" }),
  });
  store.load().then(() => store.open());
</script>

<select value={$store.draft.providerId} on:change={(e) => store.selectProvider(e.currentTarget.value)}>
  {#each $store.providers.recommended.concat($store.providers.others) as p}
    <option value={p.id}>{p.name}</option>
  {/each}
</select>
<input type="password" value={$store.apiKey} on:input={(e) => store.setApiKey(e.currentTarget.value)} />
<button disabled={!$store.canSave} on:click={() => store.save()}>Save</button>
```

## Vanilla

```ts
const stop = store.subscribe((state) => render(state));
```

## License

MIT
