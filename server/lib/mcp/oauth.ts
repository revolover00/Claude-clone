/**
 * OAuth 2.1 discovery for MCP servers (MCP authorization spec, 2026-07-28):
 * WWW-Authenticate challenge parsing, Protected Resource Metadata (RFC 9728),
 * Authorization Server Metadata (RFC 8414 / OIDC discovery) and redirect-URI
 * configuration. The stateful flow lives in `oauthFlow.ts`.
 */
import { fetchWithConnectTimeout } from "../providers/streamIdle";
import { canonicalResourceUri, McpOAuthError } from "./oauthPending";

const DISCOVERY_TIMEOUT_MS = 15_000;

/** Only loopback HTTP origins may stand in for a missing PUBLIC_ORIGIN. */
export const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export interface OAuthStartOptions {
  /** Pre-registered client credentials, when the AS has no dynamic registration. */
  clientId?: string;
  clientSecret?: string;
}

export interface ProtectedResourceMetadata {
  resource?: unknown;
  authorization_servers?: unknown;
  scopes_supported?: unknown;
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  code_challenge_methods_supported?: unknown;
  authorization_response_iss_parameter_supported?: unknown;
}

/** Parses `Bearer resource_metadata="…", scope="…"` challenge parameters. */
export function parseWwwAuthenticate(header: string | null): { resourceMetadata?: string; scope?: string } {
  if (!header) return {};
  const out: { resourceMetadata?: string; scope?: string } = {};
  const pattern = /(resource_metadata|scope)\s*=\s*(?:"([^"]*)"|([^\s,]+))/gi;
  for (const match of header.matchAll(pattern)) {
    const value = match[2] ?? match[3];
    if (!value) continue;
    if (match[1].toLowerCase() === "resource_metadata" && !out.resourceMetadata) out.resourceMetadata = value;
    if (match[1].toLowerCase() === "scope" && !out.scope) out.scope = value;
  }
  return out;
}

async function fetchJsonDocument(url: string): Promise<Record<string, unknown>> {
  const response = await fetchWithConnectTimeout(
    url,
    { method: "GET", headers: { Accept: "application/json" } },
    DISCOVERY_TIMEOUT_MS
  );
  if (!response.ok) throw new McpOAuthError("DISCOVERY_FAILED", 502, `Metadata request to ${url} returned HTTP ${response.status}.`);
  return (await response.json()) as Record<string, unknown>;
}

/** Well-known PRM locations: path-inserted first, then the root (RFC 9728 §5.1). */
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
  const parsed = new URL(serverUrl);
  const path = parsed.pathname.replace(/\/+$/, "");
  const root = `${parsed.protocol}//${parsed.host}`;
  return path
    ? [`${root}/.well-known/oauth-protected-resource${path}`, `${root}/.well-known/oauth-protected-resource`]
    : [`${root}/.well-known/oauth-protected-resource`];
}

/**
 * RFC 9728 discovery. The header-provided URL is honored only when it points at
 * the MCP server's own origin (limits request-forgery from hostile challenges);
 * otherwise the well-known locations are tried. The document's `resource` must
 * match the MCP server URI (RFC 9728 §3.3) or it is rejected.
 */
export async function fetchProtectedResourceMetadata(
  serverUrl: string,
  challengeUrl?: string
): Promise<ProtectedResourceMetadata> {
  const origin = new URL(serverUrl).origin;
  const candidates = [challengeUrl, ...protectedResourceMetadataUrls(serverUrl)].filter(
    (url): url is string => Boolean(url) && new URL(url).origin === origin
  );
  const expectedResource = canonicalResourceUri(serverUrl);
  let lastError: McpOAuthError = new McpOAuthError("DISCOVERY_FAILED", 502, "No protected resource metadata found.");
  for (const url of candidates) {
    try {
      const doc = (await fetchJsonDocument(url)) as ProtectedResourceMetadata;
      if (typeof doc.resource !== "string" || canonicalResourceUri(doc.resource) !== expectedResource) {
        lastError = new McpOAuthError("DISCOVERY_FAILED", 502, `Protected resource metadata at ${url} names a different resource.`);
        continue;
      }
      return doc;
    } catch (error: any) {
      lastError = error instanceof McpOAuthError ? error : new McpOAuthError("DISCOVERY_FAILED", 502, `Metadata request to ${url} failed: ${error?.message || error}`);
    }
  }
  throw lastError;
}

/** RFC 8414 §3.1 / OIDC discovery priority order, including path insertion. */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const parsed = new URL(issuer);
  const path = parsed.pathname.replace(/\/+$/, "");
  if (!path) {
    return [`${parsed.origin}/.well-known/oauth-authorization-server`, `${parsed.origin}/.well-known/openid-configuration`];
  }
  return [
    `${parsed.origin}/.well-known/oauth-authorization-server${path}`,
    `${parsed.origin}/.well-known/openid-configuration${path}`,
    `${parsed.origin}${path}/.well-known/openid-configuration`,
  ];
}

export async function fetchAuthorizationServerMetadata(
  issuer: string
): Promise<{ metadata: AuthorizationServerMetadata; requiresIss: boolean }> {
  let lastError: McpOAuthError = new McpOAuthError("DISCOVERY_FAILED", 502, `No authorization server metadata found for ${issuer}.`);
  for (const url of authorizationServerMetadataUrls(issuer)) {
    try {
      const doc = (await fetchJsonDocument(url)) as Partial<AuthorizationServerMetadata> & Record<string, unknown>;
      // RFC 8414 §3.3: an issuer mismatch invalidates the whole document.
      if (doc.issuer !== issuer) continue;
      const methods = doc.code_challenge_methods_supported;
      // Missing S256 support means no PKCE — refuse per the MCP spec.
      if (!Array.isArray(methods) || !methods.includes("S256")) continue;
      if (typeof doc.authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string") continue;
      return {
        metadata: doc as AuthorizationServerMetadata,
        requiresIss: doc.authorization_response_iss_parameter_supported === true,
      };
    } catch (error: any) {
      lastError = error instanceof McpOAuthError ? error : new McpOAuthError("DISCOVERY_FAILED", 502, `Metadata request to ${url} failed: ${error?.message || error}`);
    }
  }
  throw lastError;
}

/** Public origin for redirect URLs; localhost default outside production. */
export function resolvePublicOrigin(): string | null {
  const explicit = process.env.PUBLIC_ORIGIN?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production") return null;
  return `http://localhost:${process.env.PORT || "3000"}`;
}

export function resolveRedirectUri(): string {
  const origin = resolvePublicOrigin();
  if (!origin) {
    throw new McpOAuthError("PUBLIC_ORIGIN_MISSING", 400, "PUBLIC_ORIGIN is not set; OAuth redirect URLs cannot be built in production.");
  }
  if (!/^https:\/\//i.test(origin) && !LOOPBACK_ORIGIN.test(origin)) {
    throw new McpOAuthError("PUBLIC_ORIGIN_INVALID", 400, "PUBLIC_ORIGIN must be an HTTPS URL or a localhost origin.");
  }
  return `${origin}/api/mcp/oauth/callback`;
}
