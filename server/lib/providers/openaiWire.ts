/**
 * Wire-level pieces of the OpenAI-compatible chat transport, split out of
 * streamChat.ts to keep files small: message/reasoning formatting, provider
 * error mapping, per-round SSE reading (with tool-call accumulation), and the
 * tool execution round whose results are fed back to the provider.
 */
import { randomUUID } from "node:crypto";
import { readWithIdleTimeout, STREAM_IDLE_TIMEOUT_MS } from "./streamIdle";

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolCallOutcome {
  result: string;
  /** Display label for the tool timeline (e.g. the MCP server name). */
  label?: string;
}

export interface AccumulatedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export function formatOpenAIMessages(messages: any[], systemInstruction?: string): any[] {
  const formatted: any[] = [];
  if (systemInstruction) {
    formatted.push({ role: "system", content: systemInstruction });
  }

  for (const msg of messages) {
    const role = msg.role === "model" || msg.role === "assistant" ? "assistant" : "user";
    let content = "";
    if (typeof msg.content === "string") {
      content = msg.content;
    } else if (Array.isArray(msg.parts)) {
      content = msg.parts.map((p: any) => p.text || "").join("");
    }
    formatted.push({ role, content });
  }

  return formatted;
}

export function buildReasoningPayload(provider: string, level: string): Record<string, any> {
  const effort = level === "low" || level === "medium" || level === "high" ? level : "medium";
  if (provider === "groq") {
    return {
      reasoning_format: "parsed",
      reasoning_effort: effort,
    };
  }
  if (provider === "openrouter" || provider === "ollama") {
    return {
      reasoning: { effort },
    };
  }
  if (provider === "openai" || provider === "xai") {
    return { reasoning_effort: effort };
  }
  // Other providers reject unknown body fields, so no reasoning hints are sent.
  return {};
}

/**
 * Turns a raw provider error body into a friendly SSE error event.
 * Groq/OpenAI-style bodies: {"error":{"message":"...","code":"model_decommissioned"}}.
 * Decommissioned/unknown models map to MODEL_NOT_FOUND (404) so clients show
 * "model retired" instead of raw JSON, and never treat a 400 as a 5xx.
 */
export function mapProviderError(
  status: number,
  body: string,
  modelId: string
): { error: string; code: string | number; status: number } {
  let message = "";
  let innerCode: any = null;
  try {
    const parsed = JSON.parse(body);
    const e = parsed?.error ?? parsed;
    if (typeof e?.message === "string") message = e.message;
    if (e?.code !== undefined && e?.code !== null) innerCode = e.code;
  } catch {
    const m = body.match(/"message"\s*:\s*"([^"]{5,400})"/);
    if (m) message = m[1];
  }

  const retired =
    innerCode === "model_decommissioned" ||
    innerCode === "model_not_found" ||
    /decommissioned|no longer supported|has been retired|not found/i.test(message);
  if (retired || status === 404) {
    return {
      error: message || `Model '${modelId}' is no longer available`,
      code: "MODEL_NOT_FOUND",
      status: 404,
    };
  }
  if (status === 400) {
    return { error: message || "Provider rejected the request", code: "INVALID_REQUEST", status: 400 };
  }
  return {
    error: message ? `Provider error: ${message}` : `Provider error (${status})`,
    code: status,
    status,
  };
}

export type RoundOutcome =
  | { kind: "aborted" }
  | { kind: "error" }
  | {
      kind: "completed";
      /** A real completion carries upstream [DONE] or a finish_reason; a close
       * with neither means the provider cut the stream mid-generation. */
      sawTerminator: boolean;
      roundFinish: string | null;
      roundContent: string;
      calls: AccumulatedToolCall[];
    };

/**
 * Streams one round of the provider SSE response. Tool-call deltas are
 * accumulated (never forwarded); thinking and content tokens stream straight
 * through to the client.
 */
