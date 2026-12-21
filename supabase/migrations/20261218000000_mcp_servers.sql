-- Migration: MCP server connections (Streamable HTTP) per user
-- Server URLs and names are user input; auth headers are stored encrypted
-- (aes-256-gcm via the provider key vault secret) in headers_encrypted.

CREATE TABLE public.mcp_servers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE DEFAULT auth.uid(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  url text NOT NULL CHECK (url ~* '^https?://'),
  headers_encrypted jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now()
);

CREATE INDEX mcp_servers_user_id_idx ON public.mcp_servers (user_id);

ALTER TABLE public.mcp_servers ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Allow users full access to own mcp_servers"
  ON public.mcp_servers
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
