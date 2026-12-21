import { fetchWithConnectTimeout } from "./streamIdle";
import { MAX_TOOL_ROUNDS } from "../mcp/client";
import {
  buildReasoningPayload,
  formatOpenAIMessages,
  mapProviderError,
  readProviderRound,
  runToolCallRound,
  type ToolCallOutcome,
  type ToolCallRequest,
} from "./openaiWire";

export type { ToolCallRequest, ToolCallOutcome } from "./openaiWire";
export { buildReasoningPayload, formatOpenAIMessages, mapProviderError } from "./openaiWire";

export interface StreamChatParams {
  /** Any provider id from the registry (all OpenAI-compatible providers share this transport). */
  provider: string;
  endpoint: string;
  modelId: string;
  apiKey: string;
  messages: any[];
  config?: any;
  res: any;
  abortSignal?: AbortSignal;
  thinkingPlan?: { level: string; reason?: string };
  onInvalidKey?: () => Promise<void> | void;
  /** Idle-watchdog / connect-timeout overrides in ms (tests use tiny values). */
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Priority-ordered fallback keys; rotated past auth/quota/rate failures before the first token. */
  apiKeys?: Array<{ id?: string; label?: string; key: string }>;
  onKeyFailure?: (id: string, code: "KEY_INVALID" | "CREDITS_EXHAUSTED" | "RATE_LIMITED") => Promise<void> | void;
  /** OpenAI-format tool definitions offered to the model (e.g. MCP tools). */
  tools?: any[];
  /**
   * Executes a model tool call and returns the text fed back to the provider.
   * When absent, provider tool_calls are never requested (tools must be omitted too).
   */
  runToolCall?: (call: ToolCallRequest) => Promise<ToolCallOutcome | string>;
}

