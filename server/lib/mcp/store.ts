/**
 * Storage for per-user MCP server connections.
 *
 * Supabase-backed when configured (mirroring the skills store pattern); an
 * in-memory fallback keeps guest/local development working with no database.
 * Header values are secrets — they are encrypted at rest with the provider
 * key vault and are never returned to clients.
 */
import { randomUUID } from "node:crypto";
import { encrypt, decrypt } from "../crypto/keyVault";
import { getSupabaseClient } from "../skills/db";
import type { McpServerConfig } from "./client";

export const MAX_SERVERS_PER_USER = 20;
const MAX_HEADER_COUNT = 16;
const MAX_HEADER_KEY_LENGTH = 128;
const MAX_HEADER_VALUE_LENGTH = 2048;

interface EncryptedBlob {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}

interface McpServerRow {
  id: string;
  user_id: string;
  name: string;
  url: string;
  headers_encrypted: EncryptedBlob | null;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
}

/** Client-facing shape: never contains header values. */
export interface McpServerPublic {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  hasHeaders: boolean;
  createdAt?: string;
  updatedAt?: string;
}

function getSupabase() {
  return getSupabaseClient();
}

export function validateServerInput(input: {
  name?: unknown;
  url?: unknown;
  headers?: unknown;
}): { error?: string; name?: string; url?: string; headers?: Record<string, string> } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 80) return { error: "Server name must be 1-80 characters." };

  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (!/^https?:\/\//i.test(url)) return { error: "Server URL must start with http:// or https://." };
  if (url.length > 2048) return { error: "Server URL is too long." };

  let headers: Record<string, string> | undefined;
  if (input.headers !== undefined && input.headers !== null) {
    if (typeof input.headers !== "object" || Array.isArray(input.headers)) {
      return { error: "Headers must be a JSON object of string values." };
    }
    const entries = Object.entries(input.headers as Record<string, unknown>);
    if (entries.length > MAX_HEADER_COUNT) return { error: `Too many headers (max ${MAX_HEADER_COUNT}).` };
    headers = {};
    for (const [key, value] of entries) {
      if (!key || key.length > MAX_HEADER_KEY_LENGTH) return { error: `Invalid header name: "${key}".` };
      if (typeof value !== "string") return { error: `Header "${key}" must be a string.` };
      if (value.length > MAX_HEADER_VALUE_LENGTH) return { error: `Header "${key}" value is too long.` };
      headers[key] = value;
    }
    if (Object.keys(headers).length === 0) headers = undefined;
  }

  return { name, url, headers };
}

function encryptHeaders(userId: string, serverId: string, headers: Record<string, string>): EncryptedBlob {
  return encrypt(JSON.stringify(headers), `${userId}:mcp:${serverId}`);
}

function decryptHeaders(userId: string, serverId: string, blob: EncryptedBlob | null): Record<string, string> {
  if (!blob?.ciphertext) return {};
  try {
    const { plaintext } = decrypt(blob.ciphertext, blob.iv, blob.tag, `${userId}:mcp:${serverId}`, blob.keyVersion);
    const parsed = JSON.parse(plaintext);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    console.warn("[MCP] Failed to decrypt saved headers; ignoring them for this request.");
    return {};
  }
}

function toPublic(row: McpServerRow): McpServerPublic {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled,
    hasHeaders: Boolean(row.headers_encrypted?.ciphertext),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toConfig(row: McpServerRow): McpServerConfig {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled,
    headers: decryptHeaders(row.user_id, row.id, row.headers_encrypted),
  };
}

// In-memory fallback for guest/local mode (no Supabase configured).
const memoryServers = new Map<string, McpServerRow[]>();

function memoryList(userId: string): McpServerRow[] {
  return memoryServers.get(userId) ?? [];
}

function memoryPut(userId: string, rows: McpServerRow[]): void {
  memoryServers.set(userId, rows);
}

export async function listServers(userId: string): Promise<McpServerPublic[]> {
  const supabase = getSupabase();
  if (supabase) {
    const { data, error } = await supabase
      .from("mcp_servers")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    return (data ?? []).map((row: McpServerRow) => toPublic(row));
  }
  return memoryList(userId).map(toPublic);
}

