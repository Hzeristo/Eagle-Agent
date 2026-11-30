export { createGeminiBackend } from "./factory.js";
export type {
  GeminiBackendConfig,
  GeminiBackendDependencies,
} from "./factory.js";
export {
  createGeminiDigestGenerator,
  type GeminiDigestGeneratorConfig,
} from "./title.js";
export type { GeminiTransport } from "./transport.js";
export type { buildGeminiRequest } from "./request.js";
export {
  ForegroundInteractionNotResumableError,
  GeminiProtocolError,
  GeminiRunError,
  geminiFailure,
} from "./errors.js";