export async function streamOpenAICompatibleChat(params: StreamChatParams): Promise<void> {
  const { provider, endpoint, modelId, apiKey, res, abortSignal, thinkingPlan, onKeyFailure } = params;

  let conversationMessages: any[] = formatOpenAIMessages(params.messages, params.config?.systemInstruction);
  // Mutable payload flags: a 400 that rejects reasoning or tool parameters
  // flips them off and the request is retried without them.
  const payloadState = {
    includeReasoning: Boolean(thinkingPlan?.level),
    includeTools: Boolean(params.tools?.length && params.runToolCall),
  };

  const buildPayload = (): Record<string, any> => {
    const base: Record<string, any> = {
      model: modelId,
      messages: conversationMessages,
      stream: true,
    };
    if (payloadState.includeReasoning && thinkingPlan?.level) {
      Object.assign(base, buildReasoningPayload(provider, thinkingPlan.level));
    }
    if (payloadState.includeTools && params.tools?.length) {
      base.tools = params.tools;
    }
    return base;
  };

  // Priority-ordered fallback: rotate past auth (401/403), quota (402) and
  // rate (429) failures BEFORE the first streamed byte, so a spent key never
  // surfaces an error while another key can still answer this request.
  const candidates: Array<{ id?: string; key: string }> =
    params.apiKeys?.length ? params.apiKeys : [{ key: apiKey }];
  const startupFailure = (
    status: number
  ): "KEY_INVALID" | "CREDITS_EXHAUSTED" | "RATE_LIMITED" | null => {
    if (status === 401 || status === 403) return "KEY_INVALID";
    if (status === 402) return "CREDITS_EXHAUSTED";
    if (status === 429) return "RATE_LIMITED";
    return null;
  };

  const doFetch = (payload: Record<string, any>, key: string) =>
    fetchWithConnectTimeout(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
          ...(provider === "openrouter" ? { "HTTP-Referer": "https://aistudio.google.com", "X-Title": "Claude Clone" } : {}),
        },
        body: JSON.stringify(payload),
        signal: abortSignal,
      },
      params.connectTimeoutMs
    );

  // One fetch attempt: a 400 that rejects reasoning or tool parameters is
  // retried once without them (same recovery the runtime applies for reasoning).
  const fetchRound = async (key: string): Promise<{ done: true } | { response: Response }> => {
    let resp: Response;
    try {
      resp = await doFetch(buildPayload(), key);
    } catch (err: any) {
      // User-initiated abort (stop button): close quietly without an error event.
      if (abortSignal?.aborted || err?.name === "AbortError") {
        res.write("data: [DONE]\n\n");
        return { done: true };
      }
      const raw = String(err?.message || "Upstream connection error");
      const looksJson = raw.trim().startsWith("{");
      const mapped = looksJson ? mapProviderError(502, raw, modelId) : null;
      res.write(`data: ${JSON.stringify({ error: mapped?.error || raw, code: mapped?.code ?? 502 })}\n\n`);
      res.write("data: [DONE]\n\n");
      return { done: true };
    }

    if (!resp.ok && resp.status === 400) {
      const errText = await resp.text().catch(() => "");
      let stripped = false;
      if (payloadState.includeReasoning && /reasoning|unrecognized|unknown parameter|extra_fields/i.test(errText)) {
        payloadState.includeReasoning = false;
        stripped = true;
        res.write(`data: ${JSON.stringify({ warning: "Reasoning parameters rejected by model, retried without them" })}\n\n`);
      }
      if (payloadState.includeTools && /tool|function/i.test(errText)) {
        payloadState.includeTools = false;
        stripped = true;
        res.write(`data: ${JSON.stringify({ warning: "Tool definitions were rejected by the model, retried without them" })}\n\n`);
      }
      if (stripped) {
        try {
          resp = await doFetch(buildPayload(), key);
        } catch (err: any) {
          if (abortSignal?.aborted || err?.name === "AbortError") {
            res.write("data: [DONE]\n\n");
            return { done: true };
          }
          res.write(`data: ${JSON.stringify({ error: err?.message || "Upstream connection error", code: 502 })}\n\n`);
          res.write("data: [DONE]\n\n");
          return { done: true };
        }
      }
      // A still-failing response falls through to the rotation loop's error handling.
    }
    return { response: resp };
  };

  // Starts one model round with full key rotation. `done` means an SSE error
  // (or quiet abort) was already written and the response is over.
  const startRound = async (): Promise<{ done: true } | { response: Response }> => {
    let response: Response | null = null;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const outcome = await fetchRound(cand.key);
      if ("done" in outcome) return outcome;
      response = outcome.response;
      if (response.ok) return { response };
      const failure = startupFailure(response.status);
      if (!failure) break;
      // Notify even for the last candidate so a dead key is not retried next request.
      await onKeyFailure?.(cand.id || "", failure);
      if (i === candidates.length - 1) break;
      response = null; // rotate: the next candidate re-assigns it
    }
    if (!response) {
      res.write(`data: ${JSON.stringify({ error: "No API key could reach the provider", code: "KEY_MISSING", status: 400 })}\n\n`);
      res.write("data: [DONE]\n\n");
      return { done: true };
    }
    return { response };
  };

  for (let round = 0; ; round++) {
    const start = await startRound();
    if ("done" in start) return;
    const response = start.response;

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        res.write(`data: ${JSON.stringify({ error: "Invalid API key for provider", code: "KEY_INVALID", status: 400 })}\n\n`);
      } else if (response.status === 402) {
        res.write(`data: ${JSON.stringify({ error: "Credits exhausted or quota exceeded", code: "CREDITS_EXHAUSTED", status: 402 })}\n\n`);
      } else if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after") || "60";
        res.write(`data: ${JSON.stringify({ error: "Rate limit reached", code: "RATE_LIMITED", status: 429, retryAfter })}\n\n`);
      } else if (response.status === 404) {
        res.write(`data: ${JSON.stringify({ error: `Model '${modelId}' not found`, code: "MODEL_NOT_FOUND", status: 404 })}\n\n`);
      } else {
        const errBody = await response.text().catch(() => "");
        const mapped = mapProviderError(response.status, errBody, modelId);
        res.write(`data: ${JSON.stringify({ error: mapped.error, code: mapped.code, status: mapped.status, details: mapped.status === 400 ? undefined : errBody })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      return;
    }

    if (!response.body) {
      res.write(`data: ${JSON.stringify({ error: "No response body received from provider", code: 502 })}\n\n`);
      res.write("data: [DONE]\n\n");
      return;
    }

    const outcome = await readProviderRound(response, res, abortSignal, params.idleTimeoutMs);
    if (outcome.kind !== "completed") return;

    if (outcome.calls.length > 0 && params.runToolCall && round < MAX_TOOL_ROUNDS && !abortSignal?.aborted) {
      // Execute the calls and feed results back, then continue the conversation.
      const appended = await runToolCallRound({
        res,
        round,
        roundContent: outcome.roundContent,
        calls: outcome.calls,
        modelId,
        runToolCall: params.runToolCall,
        abortSignal,
      });
      if (abortSignal?.aborted) return;
      conversationMessages = [...conversationMessages, ...appended];
      continue;
    }

    // Final round: forward the held terminator and close.
    if (outcome.calls.length > 0 && params.runToolCall && round >= MAX_TOOL_ROUNDS) {
      res.write(`data: ${JSON.stringify({ warning: `Stopped after ${MAX_TOOL_ROUNDS} tool-calling rounds` })}\n\n`);
    }
    if (outcome.roundFinish && outcome.roundFinish !== "tool_calls") {
      res.write(`data: ${JSON.stringify({ finish: outcome.roundFinish })}\n\n`);
    }
    if (!outcome.sawTerminator && !abortSignal?.aborted) {
      res.write(
        `data: ${JSON.stringify({
          error: "The provider closed the stream before the response finished. Very long responses can be cut off — try again or split the task into smaller parts.",
          code: "STREAM_INTERRUPTED",
        })}\n\n`
      );
    }
    res.write("data: [DONE]\n\n");
    return;
  }
}
