/**
 * MCP (Model Context Protocol) client for the server.
 *
 * Speaks the Streamable HTTP transport only: JSON-RPC 2.0 over POST, responses
 * as JSON or SSE, `Mcp-Session-Id` kept across requests. stdio-only servers
 * cannot be reached from here (a bridge process would be required).
 *
 * Ported from the Open-claude frontend client and hardened for server use:
 * every request runs through the repo's connect-timeout fetch helper and tool
 * results are size-capped before they ever reach a model prompt.
 */
import { fetchWithConnectTimeout } from "../providers/streamIdle";
import type { McpAuthHooks } from "./oauthPending";

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;
  /** Extra request headers for the MCP endpoint. Values are secrets — never log or echo them. */
  headers?: Record<string, string>;
  enabled?: boolean;
  /** OAuth hooks for servers behind an authorization server; tokens stay in the hooks. */
  auth?: McpAuthHooks;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** A tool as offered to the model: flattened under a per-server safe name. */
export interface McpToolDef {
  serverId: string;
  serverName: string;
  name: string;
  functionName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CollectMcpToolsResult {
  tools: McpToolDef[];
  errors: string[];
  clients: Map<string, McpClient>;
}

export const MCP_CONNECT_TIMEOUT_MS = 10_000;
export const MCP_REQUEST_TIMEOUT_MS = 30_000;
/** Tool results are untrusted user-configured output — cap before prompt injection. */
export const MCP_TOOL_RESULT_MAX_CHARS = 50_000;
/** Tool-calling loop budget per response (matches the Open-claude donor). */
export const MAX_TOOL_ROUNDS = 5;

const PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function slug(value: string): string {
  return (
    String(value)
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "-")
      .replace(/^-+|-+$/g, "") || "server"
  );
}

export const mcpFunctionName = (server: { name: string }, toolName: string): string =>
  `${slug(server.name)}__${slug(toolName)}`.slice(0, 64);

export class McpClient {
  readonly url: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly auth: McpAuthHooks | null;
  private sessionId: string | null = null;
  private nextId = 1;
  serverInfo: Record<string, unknown> | null = null;

  constructor(
    url: string,
    options: { headers?: Record<string, string>; auth?: McpAuthHooks } = {}
  ) {
    this.url = url;
    this.extraHeaders = options.headers || {};
    this.auth = options.auth ?? null;
  }

