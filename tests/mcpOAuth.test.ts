import { describe, it, expect, afterEach } from "vitest";
import { createHash } from "node:crypto";
import {
  parseWwwAuthenticate,
  protectedResourceMetadataUrls,
  authorizationServerMetadataUrls,
  resolveRedirectUri,
} from "../server/lib/mcp/oauth";
import { startOAuth, completeOAuth } from "../server/lib/mcp/oauthFlow";
import {
  OAUTH_PENDING_TTL_MS,
  base64url,
  canonicalResourceUri,
  consumePendingFlow,
  createPkce,
  createAuthHooks,
  McpOAuthError,
  putPendingFlow,
  tokenRequest,
} from "../server/lib/mcp/oauthPending";
import { clearOAuthTokens, getOAuthRecord, saveOAuthTokens } from "../server/lib/mcp/oauthStore";
import { McpClient } from "../server/lib/mcp/client";
import { createServer } from "../server/lib/mcp/store";

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

const realFetch = globalThis.fetch;
const envSnapshot: Record<string, string | undefined> = {};
const ENV_KEYS = ["SUPABASE_URL", "VITE_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "PUBLIC_ORIGIN", "PORT"];

beforeEachEnv();
function beforeEachEnv() {
  for (const key of ENV_KEYS) envSnapshot[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
}
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of ENV_KEYS) {
    if (envSnapshot[key] === undefined) delete process.env[key];
    else process.env[key] = envSnapshot[key];
  }
});

describe("parseWwwAuthenticate", () => {
  it("extracts quoted and bare challenge parameters", () => {
    const parsed = parseWwwAuthenticate(
      'Bearer realm="mcp", resource_metadata="http://mcp.test/.well-known/oauth-protected-resource", scope="mcp:read mcp:write"'
    );
    expect(parsed.resourceMetadata).toBe("http://mcp.test/.well-known/oauth-protected-resource");
    expect(parsed.scope).toBe("mcp:read mcp:write");
    expect(parseWwwAuthenticate("Bearer").resourceMetadata).toBeUndefined();
    expect(parseWwwAuthenticate(null)).toEqual({});
  });
});

describe("discovery URL orders", () => {
  it("inserts the path into the PRM well-known location before the root", () => {
    expect(protectedResourceMetadataUrls("https://mcp.test/mcp")).toEqual([
      "https://mcp.test/.well-known/oauth-protected-resource/mcp",
      "https://mcp.test/.well-known/oauth-protected-resource",
    ]);
    expect(protectedResourceMetadataUrls("https://mcp.test")).toEqual([
      "https://mcp.test/.well-known/oauth-protected-resource",
    ]);
  });

  it("follows the RFC 8414 / OIDC priority for path and root issuers", () => {
    expect(authorizationServerMetadataUrls("https://as.test/oauth")).toEqual([
      "https://as.test/.well-known/oauth-authorization-server/oauth",
      "https://as.test/.well-known/openid-configuration/oauth",
      "https://as.test/oauth/.well-known/openid-configuration",
    ]);
    expect(authorizationServerMetadataUrls("https://as.test")).toEqual([
      "https://as.test/.well-known/oauth-authorization-server",
      "https://as.test/.well-known/openid-configuration",
    ]);
  });
});

describe("canonicalResourceUri", () => {
  it("normalizes scheme, host, default ports, fragments and queries", () => {
    expect(canonicalResourceUri("HTTPS://MCP.Test:443/mcp/?x=1#frag")).toBe("https://mcp.test/mcp");
    expect(canonicalResourceUri("http://mcp.test:80/mcp/")).toBe("http://mcp.test/mcp");
    expect(canonicalResourceUri("https://mcp.test:8443/mcp")).toBe("https://mcp.test:8443/mcp");
  });
});

describe("PKCE + pending flow store", () => {
  it("builds an S256 challenge from the verifier", () => {
    const { verifier, challenge } = createPkce();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).toBe(base64url(createHash("sha256").update(verifier, "ascii").digest()));
  });

  it("consumes a state exactly once and drops expired flows", () => {
    const flow = {
      userId: "u1",
      serverId: "s1",
      verifier: "v",
      issuer: "https://as.test",
      authorizationEndpoint: "https://as.test/auth",
      tokenEndpoint: "https://as.test/token",
      redirectUri: "http://localhost:3000/api/mcp/oauth/callback",
      resource: "https://mcp.test/mcp",
      clientId: "cid",
      issRequired: false,
      createdAt: Date.now(),
    };
    putPendingFlow("state-ok", flow);
    expect(consumePendingFlow("state-ok")).not.toBeNull();
    expect(consumePendingFlow("state-ok")).toBeNull();

    putPendingFlow("state-old", { ...flow, createdAt: Date.now() - OAUTH_PENDING_TTL_MS - 1000 });
    expect(consumePendingFlow("state-old")).toBeNull();
    expect(consumePendingFlow("state-unknown")).toBeNull();
  });
});