/** One server with decrypted headers — for the test endpoint. */
export async function getServerConfigById(userId: string, serverId: string): Promise<McpServerConfig | null> {
  const supabase = getSupabase();
  if (supabase) {
    const { data, error } = await supabase
      .from("mcp_servers")
      .select("*")
      .eq("id", serverId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data ? toConfig(data as McpServerRow) : null;
  }
  const row = memoryList(userId).find((item) => item.id === serverId);
  return row ? toConfig(row) : null;
}

/** Enabled servers with decrypted headers — for chat integration. */
export async function getEnabledServerConfigs(userId: string): Promise<McpServerConfig[]> {
  const supabase = getSupabase();
  let rows: McpServerRow[];
  if (supabase) {
    const { data, error } = await supabase
      .from("mcp_servers")
      .select("*")
      .eq("user_id", userId)
      .eq("enabled", true);
    if (error) throw new Error(error.message);
    rows = data ?? [];
  } else {
    rows = memoryList(userId).filter((row) => row.enabled);
  }
  return rows.map(toConfig);
}

export async function createServer(
  userId: string,
  input: { name: string; url: string; headers?: Record<string, string> }
): Promise<McpServerPublic> {
  const supabase = getSupabase();
  const existing = await listServers(userId);
  if (existing.length >= MAX_SERVERS_PER_USER) {
    throw new Error(`MCP server limit reached (max ${MAX_SERVERS_PER_USER}).`);
  }

  if (supabase) {
    const { data, error } = await supabase
      .from("mcp_servers")
      .insert({
        user_id: userId,
        name: input.name,
        url: input.url,
        headers_encrypted: null,
      })
      .select()
      .single();
    if (error) throw new Error(error.message);
    // Encrypt with the real row id so the AAD stays stable for future updates.
    const blob = input.headers ? encryptHeaders(userId, data.id, input.headers) : null;
    if (blob) {
      const { error: updateError } = await supabase
        .from("mcp_servers")
        .update({ headers_encrypted: blob })
        .eq("id", data.id);
      if (updateError) throw new Error(updateError.message);
    }
    return toPublic({ ...data, headers_encrypted: blob });
  }

  const row: McpServerRow = {
    id: randomUUID(),
    user_id: userId,
    name: input.name,
    url: input.url,
    headers_encrypted: null,
    enabled: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  row.headers_encrypted = input.headers ? encryptHeaders(userId, row.id, input.headers) : null;
  memoryPut(userId, [...memoryList(userId), row]);
  return toPublic(row);
}

export async function updateServer(
  userId: string,
  serverId: string,
  patch: { name?: string; url?: string; headers?: Record<string, string>; enabled?: boolean }
): Promise<McpServerPublic | null> {
  const supabase = getSupabase();
  if (supabase) {
    const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.url !== undefined) update.url = patch.url;
    if (patch.enabled !== undefined) update.enabled = patch.enabled;
    if (patch.headers !== undefined) update.headers_encrypted = encryptHeaders(userId, serverId, patch.headers);
    const { data, error } = await supabase
      .from("mcp_servers")
      .update(update)
      .eq("id", serverId)
      .eq("user_id", userId)
      .select()
      .single();
    if (error) return null;
    return data ? toPublic(data as McpServerRow) : null;
  }

  const rows = memoryList(userId);
  const index = rows.findIndex((row) => row.id === serverId);
  if (index === -1) return null;
  const row = { ...rows[index] };
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.url !== undefined) row.url = patch.url;
  if (patch.enabled !== undefined) row.enabled = patch.enabled;
  if (patch.headers !== undefined) row.headers_encrypted = encryptHeaders(userId, serverId, patch.headers);
  row.updated_at = new Date().toISOString();
  const next = [...rows];
  next[index] = row;
  memoryPut(userId, next);
  return toPublic(row);
}

export async function deleteServer(userId: string, serverId: string): Promise<boolean> {
  const supabase = getSupabase();
  if (supabase) {
    const { data, error } = await supabase
      .from("mcp_servers")
      .delete()
      .eq("id", serverId)
      .eq("user_id", userId)
      .select();
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  }
  const rows = memoryList(userId);
  const next = rows.filter((row) => row.id !== serverId);
  memoryPut(userId, next);
  return next.length !== rows.length;
}
