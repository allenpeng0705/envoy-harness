/**
 * Resolve a cheaper verifier LLM than the worker (§12.3).
 *
 * Prefer `ENVOY_VERIFY_MODEL` / `ENVOY_VERIFY_PROVIDER`, then
 * provider-default cheap models, then an explicit override.
 * Falls back to the worker model only when no cheaper adapter
 * can be constructed (keeps ENVOY_VERIFY_LLM=1 usable).
 */

import {
  createProviderAdapter,
  DEFAULT_PROVIDER_MODELS,
  type ModelAdapter,
  type SupportedProvider,
} from "../llm/index.js";

/** Cheaper defaults than `DEFAULT_PROVIDER_MODELS` for §12.3. */
export const DEFAULT_VERIFIER_MODELS: Readonly<Record<string, string>> = {
  openai: "gpt-4.1-mini",
  anthropic: "claude-haiku-4-5",
  deepseek: "deepseek-flash",
  minimax: "MiniMax-M3.1-Flash",
  glm: "glm-4.7-flash",
  zhipu: "glm-4.7-flash",
  qwen: "qwen-flash",
  dashscope: "qwen-flash",
  ollama: "llama3.2",
};

export interface ResolveVerifyLlmModelOptions {
  /** Explicit adapter wins over env. */
  verifyLlmModel?: ModelAdapter;
  /** Worker adapter — last-resort fallback when ENVOY_VERIFY_LLM=1. */
  workerModel?: ModelAdapter;
  /** Worker provider hint (from CLI `--provider`). */
  workerProvider?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Build the verifier LLM adapter when LLM escalation is enabled.
 * Returns `undefined` when `ENVOY_VERIFY_LLM` is not `"1"` and no
 * explicit `verifyLlmModel` was passed.
 */
export function resolveVerifyLlmModel(
  opts: ResolveVerifyLlmModelOptions,
): ModelAdapter | undefined {
  if (opts.verifyLlmModel !== undefined) return opts.verifyLlmModel;

  const env = opts.env ?? process.env;
  if (env["ENVOY_VERIFY_LLM"] !== "1") return undefined;

  const providerRaw =
    env["ENVOY_VERIFY_PROVIDER"]?.trim() ||
    opts.workerProvider?.trim() ||
    "";
  const modelRaw = env["ENVOY_VERIFY_MODEL"]?.trim() || "";

  if (providerRaw.length > 0) {
    const provider = providerRaw.toLowerCase();
    const model =
      modelRaw.length > 0
        ? modelRaw
        : (DEFAULT_VERIFIER_MODELS[provider] ??
          DEFAULT_PROVIDER_MODELS[provider]);
    try {
      return createProviderAdapter({
        provider: provider as SupportedProvider,
        ...(model !== undefined ? { model } : {}),
        env,
      });
    } catch {
      // Missing key / unknown provider → fall through to worker.
    }
  }

  // Provider unknown but model id set — try worker provider only.
  if (modelRaw.length > 0 && opts.workerProvider) {
    try {
      return createProviderAdapter({
        provider: opts.workerProvider.toLowerCase() as SupportedProvider,
        model: modelRaw,
        env,
      });
    } catch {
      // fall through
    }
  }

  return opts.workerModel;
}
