/**
 * Shared OAuth 2.1 machinery for MCP server connections.
 *
 * Holds the in-memory pending-authorization-flow store (PKCE verifier + state
 * binding), the token endpoint helpers used by both the initial code exchange
 * and refresh grants, and the per-server auth hooks that the MCP client uses
 * to attach `Authorization: Bearer` tokens (RFC 6750 — header only, never the
 * URL). Refresh grants are single-flight per server and rotate refresh tokens
 * when the authorization server issues a new one (OAuth 2.1 requirement for
 * public clients).
 */
import { createHash, randomBytes } from "node:crypto";
import { fetchWithConnectTimeout } from "../providers/streamIdle";
import { getServerConfigById } from "./store";
import { clearOAuthTokens, getOAuthRecord, saveOAuthTokens } from "./oauthStore";

export class McpOAuthError extends Error {
  code: string;
  /** HTTP status the API routes should answer with. */
  httpStatus: number;
  /** Generic text safe to show on the public callback page (no echoes). */
  safeMessage: string;

  constructor(code: string, httpStatus: number, message: string, safeMessage?: string) {
    super(message);
    this.name = "McpOAuthError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.safeMessage = safeMessage ?? "Authorization failed. Try connecting again.";
  }
}

export const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;

/** One in-flight authorization: browser round-trip bound to a user + server. */
export interface PendingFlow {
  userId: string;
  serverId: string;
  verifier: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  redirectUri: string;
  /** RFC 8707 canonical MCP server URI sent with both OAuth requests. */
  resource: string;
  scope?: string;
  clientId: string;
  clientSecret?: string;
  /** RFC 9207: the authorization server requires `iss` in the response. */
  issRequired: boolean;
  createdAt: number;
}

const pendingFlows = new Map<string, PendingFlow>();

function sweepExpiredFlows(): void {
  const now = Date.now();
  for (const [state, flow] of pendingFlows) {
    if (now - flow.createdAt > OAUTH_PENDING_TTL_MS) pendingFlows.delete(state);
  }
}

export function putPendingFlow(state: string, flow: PendingFlow): void {
  sweepExpiredFlows();
  pendingFlows.set(state, flow);
}

/** Single-use consumption: the flow record is destroyed when read. */
export function consumePendingFlow(state: string): PendingFlow | null {
  const flow = pendingFlows.get(state);
  pendingFlows.delete(state);
  if (!flow) return null;
  if (Date.now() - flow.createdAt > OAUTH_PENDING_TTL_MS) return null;
  return flow;
}

export function base64url(input: Buffer): string {
  return input.toString("base64url");
}

/** RFC 8707 §2 canonical resource URI: lowercase scheme/host, no fragment, query, default port or trailing slash. */
export function canonicalResourceUri(serverUrl: string): string {
  const parsed = new URL(serverUrl);
  parsed.hash = "";
  parsed.search = "";
  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  if ((parsed.protocol === "https:" && parsed.port === "443") || (parsed.protocol === "http:" && parsed.port === "80")) {
    parsed.port = "";
  }
  return parsed.toString().replace(/\/+$/, "");
}

/** RFC 7636 §4.1-4.2: 43+ char verifier, S256 challenge. */
export function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge };
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  error?: unknown;
}

/**
 * POSTs a form-encoded grant to the token endpoint. Tokens flow only through
 * the parsed return value; request/response bodies are never logged.
 */
export async function tokenRequest(
  endpoint: string,
  body: Record<string, string>,
  signal?: AbortSignal
): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetchWithConnectTimeout(
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(body).toString(),
        signal,
      },
      30_000
    );
  } catch (error: any) {
    throw new McpOAuthError("OAUTH_TOKEN_FAILED", 502, `Token endpoint unreachable: ${error?.message || error}`);
  }
  let parsed: TokenResponse | null;
  try {
    parsed = (await response.json()) as TokenResponse;
  } catch {
    parsed = null;
  }
  if (!response.ok || !parsed || parsed.error) {
    const invalidGrant = parsed?.error === "invalid_grant";
    throw new McpOAuthError(
      invalidGrant ? "OAUTH_INVALID_GRANT" : "OAUTH_TOKEN_FAILED",
      invalidGrant ? 400 : 502,
      `Token endpoint returned ${response.status}${parsed?.error ? ` (${parsed.error})` : ""}`
    );
  }
  return parsed;
}

export interface McpAuthHooks {
  getAccessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<string | null>;
}

const inflightRefreshes = new Map<string, Promise<string | null>>();

/**
 * Bearer hooks for one MCP server binding. `getAccessToken` transparently
 * refreshes inside the 60s expiry skew; `refreshAccessToken` is what the MCP
 * client calls after a 401. `invalid_grant` clears the binding so the user
 * re-authorizes instead of looping on a dead refresh token.
 */
export function createAuthHooks(userId: string, serverId: string): McpAuthHooks {
  const refreshAccessToken = (): Promise<string | null> => {
    const existing = inflightRefreshes.get(serverId);
    if (existing) return existing;
    const task = refreshServerTokens(userId, serverId).finally(() => inflightRefreshes.delete(serverId));
    inflightRefreshes.set(serverId, task);
    return task;
  };
  return {
    getAccessToken: async (): Promise<string | null> => {
      let record;
      try {
        record = await getOAuthRecord(userId, serverId);
      } catch {
        return null;
      }
      if (!record?.accessToken) return null;
      if (record.expiresAt && Date.now() < record.expiresAt - 60_000) return record.accessToken;
      if (!record.refreshToken) return record.accessToken;
      return (await refreshAccessToken().catch(() => null)) ?? record.accessToken;
    },
    refreshAccessToken,
  };
}

async function refreshServerTokens(userId: string, serverId: string): Promise<string | null> {
  const record = await getOAuthRecord(userId, serverId);
  if (!record?.refreshToken) return null;
  const config = await getServerConfigById(userId, serverId).catch(() => null);
  if (!config || !record.tokenEndpoint) return null;

  const body: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: record.refreshToken,
    client_id: record.clientId ?? "",
    resource: canonicalResourceUri(config.url),
  };
  if (record.clientSecret) body.client_secret = record.clientSecret;

  try {
    const doc = await tokenRequest(record.tokenEndpoint, body);
    if (typeof doc.access_token !== "string" || !doc.access_token) return null;
    await saveOAuthTokens(userId, serverId, {
      accessToken: doc.access_token,
      // Rotation: keep the previous refresh token when none is returned.
      refreshToken: typeof doc.refresh_token === "string" ? doc.refresh_token : record.refreshToken,
      clientSecret: record.clientSecret ?? null,
      issuer: record.issuer ?? "",
      clientId: record.clientId ?? null,
      scope: typeof doc.scope === "string" ? doc.scope : record.scope ?? null,
      tokenEndpoint: record.tokenEndpoint,
      expiresIn: typeof doc.expires_in === "number" ? doc.expires_in : null,
    });
    return doc.access_token;
  } catch (error: any) {
    if (error instanceof McpOAuthError && error.code === "OAUTH_INVALID_GRANT") {
      await clearOAuthTokens(userId, serverId).catch(() => {});
    }
    return null;
  }
}
