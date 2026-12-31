/**
 * SubQ Savant returns its hidden reasoning as an encrypted `rt1.<version>.<base64>`
 * trace. The trace is useful to replay to SubQ, but it is ciphertext and must never be
 * shown as the model's thinking in the UI.
 */
const ENCRYPTED_TRACE = /^rt1\.\d+\.[A-Za-z0-9+/=_-]*$/;
const ENCRYPTED_TRACE_PREFIX = /^rt1\.\d+\./;
const PENDING_TRACE_PREFIX = /^rt1\.\d*\.?$/;

export function isSubqEncryptedReasoning(text: string): boolean {
  return ENCRYPTED_TRACE.test(text.trim());
}

export type ReasoningTraceClassification = "encrypted" | "pending" | "plain";

/**
 * Classifies a streaming thinking delta. Text is `"pending"` while it can still grow
 * into an encrypted trace, `"encrypted"` once it has the `rt1.<version>.` prefix, and
 * `"plain"` for ordinary reasoning text.
 */
export function classifySubqReasoning(text: string): ReasoningTraceClassification {
  const trimmed = text.trimStart();
  if (trimmed.length === 0) return "pending";
  if (ENCRYPTED_TRACE_PREFIX.test(trimmed)) return "encrypted";
  if ("rt1.".startsWith(trimmed) || PENDING_TRACE_PREFIX.test(trimmed)) return "pending";
  return "plain";
}
