/**
 * Storage for OAuth bindings on MCP server connections.
 *
 * Mirrors store.ts: Supabase when configured, an in-memory fallback otherwise.
 * Secrets (access/refresh token, dynamic-registration client secret) are
 * encrypted at rest with the provider key vault (AAD `userId:mcp:<serverId>`);
 * binding metadata (issuer, client id, scope, expiry) stays in plain columns so
 * list endpoints can show connection status without decrypting. Tokens are
 * never returned to API clients — only the non-secret binding shape is.
 */
import { encrypt, decrypt } from "../crypto/keyVault";
import { getSupabaseClient } from "../skills/db";

export interface OAuthSecrets {
  accessToken?: string;
  refreshToken?: string;
  clientSecret?: string;
}

/** Everything needed to use or refresh a binding — server-side only. */
export interface OAuthRecord extends OAuthSecrets {
  issuer?: string;
  clientId?: string;
  scope?: string;
  tokenEndpoint?: string;
  /** Access-token expiry in epoch ms; 0 when the server sent no expiry. */
  expiresAt: number;
}

/** Client-facing binding status — contains no token material. */
export interface OAuthBinding {
  connected: boolean;
  issuer: string | null;
  clientId: string | null;
  scope: string | null;
  /** Epoch ms; null when the server did not report an expiry. */
  expiresAt: number | null;
}

export interface OAuthTokenSave {
  accessToken: string;
  refreshToken?: string | null;
  clientSecret?: string | null;
  issuer: string;
  clientId?: string | null;
  scope?: string | null;
  tokenEndpoint?: string | null;
  /** Access-token lifetime in seconds, as reported by the token endpoint. */
  expiresIn?: number | null;
}

interface EncryptedBlob {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}

interface OAuthColumns {
  oauth_encrypted: EncryptedBlob | null;
  oauth_issuer: string | null;
  oauth_client_id: string | null;
  oauth_scope: string | null;
  oauth_token_endpoint: string | null;
  oauth_expires_at: string | null;
}

const memoryBindings = new Map<string, OAuthRecord>(); // key: `${userId}:${serverId}`
const memoryKey = (userId: string, serverId: string) => `${userId}:${serverId}`;

function parseBlob(blob: EncryptedBlob | null, userId: string, serverId: string): OAuthSecrets {
  if (!blob?.ciphertext) return {};
  try {
    const { plaintext } = decrypt(blob.ciphertext, blob.iv, blob.tag, `${userId}:mcp:${serverId}`, blob.keyVersion);
    const parsed = JSON.parse(plaintext);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    console.warn("[MCP OAuth] Failed to decrypt saved tokens; treating the binding as broken.");
    return {};
  }
}

function bindingFromColumns(userId: string, serverId: string, columns: OAuthColumns): OAuthBinding {
  const secrets = parseBlob(columns.oauth_encrypted, userId, serverId);
  return {
    connected: Boolean(secrets.accessToken || secrets.refreshToken),
    issuer: columns.oauth_issuer ?? null,
    clientId: columns.oauth_client_id ?? null,
    scope: columns.oauth_scope ?? null,
    expiresAt: columns.oauth_expires_at ? Date.parse(columns.oauth_expires_at) || null : null,
  };
}

export async function getOAuthRecord(userId: string, serverId: string): Promise<OAuthRecord | null> {
  const supabase = getSupabaseClient();
  if (supabase) {
    const { data, error } = await supabase
      .from("mcp_servers")
      .select("oauth_encrypted, oauth_issuer, oauth_client_id, oauth_scope, oauth_token_endpoint, oauth_expires_at")
      .eq("id", serverId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    const columns = data as OAuthColumns;
    return {
      ...parseBlob(columns.oauth_encrypted, userId, serverId),
      issuer: columns.oauth_issuer ?? undefined,
      clientId: columns.oauth_client_id ?? undefined,
      scope: columns.oauth_scope ?? undefined,
      tokenEndpoint: columns.oauth_token_endpoint ?? undefined,
      expiresAt: columns.oauth_expires_at ? Date.parse(columns.oauth_expires_at) || 0 : 0,
    };
  }
  return memoryBindings.get(memoryKey(userId, serverId)) ?? null;
}

export async function saveOAuthTokens(userId: string, serverId: string, tokens: OAuthTokenSave): Promise<void> {
  const expiresAt = tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : 0;
  const blob = encrypt(
    JSON.stringify({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? null,
      clientSecret: tokens.clientSecret ?? null,
    }),
    `${userId}:mcp:${serverId}`
  );
  const columns = {
    oauth_encrypted: blob,
    oauth_issuer: tokens.issuer,
    oauth_client_id: tokens.clientId ?? null,
    oauth_scope: tokens.scope ?? null,
    oauth_token_endpoint: tokens.tokenEndpoint ?? null,
    oauth_expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
  };

  const supabase = getSupabaseClient();
  if (supabase) {
    const { error } = await supabase
      .from("mcp_servers")
      .update({ ...columns, updated_at: new Date().toISOString() })
      .eq("id", serverId)
      .eq("user_id", userId);
    if (error) throw new Error(error.message);
    return;
  }
  memoryBindings.set(memoryKey(userId, serverId), {
    ...parseBlob(blob, userId, serverId),
    issuer: tokens.issuer,
    clientId: tokens.clientId ?? undefined,
    scope: tokens.scope ?? undefined,
    tokenEndpoint: tokens.tokenEndpoint ?? undefined,
    expiresAt,
  });
}

export async function clearOAuthTokens(userId: string, serverId: string): Promise<void> {
  const columns = {
    oauth_encrypted: null,
    oauth_issuer: null,
    oauth_client_id: null,
    oauth_scope: null,
    oauth_token_endpoint: null,
    oauth_expires_at: null,
    updated_at: new Date().toISOString(),
  };
  const supabase = getSupabaseClient();
  if (supabase) {
    const { error } = await supabase.from("mcp_servers").update(columns).eq("id", serverId).eq("user_id", userId);
    if (error) throw new Error(error.message);
    return;
  }
  memoryBindings.delete(memoryKey(userId, serverId));
}

/** Binding status per server id — for the list endpoint. No decryption. */
export async function listBindings(userId: string): Promise<Map<string, OAuthBinding>> {
  const supabase = getSupabaseClient();
  if (supabase) {
    const { data, error } = await supabase
      .from("mcp_servers")
      .select("id, oauth_encrypted, oauth_issuer, oauth_client_id, oauth_scope, oauth_expires_at")
      .eq("user_id", userId);
    if (error) throw new Error(error.message);
    const bindings = new Map<string, OAuthBinding>();
    for (const row of data ?? []) {
      const columns = row as OAuthColumns & { id: string };
      bindings.set(columns.id, bindingFromColumns(userId, columns.id, columns));
    }
    return bindings;
  }
  const prefix = `${userId}:`;
  const bindings = new Map<string, OAuthBinding>();
  for (const [key, record] of memoryBindings) {
    if (!key.startsWith(prefix)) continue;
    bindings.set(key.slice(prefix.length), {
      connected: Boolean(record.accessToken || record.refreshToken),
      issuer: record.issuer ?? null,
      clientId: record.clientId ?? null,
      scope: record.scope ?? null,
      expiresAt: record.expiresAt || null,
    });
  }
  return bindings;
}
