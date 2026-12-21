import { Router, Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { McpClient } from "../lib/mcp/client";
import { completeOAuth, startOAuth } from "../lib/mcp/oauthFlow";
import { McpOAuthError } from "../lib/mcp/oauthPending";
import { clearOAuthTokens, listBindings, type OAuthBinding } from "../lib/mcp/oauthStore";
import {
  listServers,
  getServerConfigById,
  createServer,
  updateServer,
  deleteServer,
  validateServerInput,
} from "../lib/mcp/store";

const router = Router();

function unauthorized(res: Response) {
  res.status(401).json({ error: "Authentication required", code: "AUTH_HEADER_MISSING" });
}

// GET /api/mcp — list the user's MCP servers (header values are never returned)
router.get("/", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return unauthorized(res);
  try {
    const servers = await listServers(userId);
    let bindings: Map<string, OAuthBinding>;
    try {
      bindings = await listBindings(userId);
    } catch {
      bindings = new Map();
    }
    res.json(
      servers.map((server) => ({
        ...server,
        oauth:
          bindings.get(server.id) ??
          ({ connected: false, issuer: null, clientId: null, scope: null, expiresAt: null } satisfies OAuthBinding),
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to list MCP servers" });
  }
});

// POST /api/mcp — add an MCP server
router.post("/", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return unauthorized(res);
  const validated = validateServerInput(req.body);
  if (validated.error) {
    res.status(400).json({ error: validated.error, code: "INVALID_REQUEST" });
    return;
  }
  try {
    const server = await createServer(userId, {
      name: validated.name!,
      url: validated.url!,
      headers: validated.headers,
    });
    res.status(201).json(server);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "Failed to create MCP server", code: "INVALID_REQUEST" });
  }
});

// PUT /api/mcp/:id — update name/url/enabled/headers
router.put("/:id", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return unauthorized(res);
  const patch: {
    name?: string;
    url?: string;
    enabled?: boolean;
    headers?: Record<string, string>;
  } = {};
  if (req.body.name !== undefined) {
    const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
    if (!name || name.length > 80) {
      res.status(400).json({ error: "Server name must be 1-80 characters.", code: "INVALID_REQUEST" });
      return;
    }
    patch.name = name;
  }
  if (req.body.url !== undefined) {
    const url = typeof req.body.url === "string" ? req.body.url.trim() : "";
    if (!/^https?:\/\//i.test(url) || url.length > 2048) {
      res.status(400).json({ error: "Server URL must start with http:// or https://.", code: "INVALID_REQUEST" });
      return;
    }
    patch.url = url;
  }
  if (req.body.headers !== undefined) {
    const validated = validateServerInput({ name: "x", url: "http://placeholder", headers: req.body.headers });
    if (validated.error) {
      res.status(400).json({ error: validated.error, code: "INVALID_REQUEST" });
      return;
    }
    patch.headers = validated.headers;
  }
  if (req.body.enabled !== undefined) patch.enabled = Boolean(req.body.enabled);
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: "Nothing to update.", code: "INVALID_REQUEST" });
    return;
  }
  try {
    const server = await updateServer(userId, req.params.id, patch);
    if (!server) {
      res.status(404).json({ error: "MCP server not found" });
      return;
    }
    res.json(server);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to update MCP server" });
  }
});

// DELETE /api/mcp/:id
router.delete("/:id", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return unauthorized(res);
  try {
    const deleted = await deleteServer(userId, req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "MCP server not found" });
      return;
    }
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to delete MCP server" });
  }
});

// POST /api/mcp/:id/test — connect and list tools; reports exact failures
router.post("/:id/test", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return unauthorized(res);
  try {
    const config = await getServerConfigById(userId, req.params.id);
    if (!config) {
      res.status(404).json({ error: "MCP server not found" });
      return;
    }
    const client = new McpClient(config.url, { headers: config.headers });
    await client.connect();
    const tools = await client.listTools();
    res.json({
      ok: true,
      serverInfo: client.serverInfo,
      tools: tools.slice(0, 50).map((tool) => ({ name: tool.name, description: tool.description || "" })),
      toolCount: tools.length,
    });
  } catch (err: any) {
    res.json({ ok: false, error: err?.message || "Connection failed" });
  }
});

// POST /api/mcp/:id/oauth/start — begin the authorization flow; returns the
// URL the browser must open. The `state` param binds the callback to this user.
router.post("/:id/oauth/start", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return unauthorized(res);
  try {
    const config = await getServerConfigById(userId, req.params.id);
    if (!config) {
      res.status(404).json({ error: "MCP server not found" });
      return;
    }
    const clientId = typeof req.body?.clientId === "string" ? req.body.clientId.trim() : undefined;
    const clientSecret = typeof req.body?.clientSecret === "string" ? req.body.clientSecret.trim() : undefined;
    const { authorizationUrl } = await startOAuth(userId, config, { clientId, clientSecret });
    res.json({ authorizationUrl });
  } catch (err: any) {
    if (err instanceof McpOAuthError) {
      res.status(err.httpStatus).json({ error: err.safeMessage, code: err.code });
      return;
    }
    res.status(500).json({ error: "Failed to start authorization" });
  }
});

// DELETE /api/mcp/:id/oauth — drop the stored tokens (does not revoke remotely)
router.delete("/:id/oauth", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return unauthorized(res);
  try {
    await clearOAuthTokens(userId, req.params.id);
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to disconnect" });
  }
});

const CALLBACK_PAGE = (ok: boolean, message: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>MCP authorization</title>` +
  `<style>body{font-family:system-ui,sans-serif;background:#1a1a1a;color:#eee;` +
  `display:grid;place-items:center;height:100vh;margin:0}p{max-width:32rem;text-align:center}</style></head>` +
  `<body><p>${ok ? "✅" : "❌"} ${message}</p></body></html>`;

/**
 * Public OAuth callback (browser navigation carries no Bearer token). The
 * `state` parameter is the only binding to the user + server; failures only
 * ever echo the generic safe message, never query values.
 */
export const oauthCallbackRouter = Router();

oauthCallbackRouter.get("/oauth/callback", async (req, res) => {
  const state = typeof req.query.state === "string" ? req.query.state : "";
  if (!state) {
    res.status(400).send(CALLBACK_PAGE(false, "Missing authorization state."));
    return;
  }
  try {
    await completeOAuth(state, req.query as Record<string, unknown>);
    res.status(200).send(CALLBACK_PAGE(true, "Server connected. You can close this window."));
  } catch (err: any) {
    const safe = err instanceof McpOAuthError ? err.safeMessage : "Authorization failed. Try connecting again.";
    res.status(err instanceof McpOAuthError ? err.httpStatus : 500).send(CALLBACK_PAGE(false, safe));
  }
});

export default router;