export async function readProviderRound(
  response: Response,
  res: any,
  abortSignal: AbortSignal | undefined,
  idleTimeoutMs?: number
): Promise<RoundOutcome> {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawTerminator = false;
  let roundFinish: string | null = null;
  let roundContent = "";
  const toolAccum: Array<AccumulatedToolCall | undefined> = [];
  let sawUpstreamDone = false;

  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS);
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) continue;

        const dataStr = trimmed.slice(5).trim();
        if (dataStr === "[DONE]") {
          sawTerminator = true;
          sawUpstreamDone = true;
          break;
        }

        try {
          const parsed = JSON.parse(dataStr);
          const choice = parsed.choices?.[0];
          const delta = choice?.delta;

          if (delta) {
            const thinking = delta.reasoning || delta.thinking;
            if (thinking) {
              res.write(`data: ${JSON.stringify({ thinking })}\n\n`);
            }
            if (delta.content) {
              roundContent += delta.content;
              res.write(`data: ${JSON.stringify({ token: delta.content })}\n\n`);
            }
            for (const tc of delta.tool_calls ?? []) {
              const idx = Number.isInteger(tc?.index) ? tc.index : 0;
              while (toolAccum.length <= idx) toolAccum.push(undefined);
              if (!toolAccum[idx]) toolAccum[idx] = { id: "", name: "", arguments: "" };
              if (tc.id) toolAccum[idx]!.id = tc.id;
              if (tc.function?.name) toolAccum[idx]!.name += tc.function.name;
              if (tc.function?.arguments) toolAccum[idx]!.arguments += tc.function.arguments;
            }
          }

          if (choice?.finish_reason) {
            sawTerminator = true;
            roundFinish = choice.finish_reason;
          }
        } catch {
          // Ignore incomplete chunk parse error
        }
      }
      if (sawUpstreamDone) break;
    }
  } catch (streamErr: any) {
    if (abortSignal?.aborted) return { kind: "aborted" };
    res.write(`data: ${JSON.stringify({ error: streamErr.message || "Stream interrupted", code: streamErr.code ?? 500 })}\n\n`);
    res.write("data: [DONE]\n\n");
    return { kind: "error" };
  }

  return {
    kind: "completed",
    sawTerminator,
    roundFinish,
    roundContent,
    calls: toolAccum.filter((call): call is AccumulatedToolCall => Boolean(call?.name)),
  };
}

/**
 * Executes the accumulated tool calls, emitting the same tool timeline events
 * as the Gemini path, and returns the messages to append to the conversation
 * (assistant tool_calls + one tool result per call).
 */
export async function runToolCallRound(opts: {
  res: any;
  round: number;
  roundContent: string;
  calls: AccumulatedToolCall[];
  modelId: string;
  runToolCall?: (call: ToolCallRequest) => Promise<ToolCallOutcome | string>;
  abortSignal?: AbortSignal;
}): Promise<Array<Record<string, unknown>>> {
  const { res, round, roundContent, calls, modelId, runToolCall, abortSignal } = opts;
  const callIds = calls.map((call, i) => call.id || `${modelId}-r${round}-c${i}`);
  const appended: Array<Record<string, unknown>> = [
    {
      role: "assistant",
      content: roundContent || null,
      tool_calls: calls.map((call, i) => ({
        id: callIds[i],
        type: "function",
        function: { name: call.name, arguments: call.arguments || "{}" },
      })),
    },
  ];

  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const toolEventId = randomUUID();
    res.write(`data: ${JSON.stringify({ tool: { id: toolEventId, name: call.name, status: "executing" } })}\n\n`);
    let outcome: ToolCallOutcome | string;
    try {
      outcome = await runToolCall!({ id: call.id, name: call.name, arguments: call.arguments });
    } catch (err: any) {
      if (abortSignal?.aborted) return appended;
      outcome = `Tool error: ${err?.message || String(err)}`;
    }
    const text = typeof outcome === "string" ? outcome : outcome.result;
    const label = typeof outcome === "string" ? undefined : outcome.label;
    res.write(`data: ${JSON.stringify({ tool: { id: toolEventId, name: call.name, skill: label, status: "completed" } })}\n\n`);
    appended.push({ role: "tool", tool_call_id: callIds[i], content: text });
  }

  return appended;
}
