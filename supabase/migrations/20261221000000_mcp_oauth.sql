-- Migration: OAuth bindings for MCP servers (the app acts as the OAuth 2.1
-- client per the MCP authorization spec). Secrets — access/refresh tokens and
-- the dynamic-registration client secret — are stored encrypted in
-- oauth_encrypted (aes-256-gcm via the provider key vault secret, same AAD
-- scheme as auth headers). Non-secret binding metadata stays in plain columns
-- so list endpoints can show connection status without decrypting.

ALTER TABLE public.mcp_servers
  ADD COLUMN oauth_encrypted jsonb,
  ADD COLUMN oauth_issuer text,
  ADD COLUMN oauth_client_id text,
  ADD COLUMN oauth_scope text,
  ADD COLUMN oauth_token_endpoint text,
  ADD COLUMN oauth_expires_at timestamp with time zone;
