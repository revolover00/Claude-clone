// Hand-maintained — Ollama is a local runtime, not a models.dev dataset entry.
// Provider: Ollama (ollama) · OpenAI-compatible API at http://localhost:11434/v1
import type { CatalogEntry } from "../types";

export const ROWS: CatalogEntry[] = [
  { id: "hf.co/unsloth/GLM-4.6V-Flash-GGUF:Q4_K_M", name: "GLM-4.6V-Flash (Q4_K_M)", family: "glm", kind: "chat", ctx: 131072, out: 16384, caps: "trsTw", in: "text,image", outMod: "text", price: null, release: "2025-12-07", updated: "2025-12-07", knowledge: "" },
];
