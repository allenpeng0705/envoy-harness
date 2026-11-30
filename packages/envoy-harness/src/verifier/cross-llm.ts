/**
 * Local LLM-backed cross-verify for hosts without a second adapter.
 *
 * Design §12.4 cross-source prefers a different model/runtime.
 * On CLI/ACP we use the cheaper verifier model as an independent
 * second opinion when `ENVOY_VERIFY_CROSS=1`.
 */

import type { ModelAdapter } from "../model.js";
import type { CrossVerifyFn } from "./cascade.js";
import { llmSource } from "./source-llm.js";

/** Build a CrossVerifyFn that asks `model` for a second opinion. */
export function llmCrossVerify(model: ModelAdapter): CrossVerifyFn {
  return async ({ result, objective }) => {
    const verdict = await llmSource({ result, objective, model });
    return [verdict];
  };
}
