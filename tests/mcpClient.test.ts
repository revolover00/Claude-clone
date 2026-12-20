import { describe, it, expect, afterEach } from "vitest";
import {
  McpClient,
  collectMcpTools,
  mcpFunctionName,
  MCP_TOOL_RESULT_MAX_CHARS,
} from "../server/lib/mcp/client";

const json = (value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json", ...headers },
  });
const sse = (text: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(text);
        for (let index = 0; index < bytes.length; index += 4) {
          controller.enqueue(bytes.slice(index, index + 4));
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
const rpcResult = (id: unknown, result: Record<string, unknown>) => ({ jsonrpc: "2.0", id, result });

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("McpClient", () => {
  it("speaks JSON-RPC over Streamable HTTP and keeps the session header", async () => {
    const calls: Array<{ url: any; headers: any; body: any }> = [];
    globalThis.fetch = (async (url: any, options: any) => {
      const body = JSON.parse(options.body);
      calls.push({ url, headers: options.headers, body });
      if (body.method === "initialize") {
        return json(rpcResult(body.id, { protocolVersion: "2025-06-18", serverInfo: { name: "fixture", version: "1" } }), {
          "Mcp-Session-Id": "sess-1",
        });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return json(rpcResult(body.id, { tools: [{ name: "add_numbers", inputSchema: { type: "object" } }] }));
    }) as any;

    const client = new McpClient("http://mcp.test/mcp");
    const info = await client.connect();
    expect((info as any)?.serverInfo?.name).toBe("fixture");
    const tools = await client.listTools();
    expect(tools[0].name).toBe("add_numbers");
    expect(calls[0].body.params.protocolVersion).toBe("2025-06-18");
    expect(calls[0].headers.Accept).toBe("application/json, text/event-stream");
    expect(calls[1].body.method).toBe("notifications/initialized");
    expect(calls[1].body.id).toBeUndefined();
    expect(calls[2].headers["Mcp-Session-Id"]).toBe("sess-1");
  });

  it("parses SSE responses and ignores unrelated messages", async () => {
    globalThis.fetch = (async () =>
      sse(
        'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"jsonrpc":"2.0","id":99,"result":{"wrong":true}}\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"ok"}]}}\n\n'
      )) as any;
    const result = await new McpClient("http://mcp.test/mcp").rpc("tools/list", {});
    expect(result?.result?.tools).toEqual([{ name: "ok" }]);
  });

  it("surfaces HTTP, JSON-RPC and tool-level errors", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as any;
    await expect(new McpClient("http://mcp.test/mcp").rpc("tools/list", {})).rejects.toThrow(/500/);

    globalThis.fetch = (async (url: any, options: any) =>
      json({ jsonrpc: "2.0", id: JSON.parse(options.body).id, error: { message: "bad init" } })) as any;
    await expect(new McpClient("http://mcp.test/mcp").connect()).rejects.toThrow(/bad init/);

    globalThis.fetch = (async (url: any, options: any) =>
      json(rpcResult(JSON.parse(options.body).id, { isError: true, content: [{ type: "text", text: "tool exploded" }] }))) as any;
    await expect(new McpClient("http://mcp.test/mcp").callTool("x", {})).rejects.toThrow(/tool exploded/);

    globalThis.fetch = (async (url: any, options: any) =>
      json(rpcResult(JSON.parse(options.body).id, { content: [{ type: "text", text: "7" }, { type: "image" }] }))) as any;
    expect(await new McpClient("http://mcp.test/mcp").callTool("x", {})).toBe("7\n[image content]");
  });

  it("truncates oversized tool results before they reach a prompt", async () => {
    globalThis.fetch = (async (url: any, options: any) =>
      json(rpcResult(JSON.parse(options.body).id, { content: [{ type: "text", text: "x".repeat(MCP_TOOL_RESULT_MAX_CHARS + 10) }] }))) as any;
    const result = await new McpClient("http://mcp.test/mcp").callTool("big", {});
    expect(result.length).toBeLessThan(MCP_TOOL_RESULT_MAX_CHARS + 200);
    expect(result).toContain("[truncated");
  });
});

describe("collectMcpTools", () => {
  it("skips disabled servers, reports failures and rethrows aborts", async () => {
    const servers = [
      { id: "off", name: "Off", url: "http://off.test/mcp", enabled: false },
      { id: "bad", name: "Bad Server", url: "http://bad.test/mcp" },
    ];
    globalThis.fetch = (async () => {
      throw new Error("boom");
    }) as any;
    const failed = await collectMcpTools(servers);
    expect(failed.tools).toEqual([]);
    expect(failed.errors).toEqual(["Bad Server: boom"]);

    const controller = new AbortController();
    controller.abort();
    await expect(collectMcpTools(servers, controller.signal)).rejects.toThrow(/boom/);
  });

  it("collects tools from healthy servers under safe function names", async () => {
    globalThis.fetch = (async (url: any, options: any) => {
      const body = JSON.parse(options.body);
      if (body.method === "initialize") return json(rpcResult(body.id, { serverInfo: { name: "fixture" } }));
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return json(rpcResult(body.id, { tools: [{ name: "add_numbers", description: "Add", inputSchema: { type: "object" } }] }));
    }) as any;
    const ok = await collectMcpTools([{ id: "a", name: "Fixture", url: "http://ok.test/mcp" }]);
    expect(ok.errors).toEqual([]);
    expect(ok.tools[0].functionName).toBe("fixture__add_numbers");
    expect(ok.tools[0].serverId).toBe("a");
    expect(ok.clients.has("a")).toBe(true);
  });
});

describe("mcpFunctionName", () => {
  it("slugs names and caps provider-safe length", () => {
    expect(mcpFunctionName({ name: "My Server!" }, "Add Numbers")).toBe("my-server__add-numbers");
    expect(mcpFunctionName({ name: "x".repeat(80) }, "y".repeat(80)).length).toBe(64);
  });
});