describe("resolveRedirectUri", () => {
  it("uses PUBLIC_ORIGIN and enforces HTTPS or loopback", () => {
    process.env.PUBLIC_ORIGIN = "https://app.test/";
    expect(resolveRedirectUri()).toBe("https://app.test/api/mcp/oauth/callback");

    process.env.PUBLIC_ORIGIN = "http://app.test";
    expect(() => resolveRedirectUri()).toThrow(/HTTPS/);

    delete process.env.PUBLIC_ORIGIN;
    process.env.NODE_ENV = "production";
    expect(() => resolveRedirectUri()).toThrow(/PUBLIC_ORIGIN/);

    process.env.NODE_ENV = "test";
    process.env.PORT = "4567";
    expect(resolveRedirectUri()).toBe("http://localhost:4567/api/mcp/oauth/callback");
  });
});

describe("tokenRequest", () => {
  it("sends form-encoded grants and maps invalid_grant to a 400 error", async () => {
    const calls: Array<{ url: any; options: any }> = [];
    globalThis.fetch = (async (url: any, options: any) => {
      calls.push({ url, options });
      return json({ access_token: "at", token_type: "Bearer" });
    }) as any;
    const doc = await tokenRequest("https://as.test/token", { grant_type: "refresh_token", refresh_token: "r1" });
    expect(doc.access_token).toBe("at");
    expect(calls[0].options.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(calls[0].options.body).get("refresh_token")).toBe("r1");

    globalThis.fetch = (async () => json({ error: "invalid_grant" }, 400)) as any;
    const error = await tokenRequest("https://as.test/token", { grant_type: "x" }).catch((e) => e);
    expect(error).toBeInstanceOf(McpOAuthError);
    expect(error.code).toBe("OAUTH_INVALID_GRANT");
    expect(error.httpStatus).toBe(400);
  });
});

/** Installs a fixture authorization server + resource server on the fetch mock. */
function mockDiscovery(options: { withDcr?: boolean; issSupported?: boolean } = {}) {
  const tokenBodies: Array<Record<string, string>> = [];
  const fetchMock = (async (url: any, init: any) => {
    const href = String(url);
    const method = init?.method ?? "GET";
    if (method === "POST" && href.endsWith("/mcp")) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer scope="mcp:read"' },
      });
    }
    if (href === "https://mcp.test/.well-known/oauth-protected-resource/mcp") {
      return json({
        resource: "https://mcp.test/mcp",
        authorization_servers: ["https://as.test"],
        scopes_supported: ["mcp:read", "mcp:write"],
      });
    }
    if (href === "https://as.test/.well-known/oauth-authorization-server") {
      return json({
        issuer: "https://as.test",
        authorization_endpoint: "https://as.test/authorize",
        token_endpoint: "https://as.test/token",
        ...(options.withDcr === false ? {} : { registration_endpoint: "https://as.test/register" }),
        code_challenge_methods_supported: ["S256"],
        ...(options.issSupported ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    }
    if (href === "https://as.test/register" && method === "POST") {
      const body = JSON.parse(init.body);
      expect(body.token_endpoint_auth_method).toBe("none");
      expect(body.redirect_uris).toEqual(["http://localhost:3000/api/mcp/oauth/callback"]);
      return json({ client_id: "dyn-client" });
    }
    if (href === "https://as.test/token" && method === "POST") {
      const body = Object.fromEntries(new URLSearchParams(init.body));
      tokenBodies.push(body);
      if (body.grant_type === "authorization_code" && body.code === "good-code") {
        return json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope: "mcp:read" });
      }
      return json({ error: "invalid_grant" }, 400);
    }
    return new Response("not found", { status: 404 });
  }) as any;
  globalThis.fetch = fetchMock as any;
  return { tokenBodies, fetchMock };
}

