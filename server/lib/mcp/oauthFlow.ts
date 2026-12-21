/**
 * MCP OAuth 2.1 stateful flow: `startOAuth` probes the MCP server for a 401
 * challenge, discovers the authorization server via `oauth.ts`, ensures a
 * client id exists (manual → dynamic registration, RFC 7591), and returns the
 * browser authorization URL (PKCE S256, RFC 8707 `resource`, opaque `state`).
 * `completeOAuth` validates the callback (`state` single-use, RFC 9207 `iss`),
 * exchanges the code, and stores the tokens encrypted via `oauthStore`.
 *
 * Client ID Metadata Documents are intentionally not supported (they require
 * hosting a public HTTPS metadata document); manual client ids or dynamic
 * registration cover real deployments.
 */
import { randomBytes } from "node:crypto";
import { fetchWithConnectTimeout } from "../providers/streamIdle";
import type { McpServerConfig } from "./client";
import {
  fetchAuthorizationServerMetadata,
  fetchProtectedResourceMetadata,
  LOOPBACK_ORIGIN,
  parseWwwAuthenticate,
  resolveRedirectUri,
} from "./oauth";
import {
  base64url,
  canonicalResourceUri,
  consumePendingFlow,
  createPkce,
  McpOAuthError,
  putPendingFlow,
  tokenRequest,
} from "./oauthPending";
import { saveOAuthTokens } from "./oauthStore";

export type { OAuthStartOptions } from "./oauth";

const PROTOCOL_VERSION = "2025-06-18";
const DISCOVERY_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 10_000;

interface ProbeResult {
  status: number;
  wwwAuthenticate: string | null;
}

/** Bare unauthenticated initialize — just to read the 401 challenge. */
async function probeServer(url: string, headers: Record<string, string>): Promise<ProbeResult> {
  const response = await fetchWithConnectTimeout(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "claude-clone", version: "1.0.0" } },
      }),
    },
    PROBE_TIMEOUT_MS
  );
  const wwwAuthenticate = response.headers.get("www-authenticate");
  void response.body?.cancel().catch(() => {});
  return { status: response.status, wwwAuthenticate };
}

async function registerClient(
  registrationEndpoint: string,
  redirectUri: string
): Promise<{ clientId: string; clientSecret?: string }> {
  const response = await fetchWithConnectTimeout(
    registrationEndpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: "Claude UI Clone",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: LOOPBACK_ORIGIN.test(redirectUri) ? "native" : "web",
      }),
    },
    DISCOVERY_TIMEOUT_MS
  );
  if (!response.ok) {
    throw new McpOAuthError("REGISTRATION_UNSUPPORTED", 502, `Dynamic client registration failed (HTTP ${response.status}).`);
  }
  const doc = (await response.json().catch(() => null)) as { client_id?: unknown; client_secret?: unknown } | null;
  if (!doc || typeof doc.client_id !== "string" || !doc.client_id) {
    throw new McpOAuthError("REGISTRATION_UNSUPPORTED", 502, "Dynamic client registration returned no client id.");
  }
  return {
    clientId: doc.client_id,
    clientSecret: typeof doc.client_secret === "string" ? doc.client_secret : undefined,
  };
}

/**
 * Begins the authorization flow: probes the server, discovers the authorization
 * server, ensures a client id exists, and returns the URL the browser must open.
 */
