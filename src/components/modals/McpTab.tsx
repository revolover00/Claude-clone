import { useState, useEffect, useCallback } from "react";
import { Plus, Plug, Trash2, Loader2, Wrench } from "lucide-react";
import { SettingsErrorCard } from "../shared/SettingsErrorCard";
import { safeFetchJson } from "../../utils/safeFetch";

interface McpServer {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  hasHeaders: boolean;
}

interface TestResult {
  ok: boolean;
  toolCount?: number;
  error?: string;
}

const emptyForm = { name: "", url: "", headersText: "" };

export default function McpTab() {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});

  const loadServers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await safeFetchJson<McpServer[]>("/api/mcp");
      setServers(Array.isArray(data) ? data : []);
    } catch (err: any) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadServers();
  }, [loadServers]);

  const parseHeaders = (): Record<string, string> | undefined => {
    const text = form.headersText.trim();
    if (!text) return undefined;
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Headers must be a JSON object of string values.");
    }
    return parsed;
  };

  const addServer = async () => {
    setFormError("");
    let headers: Record<string, string> | undefined;
    try {
      headers = parseHeaders();
    } catch (err: any) {
      setFormError(`Headers: ${err.message}`);
      return;
    }
    setBusy(true);
    try {
      const created = await safeFetchJson<McpServer>("/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: form.name, url: form.url, headers }),
      });
      setServers((prev) => [...prev, created]);
      setForm(emptyForm);
      setShowAdd(false);
    } catch (err: any) {
      setFormError(err?.message || "Failed to add server.");
    } finally {
      setBusy(false);
    }
  };

  const toggleServer = async (id: string, enabled: boolean) => {
    setServers((prev) => prev.map((s) => (s.id === id ? { ...s, enabled } : s)));
    try {
      await safeFetchJson(`/api/mcp/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
    } catch {
      setServers((prev) => prev.map((s) => (s.id === id ? { ...s, enabled: !enabled } : s)));
    }
  };

  const deleteServer = async (id: string) => {
    const prev = servers;
    setServers((current) => current.filter((s) => s.id !== id));
    try {
      await safeFetchJson(`/api/mcp/${id}`, { method: "DELETE" });
    } catch {
      setServers(prev);
    }
  };

  const testServer = async (id: string) => {
    setTestingId(id);
    setTestResults((prev) => ({ ...prev, [id]: { ok: true } }));
    try {
      const result = await safeFetchJson<TestResult>(`/api/mcp/${id}/test`, { method: "POST" });
      setTestResults((prev) => ({ ...prev, [id]: result }));
    } catch (err: any) {
      setTestResults((prev) => ({ ...prev, [id]: { ok: false, error: err?.message || "Connection failed" } }));
    } finally {
      setTestingId(null);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center p-8">
        <Loader2 className="animate-spin text-ink-muted" size={24} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-4">
        <TabHeader onAdd={() => setShowAdd(true)} />
        <SettingsErrorCard onRetry={loadServers} error={error} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <TabHeader onAdd={() => setShowAdd(true)} />

      {showAdd && (
        <div className="space-y-3 rounded-xl border border-line bg-elev-2 p-4">
          <div>
            <label className="text-[12px] font-medium text-ink-muted">Name</label>
            <input
              type="text"
              value={form.name}
              maxLength={80}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="My tools server"
              className="mt-1 w-full rounded-lg border border-line bg-elev-1 px-3 py-1.5 text-[13.5px] text-ink focus:outline-none focus:border-accent"
            />
          </div>
          <div>
            <label className="text-[12px] font-medium text-ink-muted">Streamable HTTP URL</label>
            <input
              type="url"
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
              placeholder="https://example.com/mcp"
              className="mt-1 w-full rounded-lg border border-line bg-elev-1 px-3 py-1.5 text-[13.5px] text-ink focus:outline-none focus:border-accent"
            />
          </div>
          <div>
            <label className="text-[12px] font-medium text-ink-muted">Headers (JSON, optional)</label>
            <textarea
              value={form.headersText}
              onChange={(e) => setForm({ ...form, headersText: e.target.value })}
              placeholder={'{"Authorization": "Bearer ..."}'}
              rows={2}
              className="mt-1 w-full rounded-lg border border-line bg-elev-1 px-3 py-1.5 text-[12.5px] font-mono text-ink focus:outline-none focus:border-accent"
            />
          </div>
          {formError && <p className="text-[12px] text-danger">{formError}</p>}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || !form.name.trim() || !form.url.trim()}
              onClick={addServer}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} Add Server
            </button>
            <button
              type="button"
              onClick={() => { setShowAdd(false); setForm(emptyForm); setFormError(""); }}
              className="rounded px-2 py-1 text-[12px] text-ink-muted hover:text-ink cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="space-y-3">
        {servers.map((s) => {
          const result = testResults[s.id];
          return (
            <div key={s.id} className="rounded-xl border border-line bg-elev-1 p-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <Plug className={s.enabled ? "text-accent" : "text-ink-faint"} />
                  <div className="min-w-0">
                    <p className="truncate text-[13.5px] font-medium text-ink">{s.name}</p>
                    <p className="truncate text-[11.5px] text-ink-muted">{s.url}</p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <button
                    type="button"
                    onClick={() => testServer(s.id)}
                    disabled={testingId === s.id}
                    className="flex items-center gap-1.5 rounded-lg border border-line bg-elev-3 px-2.5 py-1.5 text-[12px] font-medium text-ink hover:bg-elev-4 disabled:opacity-50 cursor-pointer"
                    aria-label={`Test ${s.name}`}
                  >
                    {testingId === s.id ? <Loader2 size={12} className="animate-spin" /> : <Wrench size={12} />} Test
                  </button>
                  <input
                    type="checkbox"
                    checked={s.enabled}
                    onChange={(e) => toggleServer(s.id, e.target.checked)}
                    className="cursor-pointer"
                    aria-label={`Enable ${s.name}`}
                  />
                  <button
                    type="button"
                    onClick={() => deleteServer(s.id)}
                    className="text-danger hover:opacity-80 cursor-pointer"
                    aria-label={`Delete server ${s.name}`}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
              {result && !testingId && (
                <p className={`mt-2 text-[11.5px] ${result.ok ? "text-ink-muted" : "text-danger"}`}>
                  {result.ok
                    ? `Connected — ${result.toolCount ?? 0} tool${result.toolCount === 1 ? "" : "s"} available`
                    : `Connection failed: ${result.error || "unknown error"}`}
                </p>
              )}
            </div>
          );
        })}
        {servers.length === 0 && (
          <div className="p-8 text-center text-xs text-ink-muted">
            No MCP servers configured. Add a Streamable HTTP server to give the assistant extra tools.
          </div>
        )}
      </div>
    </div>
  );
}

function TabHeader({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="flex items-center justify-between">
      <div>
        <h3 className="text-base font-semibold text-ink">MCP Servers</h3>
        <p className="text-xs text-ink-muted">Connect external tool servers (Streamable HTTP)</p>
      </div>
      <button
        type="button"
        onClick={onAdd}
        className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 cursor-pointer"
      >
        <Plus size={13} /> Add Server
      </button>
    </div>
  );
}