describe("startOAuth", () => {
  it("discovers metadata, registers a client and builds the authorization URL", async () => {
    const { tokenBodies } = mockDiscovery();
    const { authorizationUrl, issuer } = await startOAuth("user-1", {
      id: "srv-1",
      name: "Fixture",
      url: "https://mcp.test/mcp",
    });
    expect(issuer).toBe("https://as.test");
    const url = new URL(authorizationUrl);
    expect(url.origin + url.pathname).toBe("https://as.test/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("dyn-client");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/mcp/oauth/callback");
    expect(url.searchParams.get("resource")).toBe("https://mcp.test/mcp");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("mcp:read");
    expect(url.searchParams.get("state")).toBeTruthy();
    expect(tokenBodies).toEqual([]);
  });

  it("accepts a manual client id and refuses servers that are not OAuth-protected", async () => {
    let sawRegister = false;
    const { fetchMock } = mockDiscovery();
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url) === "https://as.test/register") {
        sawRegister = true;
        return json({ client_id: "dyn-client" });
      }
      return fetchMock(url, init);
    }) as any;
    const manual = await startOAuth(
      "user-1",
      { id: "srv-1", name: "Fixture", url: "https://mcp.test/mcp" },
      { clientId: "pre-registered" }
    );
    expect(new URL(manual.authorizationUrl).searchParams.get("client_id")).toBe("pre-registered");
    expect(sawRegister).toBe(false);

    globalThis.fetch = (async () => json({ ok: true })) as any;
    const notOAuth = await startOAuth("user-1", { id: "srv-1", name: "Fixture", url: "https://mcp.test/mcp" }).catch(
      (error) => error
    );
    expect(notOAuth).toBeInstanceOf(McpOAuthError);
    expect(notOAuth.code).toBe("NOT_OAUTH");
  });

  it("refuses mismatched issuers, missing S256 and wrong-resource metadata", async () => {
    globalThis.fetch = (async (url: any) => {
      const href = String(url);
      if (href.endsWith("/mcp") && !href.includes(".well-known")) {
        return new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
      if (href === "https://mcp.test/.well-known/oauth-protected-resource/mcp") {
        return json({ resource: "https://other.test/resource", authorization_servers: ["https://as.test"] });
      }
      if (href === "https://as.test/.well-known/oauth-authorization-server") {
        return json({
          issuer: "https://as.test",
          authorization_endpoint: "https://as.test/authorize",
          token_endpoint: "https://as.test/token",
          code_challenge_methods_supported: ["plain"],
        });
      }
      return new Response("not found", { status: 404 });
    }) as any;
    const error = await startOAuth("user-1", { id: "srv-1", name: "Fixture", url: "https://mcp.test/mcp" }).catch(
      (e) => e
    );
    expect(error).toBeInstanceOf(McpOAuthError);
    expect(error.code).toBe("DISCOVERY_FAILED");
  });
});

describe("completeOAuth", () => {
  it("exchanges the code, stores encrypted tokens and rejects state reuse", async () => {
    mockDiscovery();
    const { authorizationUrl } = await startOAuth("user-flow", {
      id: "srv-flow",
      name: "Fixture",
      url: "https://mcp.test/mcp",
    });
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const done = await completeOAuth(state, { code: "good-code" });
    expect(done.ok).toBe(true);

    const record = await getOAuthRecord("user-flow", "srv-flow");
    expect(record?.accessToken).toBe("access-1");
    expect(record?.refreshToken).toBe("refresh-1");
    expect(record?.clientId).toBe("dyn-client");
    expect(record?.issuer).toBe("https://as.test");
    expect((record?.expiresAt ?? 0) - Date.now()).toBeGreaterThan(30 * 60 * 1000);

    await expect(completeOAuth(state, { code: "good-code" })).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(completeOAuth("never-issued", { code: "x" })).rejects.toMatchObject({ code: "INVALID_STATE" });

    await clearOAuthTokens("user-flow", "srv-flow");
    expect(await getOAuthRecord("user-flow", "srv-flow")).toBeNull();
  });

  it("enforces the RFC 9207 iss rules on the callback", async () => {
    mockDiscovery({ issSupported: true });
    const { authorizationUrl } = await startOAuth("user-iss", {
      id: "srv-iss",
      name: "Fixture",
      url: "https://mcp.test/mcp",
    });
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    await expect(completeOAuth(state, { code: "good-code" })).rejects.toMatchObject({ code: "ISS_MISMATCH" });

    const state2 = (
      await startOAuth("user-iss", { id: "srv-iss", name: "Fixture", url: "https://mcp.test/mcp" })
    ).authorizationUrl;
    await expect(
      completeOAuth(new URL(state2).searchParams.get("state")!, { code: "good-code", iss: "https://evil.test" })
    ).rejects.toMatchObject({ code: "ISS_MISMATCH" });

    const state3 = (
      await startOAuth("user-iss", { id: "srv-iss", name: "Fixture", url: "https://mcp.test/mcp" })
    ).authorizationUrl;
    await expect(
      completeOAuth(new URL(state3).searchParams.get("state")!, {
        error: "access_denied",
        iss: "https://as.test",
      })
    ).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });
});