export async function startOAuth(
  userId: string,
  server: McpServerConfig,
  options: OAuthStartOptions = {}
): Promise<{ authorizationUrl: string; issuer: string }> {
  const redirectUri = resolveRedirectUri();
  const resource = canonicalResourceUri(server.url);

  const probe = await probeServer(server.url, server.headers ?? {});
  if (probe.status >= 200 && probe.status < 300) {
    throw new McpOAuthError("NOT_OAUTH", 400, "The server answered without an authorization challenge; OAuth is not required.", "This server does not require authorization.");
  }
  if (probe.status !== 401) {
    throw new McpOAuthError("DISCOVERY_FAILED", 502, `The server returned HTTP ${probe.status} instead of a 401 authorization challenge.`, "The server did not ask for authorization. Check the server URL and try again.");
  }

  const challenge = parseWwwAuthenticate(probe.wwwAuthenticate);
  const prm = await fetchProtectedResourceMetadata(server.url, challenge.resourceMetadata);
  const servers = Array.isArray(prm.authorization_servers) ? prm.authorization_servers : [];
  const issuer = servers.find((entry): entry is string => typeof entry === "string" && entry.length > 0);
  if (!issuer) {
    throw new McpOAuthError("DISCOVERY_FAILED", 502, "Protected resource metadata lists no authorization server.");
  }
  const as = await fetchAuthorizationServerMetadata(issuer);

  let clientId = options.clientId;
  let clientSecret = options.clientSecret;
  if (!clientId) {
    if (!as.metadata.registration_endpoint) {
      throw new McpOAuthError("REGISTRATION_UNSUPPORTED", 400, "The authorization server has no registration endpoint and no client id was provided.", "This authorization server needs a manually registered client id.");
    }
    const registered = await registerClient(as.metadata.registration_endpoint, redirectUri);
    clientId = registered.clientId;
    clientSecret = registered.clientSecret;
  }

  const scopesSupported = Array.isArray(prm.scopes_supported) ? prm.scopes_supported : [];
  const scope =
    challenge.scope ??
    scopesSupported.filter((entry): entry is string => typeof entry === "string").join(" ") ??
    undefined;

  const { verifier, challenge: codeChallenge } = createPkce();
  const state = base64url(randomBytes(32));
  putPendingFlow(state, {
    userId,
    serverId: server.id,
    verifier,
    issuer,
    authorizationEndpoint: as.metadata.authorization_endpoint,
    tokenEndpoint: as.metadata.token_endpoint,
    redirectUri,
    resource,
    scope,
    clientId,
    clientSecret,
    issRequired: as.requiresIss,
    createdAt: Date.now(),
  });

  const authorizationUrl = new URL(as.metadata.authorization_endpoint);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("client_id", clientId);
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("resource", resource);
  authorizationUrl.searchParams.set("code_challenge", codeChallenge);
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set("state", state);
  if (scope) authorizationUrl.searchParams.set("scope", scope);

  return { authorizationUrl: authorizationUrl.toString(), issuer };
}

/** Completes the flow from the callback query; stores the tokens encrypted. */
export async function completeOAuth(
  state: string,
  query: Record<string, unknown>
): Promise<{ ok: true; issuer: string }> {
  const flow = consumePendingFlow(state);
  if (!flow) {
    throw new McpOAuthError("INVALID_STATE", 400, "Unknown, expired, or already-used authorization state.", "This authorization link is invalid or expired. Start again.");
  }
  const iss = typeof query.iss === "string" ? query.iss : null;
  // RFC 9207: validate the issuer before acting on anything else in the response.
  if ((flow.issRequired && !iss) || (iss !== null && iss !== flow.issuer)) {
    throw new McpOAuthError("ISS_MISMATCH", 400, "Authorization response issuer mismatch.", "The authorization response could not be trusted. Start again.");
  }
  if (typeof query.error === "string" && query.error) {
    throw new McpOAuthError("AUTHORIZATION_DENIED", 400, `Authorization was denied (${query.error}).`, "The server denied access. Start again to retry.");
  }
  if (typeof query.code !== "string" || !query.code) {
    throw new McpOAuthError("INVALID_STATE", 400, "Authorization response carried no code.");
  }

  const body: Record<string, string> = {
    grant_type: "authorization_code",
    code: query.code,
    redirect_uri: flow.redirectUri,
    client_id: flow.clientId,
    code_verifier: flow.verifier,
    resource: flow.resource,
  };
  if (flow.clientSecret) body.client_secret = flow.clientSecret;

  const doc = await tokenRequest(flow.tokenEndpoint, body);
  if (typeof doc.access_token !== "string" || !doc.access_token) {
    throw new McpOAuthError("OAUTH_TOKEN_FAILED", 502, "Token endpoint returned no access token.");
  }
  await saveOAuthTokens(flow.userId, flow.serverId, {
    accessToken: doc.access_token,
    refreshToken: typeof doc.refresh_token === "string" ? doc.refresh_token : null,
    clientSecret: flow.clientSecret ?? null,
    issuer: flow.issuer,
    clientId: flow.clientId,
    scope: typeof doc.scope === "string" ? doc.scope : flow.scope ?? null,
    tokenEndpoint: flow.tokenEndpoint,
    expiresIn: typeof doc.expires_in === "number" ? doc.expires_in : null,
  });
  return { ok: true, issuer: flow.issuer };
}
