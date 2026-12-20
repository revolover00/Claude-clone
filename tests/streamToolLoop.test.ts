import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { streamOpenAICompatibleChat, type ToolCallRequest } from "../server/lib/providers/streamChat";

/**
 * Tests for the provider tool-calling loop used to execute MCP tools on
 * OpenAI-compatible providers: tool_calls deltas are accumulated (never
 * forwarded), executed, and the results are fed back as a new model round.
 * The client must only ever see one finish/[DONE] pair for the whole exchange.
 */

const encoder = new TextEncoder();

function sseBody(chunks: string[]) {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(encoder.encode(chunks[i++]));
        return;
      }
      controller.close();
    },
  });
}

const TOOL_CALL_ROUND = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"weather__get_forecast","arguments":""}}]}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":\\"Berlin\\"}"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
  "data: [DONE]\n\n",
];

const FINAL_ROUND = [
  'data: {"choices":[{"delta":{"content":"Berlin is sunny"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
];

function makeMultiRoundFetch(rounds: string[][]) {
  const bodies: any[] = [];
  const spy = vi.spyOn(global, "fetch").mockImplementation(async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body));
    const idx = Math.min(bodies.length - 1, rounds.length - 1);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => null },
      body: sseBody(rounds[idx]),
    } as any;
  });
  return { spy, bodies };
}

const written = (res: { write: ReturnType<typeof vi.fn> }) =>
  res.write.mock.calls.map((c) => String(c[0])).join("");

function makeParams(res: any, extra: Record<string, unknown> = {}) {
  return {
    provider: "groq",
    endpoint: "https://api.groq.com/openai/v1/chat/completions",
    modelId: "gpt-oss-120b",
    apiKey: "test-key",
    messages: [{ role: "user", content: "weather?" }],
    config: {},
    res,
    abortSignal: new AbortController().signal,
    ...extra,
  } as any;
}

describe("streamOpenAICompatibleChat tool-calling loop", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("executes tool calls, feeds results back, and forwards a single terminator", async () => {
    const { bodies } = makeMultiRoundFetch([TOOL_CALL_ROUND, FINAL_ROUND]);
    const executor = vi.fn(async (call: ToolCallRequest) => {
      expect(call.name).toBe("weather__get_forecast");
      expect(JSON.parse(call.arguments)).toEqual({ city: "Berlin" });
      return { result: "72F and sunny", label: "weather" };
    });
    const res = { write: vi.fn(), headersSent: true, writableEnded: false };

    await streamOpenAICompatibleChat(
      makeParams(res, {
        tools: [
          {
            type: "function",
            function: {
              name: "weather__get_forecast",
              description: "Get the forecast",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        runToolCall: executor,
      })
    );

    expect(executor).toHaveBeenCalledTimes(1);
    expect(bodies.length).toBe(2);
    // Round 1 carries the tool definitions.
    expect(bodies[0].tools).toHaveLength(1);
    // Round 2 carries the assistant tool_calls + tool result messages.
    const msgs = bodies[1].messages;
    expect(msgs[msgs.length - 2].role).toBe("assistant");
    expect(msgs[msgs.length - 2].tool_calls[0].function.name).toBe("weather__get_forecast");
    expect(msgs[msgs.length - 1]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "72F and sunny",
    });

    const out = written(res);
    expect(out).toContain('"status":"executing"');
    expect(out).toContain('"status":"completed"');
    expect(out).toContain("Berlin is sunny");
    // Exactly one terminator pair: the tool round's finish/[DONE] are held back.
    expect(out.match(/"finish"/g)).toHaveLength(1);
    expect(out).toContain('"finish":"stop"');
    expect(out.match(/\[DONE\]/g)).toHaveLength(1);
    expect(out).not.toContain("STREAM_INTERRUPTED");
    expect(out).not.toContain('"error"');
  });

  it("feeds the executor error text back and still completes", async () => {
    makeMultiRoundFetch([TOOL_CALL_ROUND, FINAL_ROUND]);
    const res = { write: vi.fn(), headersSent: true, writableEnded: false };

    await streamOpenAICompatibleChat(
      makeParams(res, {
        tools: [{ type: "function", function: { name: "weather__get_forecast" } }],
        runToolCall: async () => {
          throw new Error("connection refused");
        },
      })
    );

    const out = written(res);
    expect(out).toContain('"status":"completed"');
    expect(out).not.toContain("STREAM_INTERRUPTED");
  });

  it("stops after the round cap instead of looping forever", async () => {
    const { spy } = makeMultiRoundFetch([TOOL_CALL_ROUND]);
    const res = { write: vi.fn(), headersSent: true, writableEnded: false };

    await streamOpenAICompatibleChat(
      makeParams(res, {
        tools: [{ type: "function", function: { name: "weather__get_forecast" } }],
        runToolCall: async () => ({ result: "still broken" }),
      })
    );

    // 5 rounds execute tools, then the 6th (capped) round streams to the end.
    expect(spy).toHaveBeenCalledTimes(6);
    const out = written(res);
    expect(out).toContain("Stopped after 5 tool-calling rounds");
    expect(out.match(/\[DONE\]/g)).toHaveLength(1);
    expect(out).not.toContain('"finish"');
    expect(out).not.toContain("STREAM_INTERRUPTED");
  });

  it("never requests tools when no executor is provided", async () => {
    const { bodies } = makeMultiRoundFetch([FINAL_ROUND]);
    const res = { write: vi.fn(), headersSent: true, writableEnded: false };

    await streamOpenAICompatibleChat(
      makeParams(res, {
        tools: [{ type: "function", function: { name: "weather__get_forecast" } }],
      })
    );

    expect(bodies[0].tools).toBeUndefined();
    const out = written(res);
    expect(out).toContain("Berlin is sunny");
    expect(out).toContain('"finish":"stop"');
  });
});
