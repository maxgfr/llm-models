// llm-connect: connect a web app to an LLM provider through the AI SDK.
// No UI framework here (see llm-connect/react), and no SDK imported eagerly:
// each one loads on demand (loadModel) or through llm-connect/providers/*.
// Speech to text: `transcribe` with the provider's model, or llm-connect/whisper in the page.
// webslm runs a model in the page, with no server and no key (providers/webslm, imported on use).

export type { InputModality, SlimCatalog, SlimModel, SlimProvider } from "llm-models/catalog";
export {
  acceptsInput,
  CALLABLE_NPM,
  defaultModelOf,
  filterCatalogModels,
  INPUT_MODALITIES,
  inputsOf,
} from "llm-models/catalog";
export {
  type CallCheck,
  type CallOptions,
  type CallOptionsInput,
  type CallProblem,
  type CallProblemCode,
  callOptions,
  callProblem,
  LlmCallError,
  refusalOf,
  type Sampling,
  type StopReason,
  stopReasonOf,
} from "./call.js";
export {
  type Capabilities,
  type CapabilityOverride,
  type CatalogModelInfo,
  KNOWN_ANTHROPIC_MODELS,
  type ModelCost,
  type ResolveCapabilitiesInput,
  resolveCapabilities,
  SAMPLING_PARAMS,
  type SamplingParam,
  type WebSearchVariant,
} from "./capabilities.js";
export {
  type CatalogSource,
  clearCatalogCache,
  DEFAULT_PROVIDER_META,
  DEFAULT_RECOMMENDED,
  type LiveCatalogOptions,
  liveCatalog,
  loadCatalog,
  type ProviderMeta,
  providerMeta,
  splitProviders,
} from "./catalog-client.js";
export {
  type ConnectionFailureReason,
  type ConnectionResult,
  type ListModelsOptions,
  listEndpointModels,
  type TestConnectionOptions,
  testConnection,
} from "./connection.js";
export {
  EFFORTS,
  type Effort,
  type EffortWire,
  effortLevels,
  effortWire,
  modelKey,
  usableEffort,
} from "./effort.js";
export {
  describeError,
  type LlmError,
  type LlmErrorCode,
  maskedErrorStatus,
  scrubSecret,
} from "./errors.js";
export {
  ANTHROPIC_BROWSER_HEADER,
  type FetchLike,
  type GuardedFetchOptions,
  guardedFetch,
} from "./fetch.js";
export {
  type Argon2WorkerOption,
  createKeyVault,
  type KeyVault,
  KeyVaultError,
  type KeyVaultErrorCode,
  type KeyVaultOptions,
  type KeyVaultState,
  type UnlockOptions,
} from "./key-vault.js";
export {
  browserLanguage,
  DEFAULT_LANGUAGE,
  languageName,
  RESPONSE_LANGUAGES,
  type ResponseLanguage,
  toLanguageCode,
} from "./language.js";
export { createModel, loadModel, type ModelOptions, providerNameOf } from "./model.js";
export {
  LABELS,
  SEALED_FORMAT_VERSION,
  VAULT_ARGON2ID,
  VAULT_FORMAT_VERSION,
} from "./pqbox.js";
export {
  anthropicBaseUrl,
  baseUrlOf,
  DEFAULT_BASE_URLS,
  isAnthropicHost,
  modelIdOf,
  type ProviderKind,
  providerKindOf,
} from "./provider-kind.js";
export {
  clearProviders,
  fromSDK,
  getProvider,
  hasProvider,
  OPENAI_DEFAULT_BASE_URL,
  type ProviderConfig,
  type ProviderFactory,
  registerProvider,
  registerProviders,
  requireProvider,
  resolveAlias,
} from "./registry.js";
export {
  isSealedRecord,
  type SealedRecord,
  type SealedStore,
  SealedStoreError,
  type SealedStoreErrorCode,
  type SealedStoreOptions,
  SealedStoreUnavailable,
  sealedStore,
} from "./sealed-store.js";
export { type SecureStorageOptions, secureStorage } from "./secure-storage.js";
export {
  activeKey,
  canSave,
  canTest,
  ENDPOINT_PRESETS,
  type EndpointPreset,
  type EndpointProblem,
  endpointProblem,
  isConfigured,
  isLoopbackHost,
  isWebslmDraft,
  type LlmDraft,
  type LlmSettings,
  validateEndpoint,
} from "./settings.js";
export {
  type SettingsStorage,
  type StoredSettings,
  type WebStorageOptions,
  webStorage,
} from "./storage.js";
export {
  type CatalogStatus,
  createLlmSettingsStore,
  type LlmSettingsState,
  type LlmSettingsStore,
  type LlmStoreOptions,
  type SaveResult,
} from "./store.js";
export {
  joinWords,
  looksLikeWords,
  segmentsFromWords,
  type Transcript,
  type TranscriptInput,
  type TranscriptPiece,
  toTranscript,
  toWebVtt,
  type WordTimings,
  wordsFromSegments,
} from "./transcript.js";
export {
  type AudioInput,
  DEFAULT_TRANSCRIPTION_MODELS,
  loadTranscriptionModel,
  type TranscribeOptions,
  type TranscriptionModelOptions,
  type TranscriptionProblem,
  type TranscriptionProblemCode,
  type TranscriptionSdk,
  type TranscriptionTarget,
  transcribe,
  transcriptionProblem,
  transcriptionTargetOf,
} from "./transcription.js";
export {
  defaultKeyName,
  migrateToVault,
  type VaultStorageOptions,
  vaultStorage,
} from "./vault-storage.js";
export { WEB_SEARCH_TOOL, type WebSearchOptions, webSearchTools } from "./web-search.js";
export {
  isWebslm,
  isWebslmModel,
  type SearchWebslmOptions,
  searchWebslmModels,
  WEBSLM_NPM,
  WEBSLM_PROVIDER_ID,
  WEBSLM_PROVIDER_NAME,
  type WebslmCatalogOptions,
  type WebslmLoadable,
  type WebslmModule,
  type WebslmProgress,
  webslmCatalogProvider,
} from "./webslm.js";
