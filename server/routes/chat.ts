import { Router } from "express";
import { mapGeminiError, formatMessage, buildSystemInstruction, startGeminiStream } from "../lib/gemini";
import { getAvailableSkillsSummary } from "../lib/skills/db";
import { executeSkillFunctionCall, runSkillToolStream } from "../lib/skills/toolLoop";
import { getThinkingPlanAndConfig, modelSupportsReasoning, type RegisteredProviderId } from "../lib/thinkingRouter";
import { getModelsFromDB } from "../lib/modelsStore";
import { normalizeSlug } from "../../src/shared/normalizeSlug";
import { retrieveUserMemoryPrompt } from "../lib/chatMemory";
import { createClient } from "@supabase/supabase-js";
import { validateChatMessages, DEFAULT_CHAT_TOOLS, pumpGeminiStream } from "../lib/chatStreamHelpers";
import { getProvider, isKnownProvider } from "../lib/providers";
import { listKeyCandidates, markCredentialStatus, sanitizeKeyOrder } from "../lib/providers/keyRotation";
import { geminiKeyFor } from "../lib/userAiKey";

const router = Router();

router.post("/", async (req, res) => {
  const {
    messages, style, profileInstructions, projectInstructions,
    projectKnowledge, model, effort, webSearch, extendedThinking, language,
  } = req.body;

  const validation = validateChatMessages(messages);
  if (validation.error) {
    res.status(validation.status || 400).json({ error: validation.error, code: validation.status || 400 });
    return;
  }

  const abortCtrl = new AbortController();
  // NOT req 'close' (fires once the body is read, ~1ms → aborts every stream).
  res.on?.("close", () => {
    if (!res.writableEnded) abortCtrl.abort();
  });

  let modelId = "";
  try {
    let provider: RegisteredProviderId = "gemini";
    let targetModelId = "";

    if (model && model.includes(":")) {
      const parts = model.split(":");
      const p = parts[0].toLowerCase();
      // Every provider in the registry is addressable as "<provider>:<model id>".
      if (isKnownProvider(p)) {
        provider = p;
        targetModelId = parts.slice(1).join(":");
      }
    }

    const requestedSlug = model ? normalizeSlug(model) : model;
    const enabledModels = await getModelsFromDB(false);
    let resolvedModel = enabledModels.find((m) => {
      const normSlug = normalizeSlug(m.slug);
      return normSlug === requestedSlug || m.slug === model || m.id === model;
    });
    if (!resolvedModel && targetModelId) {
      // Canonical "provider:modelId" references resolve through the API id.
      resolvedModel = enabledModels.find(
        (m) => m.api_model_id === targetModelId || m.slug === targetModelId
      );
    }
    if (!resolvedModel && provider === "gemini") {
      resolvedModel = enabledModels.find((m) => m.is_default) || enabledModels[0];
    }

    if (!targetModelId) {
      if (!resolvedModel) {
        res.status(500).json({ error: "No enabled models available on the server." });
        return;
      }
      targetModelId = resolvedModel.api_model_id;
      const rowProvider = String((resolvedModel as any).provider || "").toLowerCase();
      if (rowProvider && isKnownProvider(rowProvider)) {
        provider = rowProvider;
      }
    }
    modelId = targetModelId;

    // Every AI call uses the user's own saved keys — the server ships none.
    // Candidates arrive in priority order (client-organized, then newest),
    // skipping credentials already marked invalid or exhausted.
    const userId: string | undefined = (req as any).user?.id;
    const keyOrder = sanitizeKeyOrder(req.body.keyOrder);
    const keyCandidates = await listKeyCandidates(userId || "", provider, keyOrder);
    // Ollama runs locally and ignores Authorization headers, so chat works
    // without a stored credential; every other provider still requires one.
    const userKey = keyCandidates[0]?.key || (provider === "ollama" ? "ollama" : null);
    if (!userKey) {
      const providerLabel = getProvider(provider)?.label || provider;
      res.status(400).json({
        error: `No API key configured for ${providerLabel}. Add one in Settings > Providers to use ${providerLabel} models.`,
        code: "KEY_MISSING",
      });
      return;
    }
    // Embeddings for the memory feature always run on the user's Gemini key.
    const memoryKey = provider === "gemini" ? userKey : await geminiKeyFor(userId);

    let formattedMessages = messages.map(formatMessage);
    if (resolvedModel && !resolvedModel.supports_vision) {
      formattedMessages = formattedMessages.map((msg) => ({
        ...msg,
        parts: msg.parts.filter((p: any) => !p.inlineData),
      }));
    }

    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || "";
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
    const isRealSupabaseConfigured = Boolean(
      supabaseUrl && supabaseServiceKey && !supabaseUrl.includes("YOUR_") && !supabaseServiceKey.includes("YOUR_")
    );
    const supabaseServer = isRealSupabaseConfigured ? createClient(supabaseUrl, supabaseServiceKey) : null;

    const memoryPromptSection = await retrieveUserMemoryPrompt(
      userId, messages, req.body.projectId, supabaseServer, isRealSupabaseConfigured, memoryKey
    );

    const availableSkills = await getAvailableSkillsSummary((req as any).user?.id);
    let skillsPromptSection = "";
    if (availableSkills.length > 0) {
      skillsPromptSection = `\n\n## Available skills\n` +
        availableSkills.map((s) => `- ${s.name}: ${s.description}`).join("\n") +
        `\n\nWhen a user request matches an available skill, call load_skill({ name }) to retrieve its complete instructions before responding. To read referenced files within the skill, call read_skill_file({ skill, path }).`;
    }
    if (req.body.forcedSkill) {
      skillsPromptSection += `\n\nCRITICAL: The user has explicitly selected the skill "${req.body.forcedSkill}". You MUST call load_skill({ name: "${req.body.forcedSkill}" }) immediately.`;
    }

    const config: any = {
      systemInstruction: buildSystemInstruction(
        style, profileInstructions, projectInstructions, projectKnowledge, language,
        resolvedModel?.display_name || modelId
      ) + memoryPromptSection + skillsPromptSection,
      abortSignal: abortCtrl.signal,
      tools: DEFAULT_CHAT_TOOLS,
    };

    let searchGroundingDisabledNotice = false;
    if (webSearch && resolvedModel?.supports_search) {
      searchGroundingDisabledNotice = true;
    }

    const supportsThinking = modelSupportsReasoning(provider, modelId, resolvedModel);
    let thinkingDecision: any = null;
    if (supportsThinking) {
      const latestUserMsg = messages[messages.length - 1];
      const latestText = typeof latestUserMsg?.content === "string" ? latestUserMsg.content : "";
      const attachmentsCount = latestUserMsg?.attachments?.length || 0;
      thinkingDecision = getThinkingPlanAndConfig(
        provider,
        modelId,
        { content: latestText, attachmentsCount },
        { extendedThinking: Boolean(extendedThinking), effort },
        resolvedModel
      );
      if (thinkingDecision?.config) {
        config.thinkingConfig = thinkingDecision.config;
      }
    }

    // Ops/test knob: tighten both liveness watchdogs when set.
    const timeoutOverride = Number(process.env.PROVIDER_TIMEOUT_MS) || undefined;

    // Stream through the provider adapter for every non-Gemini provider
    if (provider !== "gemini") {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      if (thinkingDecision) {
        res.write(`data: ${JSON.stringify({ thinkingPlan: thinkingDecision.plan })}\n\n`);
      }

      const pAdapter = getProvider(provider);
      await pAdapter?.streamChat({
        modelId,
        apiKey: userKey,
        messages,
        config,
        res,
        abortSignal: abortCtrl.signal,
        thinkingPlan: thinkingDecision?.plan,
        idleTimeoutMs: timeoutOverride,
        connectTimeoutMs: timeoutOverride,
        apiKeys: keyCandidates,
        onKeyFailure: async (
          credId: string,
          code: "KEY_INVALID" | "CREDITS_EXHAUSTED" | "RATE_LIMITED"
        ) => {
          if (!userId || !credId) return;
          if (code === "KEY_INVALID") {
            await markCredentialStatus(userId, provider, credId, "invalid", "Authentication failed during chat request");
          } else if (code === "CREDITS_EXHAUSTED") {
            await markCredentialStatus(userId, provider, credId, "exhausted", "Credits exhausted or quota exceeded");
          }
          // RATE_LIMITED is transient: rotate for this request, persist nothing.
        },
      });
      // Close the SSE stream: without this the client waits for a socket close
      // that never comes and the send button stays stuck after a finished reply.
      if (!res.writableEnded) res.end();
      return;
    }

    // Default Gemini streaming path — rotate past spent keys before the stream opens.
    let streamRes: any;
    let lastErrInfo: any = null;
    for (let i = 0; i < keyCandidates.length; i++) {
      try {
        streamRes = await startGeminiStream(keyCandidates[i].key, modelId, formattedMessages, config);
        break;
      } catch (err: any) {
        const errInfo = mapGeminiError(err, modelId);
        lastErrInfo = errInfo;
        const credId = keyCandidates[i].id;
        if (userId && credId) {
          if (errInfo.status === 401 || errInfo.status === 403) {
            await markCredentialStatus(userId, provider, credId, "invalid", errInfo.error);
          } else if (errInfo.status === 402) {
            await markCredentialStatus(userId, provider, credId, "exhausted", errInfo.error);
          }
        }
        const rotate = [401, 402, 403, 429].includes(errInfo.status) && i < keyCandidates.length - 1;
        if (!rotate) {
          res.status(errInfo.status).json({
            error: errInfo.error,
            details: errInfo.details || errInfo.technical,
            code: errInfo.code || errInfo.status,
          });
          return;
        }
      }
    }
    if (!streamRes) {
      const errInfo = lastErrInfo || { status: 500, error: "Provider stream failed to start" };
      res.status(errInfo.status).json({
        error: errInfo.error,
        details: errInfo.details || errInfo.technical,
        code: errInfo.code || errInfo.status,
      });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    if (thinkingDecision) {
      res.write(`data: ${JSON.stringify({ thinkingPlan: thinkingDecision.plan })}\n\n`);
    }
    if (extendedThinking && !supportsThinking) {
      res.write(`data: ${JSON.stringify({ warning: "This model doesn't support extended thinking" })}\n\n`);
    }
    if (streamRes.fallbackApplied) {
      res.write(`data: ${JSON.stringify({ warning: "Reasoning was disabled for this request because the model rejected the thinking settings" })}\n\n`);
    }
    if (searchGroundingDisabledNotice) {
      res.write(`data: ${JSON.stringify({ warning: "Web search grounding was disabled for this request to prioritize skill tool calling" })}\n\n`);
    }

    await pumpGeminiStream({
      res,
      stream: streamRes.stream,
      abortCtrl,
      userId: (req as any).user?.id,
      modelId,
      formattedMessages,
      config,
      idleTimeoutMs: timeoutOverride,
      executeSkillFunctionCall,
      runSkillToolStream: (mId: string, msgs: any[], cfg: any, call: any, result: string) =>
        runSkillToolStream(memoryKey || userKey, mId, msgs, cfg, call, result),
    });
    // Close the SSE stream on the success path (see the adapter branch above).
    if (!res.writableEnded) res.end();
  } catch (err: any) {
    if (abortCtrl.signal.aborted) {
      res.end();
      return;
    }
    console.error("Chat route stream error:", err);
    const errInfo = mapGeminiError(err, modelId);
    if (!res.headersSent) {
      res.status(errInfo.status).json({
        error: errInfo.error,
        details: errInfo.details || errInfo.technical,
        code: errInfo.code || errInfo.status,
      });
    } else {
      res.write(`data: ${JSON.stringify({ error: errInfo.error, details: errInfo.details || errInfo.technical, code: errInfo.code || errInfo.status })}\n\n`);
      res.end();
    }
  }
});

export default router;