  /** Sends one JSON-RPC request. On 401 it refreshes the token and retries once. */
  private async sendRpcRequest(
    id: number | string | undefined,
    method: string,
    params: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    timeoutMs = MCP_REQUEST_TIMEOUT_MS,
    accessToken?: string | null
  ): Promise<Response> {
    return await fetchWithConnectTimeout(
      this.url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          ...this.extraHeaders,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params === undefined ? {} : { params }),
          ...(id === undefined ? {} : { id }),
        }),
        signal,
      },
      timeoutMs
    );
  }

  async rpc(
    method: string,
    params: Record<string, unknown> | undefined,
    { signal, timeoutMs = MCP_REQUEST_TIMEOUT_MS, notification = false } = {}
  ): Promise<JsonRpcMessage | null> {
    const id = notification ? undefined : this.nextId++;
    const accessToken = this.auth ? await this.auth.getAccessToken().catch(() => null) : null;
    let response = await this.sendRpcRequest(id, method, params, signal, timeoutMs, accessToken);
    if (response.status === 401 && this.auth) {
      const refreshed = await this.auth.refreshAccessToken().catch(() => null);
      if (refreshed) {
        response = await this.sendRpcRequest(id, method, params, signal, timeoutMs, refreshed);
      }
    }
    const session = response.headers.get("Mcp-Session-Id");
    if (session) this.sessionId = session;
    if (notification) {
      if (!response.ok) throw new Error(`MCP server returned ${response.status} for ${method}`);
      return null;
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`MCP server returned ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    if ((response.headers.get("content-type") || "").includes("text/event-stream")) {
      return await this.readSseResponse(response, id);
    }
    const message = (await response.json()) as JsonRpcMessage;
    if (message && message.id === id) return message;
    throw new Error("MCP server answered with an unrelated JSON-RPC message");
  }

  async connect(signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    const init = await this.rpc(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "claude-clone", version: "1.0.0" },
      },
      { signal, timeoutMs: MCP_CONNECT_TIMEOUT_MS }
    );
    if (init?.error) throw new Error(init.error.message || "MCP initialize failed");
    this.serverInfo = init?.result ?? null;
    await this.rpc("notifications/initialized", undefined, { signal, notification: true });
    return init?.result ?? null;
  }

  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    const result = await this.rpc("tools/list", {}, { signal });
    if (result?.error) throw new Error(result.error.message || "MCP tools/list failed");
    const tools = result?.result?.tools;
    return Array.isArray(tools) ? (tools as McpToolInfo[]) : [];
  }

  async callTool(name: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<string> {
    const result = await this.rpc("tools/call", { name, arguments: args ?? {} }, { signal });
    if (result?.error) throw new Error(result.error.message || "MCP tools/call failed");
    const content = result?.result?.content;
    const text = Array.isArray(content)
      ? content
          .map((part: any) => (part?.type === "text" ? part.text : `[${part?.type ?? "unknown"} content]`))
          .join("\n")
      : "";
    if (result?.result?.isError) throw new Error(text || "The tool reported an error");
    return text.length > MCP_TOOL_RESULT_MAX_CHARS
      ? `${text.slice(0, MCP_TOOL_RESULT_MAX_CHARS)}\n[truncated: tool result exceeded ${MCP_TOOL_RESULT_MAX_CHARS} characters]`
      : text;
  }

  private async readSseResponse(response: Response, id: number | string | undefined): Promise<JsonRpcMessage> {
    const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
    if (!reader) throw new Error("MCP stream response has no body");
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        if (done) break;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const message = parseDataLine(line, id);
          if (message) return message;
        }
      }
      // Flush any trailing line without a final newline.
      const trailing = parseDataLine(buffer, id);
      if (trailing) return trailing;
    } finally {
      reader.releaseLock();
    }
    throw new Error("MCP stream closed before answering the request");
  }
}

function parseDataLine(line: string, id: number | string | undefined): JsonRpcMessage | null {
  const trimmed = line.replace(/\r$/, "");
  if (!trimmed.startsWith("data:")) return null;
  let message: JsonRpcMessage;
  try {
    message = JSON.parse(trimmed.slice(5).trim()) as JsonRpcMessage;
  } catch {
    return null;
  }
  if (message.id !== id) return null;
  return message;
}

/** Connects every enabled server and flattens its tools into one callable list. */
export async function collectMcpTools(
  servers: McpServerConfig[],
  signal?: AbortSignal
): Promise<CollectMcpToolsResult> {
  const tools: McpToolDef[] = [];
  const errors: string[] = [];
  const clients = new Map<string, McpClient>();
  for (const server of servers.filter((item) => item && item.enabled !== false && /^https?:\/\//i.test(item.url))) {
    try {
      const client = new McpClient(server.url, { headers: server.headers || {}, auth: server.auth });
      await client.connect(signal);
      for (const tool of await client.listTools(signal)) {
        if (!tool?.name) continue;
        tools.push({
          serverId: server.id,
          serverName: server.name,
          name: tool.name,
          functionName: mcpFunctionName(server, tool.name),
          description: tool.description || "",
          inputSchema: tool.inputSchema || { type: "object", properties: {} },
        });
      }
      clients.set(server.id, client);
    } catch (error: any) {
      if (signal?.aborted) throw error;
      errors.push(`${server.name}: ${error?.message || String(error)}`);
    }
  }
  return { tools, errors, clients };
}
