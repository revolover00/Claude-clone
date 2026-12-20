/**
 * Bridge between the MCP client/store and the chat transports.
 *
 * Chat requests load the user's enabled MCP servers once, flatten their tools,
 * and hand them to the provider adapters in the right wire format:
 *  - Gemini: a `functionDeclarations` tool group appended to config.tools
 *  - OpenAI-compatible: `tools` + a `runToolCall` executor on the stream params
 */
import { collectMcpTools, type McpClient, type McpServerConfig, type McpToolDef } from "./client";
import { createAuthHooks } from "./oauthPending";
import { listBindings } from "./oauthStore";
import { getEnabledServerConfigs } from "./store";

export interface McpToolContext {
  tools: McpToolDef[];
  clients: Map<string, McpClient>;
  /** functionName → server display name (tool timeline label). */
  labels: Map<string, string>;
  /** Per-server connection failures ("<name>: <message>"). */
  errors: string[];
}

export interface McpToolCall {
  name: string;
  /** Gemini passes an object; OpenAI-compatible passes a JSON string. */
  arguments: unknown;
}

export async function loadMcpToolContext(
  userId: string | undefined,
  signal?: AbortSignal
): Promise<McpToolContext | null> {
  if (!userId) return null;
  let servers;
  try {
    servers = await getEnabledServerConfigs(userId);
  } catch (error: any) {
    console.warn("[MCP] Failed to load MCP servers:", error?.message || error);
    return null;
  }
  if (!servers.length) return null;
  // Servers with an OAuth binding get Bearer hooks so every transport can call
  // protected tools; binding lookup failure must not block plain servers.
  let serversWithAuth: McpServerConfig[] = servers;
  try {
    const bindings = await listBindings(userId);
    serversWithAuth = servers.map((server) => {
      const binding = bindings.get(server.id);
      return binding?.connected || binding?.issuer
        ? { ...server, auth: createAuthHooks(userId, server.id) }
        : server;
    });
  } catch {
    // Proceed without auth hooks; plain-header servers still work.
  }
  const { tools, errors, clients } = await collectMcpTools(serversWithAuth, signal);
  if (!tools.length) return null;
  const labels = new Map(tools.map((tool) => [tool.functionName, tool.serverName]));
  return { tools, clients, labels, errors };
}

export function toOpenAiToolDefs(tools: McpToolDef[]): unknown[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.functionName,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

/** Gemini declares types as enum names (OBJECT/STRING), so normalize schemas. */
export function toGeminiToolGroup(tools: McpToolDef[]) {
  return {
    functionDeclarations: tools.map((tool) => ({
      name: tool.functionName,
      description: tool.description,
      parameters: toGeminiSchema(tool.inputSchema, 0),
    })),
  };
}

const GEMINI_TYPE_NAMES = new Set([
  "string", "number", "integer", "boolean", "array", "object", "null",
]);

function toGeminiSchema(schema: unknown, depth: number): any {
  if (depth > 20 || typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return { type: "OBJECT" };
  }
  const source = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "type" && typeof value === "string" && GEMINI_TYPE_NAMES.has(value.toLowerCase())) {
      out.type = value.toUpperCase();
    } else if ((key === "properties" || key === "items" || key === "anyOf") && value && typeof value === "object") {
      out[key] = toGeminiSchema(value, depth + 1);
    } else if (key === "required" && Array.isArray(value)) {
      out.required = value;
    }
    // Unsupported keywords (format, additionalProperties, ...) are dropped.
  }
  if (out.type === "OBJECT" && out.properties && typeof out.properties === "object") {
    const props: Record<string, unknown> = {};
    for (const [name, child] of Object.entries(out.properties as Record<string, unknown>)) {
      props[name] = toGeminiSchema(child, depth + 1);
    }
    out.properties = props;
  }
  if (!out.type) out.type = "STRING";
  return out;
}

export interface ChatMcpIntegration {
  /** Gemini-format tool group appended to config.tools. */
  geminiToolGroup: unknown;
  /** Params for the OpenAI-compatible streamChat adapter. */
  openAiParams: {
    tools: unknown[];
    runToolCall: (call: { name: string; arguments: string }) => Promise<{ result: string; label: string } | string>;
  };
  /** Per-server connection failures as SSE warning strings. */
  warnings: string[];
  /** Routes a Gemini functionCall: MCP names execute here, the rest fall back. */
  dispatchFunctionCall(
    userId: string | undefined,
    call: { name: string; args: any },
    state: unknown,
    fallback: (uid: string | undefined, call: any, state: any) => Promise<any>
  ): Promise<any>;
}

/**
 * Collects the user's MCP tools once per chat request for both transports.
 * Returns null when nothing is configured or collection fails — chat must
 * degrade to no-MCP instead of erroring.
 */
export async function loadChatMcpIntegration(
  userId: string | undefined,
  signal?: AbortSignal
): Promise<ChatMcpIntegration | null> {
  try {
    const ctx = await loadMcpToolContext(userId, signal);
    if (!ctx) return null;
    return {
      geminiToolGroup: toGeminiToolGroup(ctx.tools),
      openAiParams: {
        tools: toOpenAiToolDefs(ctx.tools),
        runToolCall: (call) => runMcpToolCall(ctx, call, signal),
      },
      warnings: ctx.errors.map((error) => `MCP server unavailable: ${error}`),
      dispatchFunctionCall: async (uid, call, state, fallback) => {
        if (ctx.labels.has(call.name)) {
          const outcome = await runMcpToolCall(ctx, call, signal);
          if (typeof outcome === "string") return { result: outcome };
          return { result: outcome.result, skillName: outcome.label };
        }
        return fallback(uid, call, state);
      },
    };
  } catch (error: any) {
    if (!signal?.aborted) {
      console.warn("[MCP] Tool collection failed:", error?.message || error);
    }
    return null;
  }
}

/** Streams per-server connection warnings over an open SSE response. */
export function emitMcpWarnings(res: any, mcp: ChatMcpIntegration | null): void {
  for (const warning of mcp?.warnings ?? []) {
    res.write(`data: ${JSON.stringify({ warning })}\n\n`);
  }
}

/**
 * Executes one model tool call against the matching MCP server.
 * Returns the text to feed back to the model plus a display label; every
 * failure path returns a string result so the tool loop can continue.
 */
export async function runMcpToolCall(
  ctx: McpToolContext,
  call: McpToolCall,
  signal?: AbortSignal
): Promise<{ result: string; label: string } | string> {
  const tool = ctx.tools.find((item) => item.functionName === call.name);
  if (!tool) return `Unknown tool: ${call.name}`;
  const client = ctx.clients.get(tool.serverId);
  if (!client) return `The MCP server "${tool.serverName}" is unavailable.`;

  let args: Record<string, unknown> = {};
  if (typeof call.arguments === "string" && call.arguments.trim()) {
    try {
      args = JSON.parse(call.arguments);
    } catch {
      return `Invalid JSON arguments for tool ${call.name}.`;
    }
  } else if (call.arguments && typeof call.arguments === "object") {
    args = call.arguments as Record<string, unknown>;
  }

  try {
    const result = await client.callTool(tool.name, args, signal);
    return { result, label: tool.serverName };
  } catch (error: any) {
    if (signal?.aborted) throw error;
    return `Tool "${tool.name}" on server "${tool.serverName}" failed: ${error?.message || String(error)}`;
  }
}