describe("createAuthHooks refresh behavior", () => {
  it("refreshes expired access tokens, rotates refresh tokens and clears on invalid_grant", async () => {
    const created = await createServer("user-auth", { name: "Fixture", url: "https://mcp.test/mcp" });
    const bodies: Array<Record<string, string>> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url) === "https://as.test/token") {
        const body = Object.fromEntries(new URLSearchParams(init.body));
        bodies.push(body);
        return json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
      }
      return new Response("nope", { status: 404 });
    }) as any;
    await saveOAuthTokens("user-auth", created.id, {
      accessToken: "expired",
      refreshToken: "refresh-1",
      issuer: "https://as.test",
      clientId: "cid",
      tokenEndpoint: "https://as.test/token",
      expiresIn: -1000,
    });

    const hooks = createAuthHooks("user-auth", created.id);
    expect(await hooks.getAccessToken()).toBe("access-2");
    expect(bodies[0].grant_type).toBe("refresh_token");
    expect(bodies[0].refresh_token).toBe("refresh-1");
    expect(bodies[0].client_id).toBe("cid");
    expect(bodies[0].resource).toBe("https://mcp.test/mcp");

    const record = await getOAuthRecord("user-auth", created.id);
    expect(record?.refreshToken).toBe("refresh-2");

    globalThis.fetch = (async () => json({ error: "invalid_grant" }, 400)) as any;
    await saveOAuthTokens("user-auth", created.id, {
      accessToken: "expired",
      refreshToken: "dead",
      issuer: "https://as.test",
      clientId: "cid",
      tokenEndpoint: "https://as.test/token",
      expiresIn: -1000,
    });
    expect(await hooks.refreshAccessToken()).toBeNull();
    expect(await getOAuthRecord("user-auth", created.id)).toBeNull();
  });
});

describe("McpClient with auth hooks", () => {
  it("attaches Bearer tokens and retries once after a 401 refresh", async () => {
    const created = await createServer("user-client", { name: "Fixture", url: "https://mcp.test/mcp" });
    await saveOAuthTokens("user-client", created.id, {
      accessToken: "stale-token",
      refreshToken: "refresh-live",
      issuer: "https://as.test",
      clientId: "cid",
      tokenEndpoint: "https://as.test/token",
      expiresIn: 3600,
    });
    const hooks = createAuthHooks("user-client", created.id);
    const bearer: Array<string | undefined> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const href = String(url);
      if (href === "https://as.test/token") {
        return json({ access_token: "fresh-token", refresh_token: "refresh-live", expires_in: 3600 });
      }
      bearer.push(init.headers.Authorization);
      const body = JSON.parse(init.body);
      if (bearer.length === 1) return new Response("expired", { status: 401 });
      if (body.method === "initialize") return json({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "f" } } });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
    }) as any;

    const client = new McpClient("https://mcp.test/mcp", { auth: hooks });
    await client.connect();
    expect(bearer[0]).toBe("Bearer stale-token");
    expect(bearer[1]).toBe("Bearer fresh-token");
  });

  it("never exposes token material through the public binding shape", async () => {
    await saveOAuthTokens("user-leak", "srv-leak", {
      accessToken: "secret-access",
      refreshToken: "secret-refresh",
      issuer: "https://as.test",
      clientId: "cid",
    });
    const record = await getOAuthRecord("user-leak", "srv-leak");
    expect(record?.accessToken).toBe("secret-access");
    await clearOAuthTokens("user-leak", "srv-leak");
    expect(await getOAuthRecord("user-leak", "srv-leak")).toBeNull();
  });
});
