import express, { Router } from 'express';
import { parseMultipartFormData } from './src/server/food/parseMultipart.js';
import { randomUUID } from 'node:crypto';
import { buildFoodAnalyzeInstruction } from './agents/index.js';
import { withGeminiRetry } from './server_gemini_retry.js';
import {
  addDebugLog,
  getGeminiClient,
  adminAuth,
  db,
  logSessionStorage,
  sessionDebugLogs,
  globalDebugLogs,
  callUnifiedLLM,
} from './server.js';
import { runFoodAnalyze } from './server_food_analyze_run.js';
import {
  runLiveCompareScan,
  runLiveCompareScanStream,
  resolveLiveCompareScanModel,
  LIVE_COMPARE_SCAN_MODEL_AUTO,
} from './src/server/food/liveCompareScan.js';
import {
  acceptLiveCompareDebugTrace,
  getLatestLiveCompareDebugTrace,
  getLiveCompareDebugTrace,
  liveCompareDebugGuard,
} from './src/server/food/liveCompareDebugStore.js';
import { cleanEnvValue } from './src/utils/envKey.js';
import {
  isLiveCompareReg6Enabled,
  runLiveCompareReg6Scan,
  runLiveCompareReg6ClinicalRank,
  runLiveCompareReg6NutritionEstimate,
  runLiveCompareItemExplain,
  runLiveCompareReadLabel,
  runLiveCompareTapIdentify,
} from './src/server/food/liveCompareReg6.js';

export const foodAnalyzeRouter = Router();

// GET Endpoint for System Instruction Preview
foodAnalyzeRouter.get("/api/gemini/instruction-preview", async (req, res) => {
  try {
    const { agentType, biomarkersNeedingImprovement, remainingAllowance, activeMeal } = req.query;
    const previewLang = typeof req.query.language === 'string' ? req.query.language : 'en';
    
    if (agentType === 'food_scout') {
      const instruction = `You are a fast visual food identification agent. Look at the image and return a short list of plain-text search keywords for the food items you see (e.g. ['fried chicken', 'white rice', 'sambal']), plus a rough estimated weight in grams for each if visually judgeable. Do not do any nutrition or clinical analysis. Also try to identify any clues on how it's cooked (e.g., oil cooked, fried, steamed) or freshness (e.g., fresh fish). Include these details in your keywords if helpful. Output only: { "items": [{ "keyword": string, "estimatedWeightGrams": number }] }`;
      return res.json({ instruction });
    }

    if (agentType === 'food') {
      let parsedBiomarkers: any[] | undefined = undefined;
      let parsedAllowance: any = undefined;
      let parsedMeal: any = undefined;

      try {
        if (biomarkersNeedingImprovement && typeof biomarkersNeedingImprovement === 'string') {
          parsedBiomarkers = JSON.parse(biomarkersNeedingImprovement);
        }
      } catch (e) {}

      try {
        if (remainingAllowance && typeof remainingAllowance === 'string') {
          parsedAllowance = JSON.parse(remainingAllowance);
        }
      } catch (e) {}

      try {
        if (activeMeal && typeof activeMeal === 'string') {
          parsedMeal = JSON.parse(activeMeal);
        }
      } catch (e) {}

      // If they are not passed or empty, try to look up the user's synced context
      if (!parsedBiomarkers || !parsedAllowance) {
        const idToken = req.headers.authorization?.split('Bearer ')[1];
        if (idToken) {
          try {
            const decoded = await adminAuth.verifyIdToken(idToken);
            const uid = decoded.uid;
            
            if (db) {
              // Try to fetch reports/latest
              const reportRef = db.collection('users').doc(uid).collection('reports').doc('latest');
              const reportSnap = await reportRef.get();
              if (reportSnap.exists) {
                const reportData = reportSnap.data();
                if (reportData && Array.isArray(reportData.biomarkers)) {
                  parsedBiomarkers = reportData.biomarkers.filter((b: any) => b.status === 'At Risk' || b.status === 'HIGH' || b.status === 'LOW');
                }
              }

              // Try to fetch dashboard
              const dashRef = db.collection('users').doc(uid).collection('metadata').doc('dashboard');
              const dashSnap = await dashRef.get();
              if (dashSnap.exists) {
                const dashData = dashSnap.data();
                if (dashData) {
                  if (!parsedAllowance && dashData.remainingAllowance) {
                    parsedAllowance = dashData.remainingAllowance;
                  }
                  if (!parsedMeal && dashData.activeMeal) {
                    parsedMeal = dashData.activeMeal;
                  }
                }
              }
            }
          } catch (err) {
            console.warn("[instruction-preview] Error loading authenticated user context:", err);
          }
        }
      }

      // Safe placeholder values as fallback
      if (!parsedBiomarkers) {
        parsedBiomarkers = [];
      }
      if (!parsedAllowance) {
        parsedAllowance = {
          calories: 2000,
          saturatedFat: 20,
          sodium: 2300
        };
      }

      const instruction = buildFoodAnalyzeInstruction({
        biomarkersNeedingImprovement: parsedBiomarkers,
        remainingAllowance: parsedAllowance,
        activeMeal: parsedMeal,
        userProfile: { language: previewLang },
      });

      return res.json({ instruction });
    }

    return res.status(400).json({ error: "Unsupported agentType" });
  } catch (error: any) {
    console.error("[instruction-preview] Error:", error);
    res.status(500).json({ error: error.message || "Internal server error" });
  }
});

// Gemini Food Analyze Endpoint

import { callReceptionistAgent, normalizePageContext } from './src/server/receptionist/index.js';
import { runBiomarkerPipeline } from './src/server/biomarkers/pipeline.js';

// Health Preparation & Receptionist Agent
foodAnalyzeRouter.post("/api/gemini/front-desk", async (req, res) => {
  try {
    const {
      message,
      profile,
      biomarkers,
      foodLogs,
      biomarkerHistory,
      history,
      engine,
      image,
      images,
      existingMemory,
      existingActivitiesAndTasks,
      specialistContainers,
      pageContext,
    } = req.body;
    
    let targetModel = typeof engine === 'object' ? engine?.name || engine?.model || "gemini-3.5-flash-lite" : (engine || "gemini-3.5-flash-lite");
    
    const ai = getGeminiClient();

    // Map profile to UserProfileSnapshot
    const existingUserProfile = profile ? {
      name: profile.name || null,
      age: profile.age ? Number(profile.age) : null,
      gender: profile.gender || null,
      ethnicity: profile.ethnicity || null,
      bloodType: profile.bloodType || null,
      heightCm: profile.height ? Number(profile.height) : null,
      weightKg: profile.weight ? Number(profile.weight) : null,
      activityLevel: profile.activityLevel || null,
      medicalHistory: Array.isArray(profile.medicalHistory) ? profile.medicalHistory : (profile.medicalConditions ? [profile.medicalConditions] : null),
      dietaryPreferences: Array.isArray(profile.dietaryRestrictions) ? profile.dietaryRestrictions : null,
      targetWeightKg: profile.targetWeight ? Number(profile.targetWeight) : null,
      language: profile.language || null,
    } : null;

    // Convert history into ChatMessage[]
    const chatHistory = (history || []).map((h: any) => ({
      role: h.role === 'user' ? 'user' : 'assistant',
      content: typeof h.content === 'string' ? h.content : (h.message || JSON.stringify(h.content || ''))
    }));

    const userTimezone = profile?.timezone || "UTC";
    const systemCurrentDate = new Date().toISOString().split('T')[0];

    // Check if images or complex medical report were submitted
    let base64Images: string[] = [];
    if (images && Array.isArray(images) && images.length > 0) {
      base64Images = images;
    } else if (image) {
      base64Images = [image];
    }

    const synchronizedBiomarkers = biomarkers ? { ...biomarkers } : {};
    if (existingUserProfile?.heightCm) {
      synchronizedBiomarkers.height = existingUserProfile.heightCm;
    }
    if (existingUserProfile?.weightKg) {
      synchronizedBiomarkers.weight = existingUserProfile.weightKg;
    }
    if (existingUserProfile?.heightCm && existingUserProfile?.weightKg) {
      const hM = existingUserProfile.heightCm / 100;
      synchronizedBiomarkers.bmi = Number((existingUserProfile.weightKg / (hM * hM)).toFixed(1));
    }

    // Force sync existingMemory.userProfileSnapshot with the true existingUserProfile
    // If the database profile was cleared, we must not let stale localStorage data persist.
    if (existingMemory && existingMemory.userProfileSnapshot) {
      if (existingUserProfile) {
        existingMemory.userProfileSnapshot.age = existingUserProfile.age || null;
        existingMemory.userProfileSnapshot.heightCm = existingUserProfile.heightCm || null;
        existingMemory.userProfileSnapshot.weightKg = existingUserProfile.weightKg || null;
        existingMemory.userProfileSnapshot.gender = existingUserProfile.gender || null;
      } else {
        existingMemory.userProfileSnapshot = {};
      }
    }

    const receptionistPayload = {
      currentUserMessage: message || "",
      chatHistory,
      existingUserProfile,
      existingMemory: existingMemory || null,
      existingActivitiesAndTasks: existingActivitiesAndTasks || null,
      language: profile?.language || null,
      pageContext: normalizePageContext(pageContext, req.body?.userId, existingUserProfile),
      biomarkers: Object.keys(synchronizedBiomarkers).length > 0 ? synchronizedBiomarkers : null,
      foodLogs: foodLogs || null,
      biomarkerHistory: biomarkerHistory || null,
      images: base64Images.length > 0 ? base64Images : null,
      systemCurrentDate,
      userTimezone,
      specialistContainers: specialistContainers || null,
    };

    const sessionId = logSessionStorage.getStore() || "global";
    const initialLogCount = (sessionDebugLogs[sessionId] || globalDebugLogs).length;

    addDebugLog(`[FrontDesk] Dispatching receptionist prompt to model: "${targetModel}".`);

    const { output: recOutput, raw, systemInstruction, userText } = await withGeminiRetry(() => 
      callReceptionistAgent(ai, receptionistPayload, targetModel)
    );

    addDebugLog(`[FrontDesk] Dispatched System Instruction:\n${systemInstruction}`);
    addDebugLog(`[FrontDesk] Dispatched Prompt:\n${userText}`);
    addDebugLog(`[FrontDesk] Response received (${raw.length} chars). Raw output:\n${raw}`);
    addDebugLog(`[FrontDesk-Response] Output status: ${recOutput.status}, intent: ${recOutput.intent}, targetAgent: ${recOutput.targetAgent}`);
    if (recOutput.handoffPayload) {
      addDebugLog(`[FrontDesk-HandoffChain] Front Desk [triage] ➔ Handoff Payload Generated ➔ Target Agent: ${recOutput.targetAgent} (${recOutput.handoffPayload.targetAgent || 'health_coach'})`);
    }

    let updatedProfile = recOutput.updatedProfile ? { ...profile, ...recOutput.updatedProfile } : null;
    if (recOutput.modificationCommand && Array.isArray(recOutput.modificationCommand)) {
      if (!updatedProfile) updatedProfile = { ...profile };
      recOutput.modificationCommand.forEach((cmd: any) => {
        if (cmd.field && cmd.value !== undefined) {
           updatedProfile[cmd.field] = cmd.value;
        }
      });
    }
    let newBiomarkerLogs = recOutput.newBiomarkerLogs || null;
    let filledRows: any[] = [];

    if (base64Images.length > 0 || (recOutput.targetAgent === 'medical' && recOutput.status === 'ready_for_handoff')) {
      try {
        const formattedHistory: Record<string, any[]> = {};
        for (const h of (biomarkerHistory || [])) {
          if (h.biomarkers) {
            Object.keys(h.biomarkers).forEach(k => {
              if (!formattedHistory[k]) formattedHistory[k] = [];
              formattedHistory[k].push({ date: h.date, value: h.biomarkers[k] });
            });
          }
        }

        const medicalProfile = {
          age: profile?.age || 40,
          gender: profile?.gender || 'unknown',
          ethnicity: profile?.ethnicity || 'unknown',
          unitPreference: profile?.unitPreference || 'SI',
          language: profile?.language || 'en'
        };

        filledRows = await runBiomarkerPipeline(
          ai,
          message || "",
          base64Images,
          formattedHistory,
          medicalProfile as any,
          undefined,
          targetModel
        );

        if (filledRows && filledRows.length > 0) {
          const autoLogs = filledRows
            .filter((r: any) => r.key && r.value !== undefined && r.value !== null)
            .map((r: any) => ({
              biomarker: r.key,
              value: Number(r.value),
              unit: r.unit || '',
              date: r.date || new Date().toISOString().split('T')[0]
            }));
          if (autoLogs.length > 0) {
            newBiomarkerLogs = [...(newBiomarkerLogs || []), ...autoLogs];
          }
        }
      } catch (err: any) {
        addDebugLog(`[FrontDesk-MedicalExtractError] Failed to extract medical biomarkers: ${err.message}`);
      }
    }

    // Default today's date if newBiomarkerLogs entries missing date
    if (newBiomarkerLogs && Array.isArray(newBiomarkerLogs)) {
      const today = new Date().toISOString().split('T')[0];
      newBiomarkerLogs = newBiomarkerLogs.map((item: any) => ({
        ...item,
        date: item.date || today
      }));
    }

    const cleanUserResponse = typeof recOutput.userResponse === 'string'
      ? recOutput.userResponse
          .replace(/(?:^|\n)\s*(?:#+\s*)?(?:\*\*)?\s*What\s+(?:should\s+(?:I|you)\s+do|to\s+do\s+next)\??:?\s*(?:\*\*)?\s*(?=\n|$)/gi, '\n\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
      : recOutput.userResponse;

    const logsToUse = sessionDebugLogs[sessionId] || globalDebugLogs;
    const backendLogs = logsToUse.slice(initialLogCount).map((l: any) => `[${l.timestamp}] ${l.message}`).join('\n');

    res.json({
      agentType: 'front_desk',
      text: cleanUserResponse,
      userResponse: cleanUserResponse,
      intent: recOutput.intent,
      targetAgent: recOutput.targetAgent,
      status: recOutput.status,
      missingFields: recOutput.missingFields,
      collectedData: recOutput.collectedData,
      memory: recOutput.memory,
      isDisambiguationRequired: recOutput.isDisambiguationRequired,
      disambiguationContext: recOutput.disambiguationContext,
      uiForm: recOutput.uiForm,
      handoffPayload: recOutput.handoffPayload,
      handoffChain: recOutput.handoffPayload ? ['Front Desk (triage)', recOutput.targetAgent === 'medical' ? 'Medical Specialist' : 'Health Coach'] : undefined,
      updatedProfile,
      newBiomarkerLogs,
      modificationCommand: recOutput.modificationCommand || null,
      filledRows,
      backendLogs,
      type: 'front_desk'
    });
  } catch (err: any) {
    console.error("Front Desk Error:", err);
    addDebugLog(`[FrontDesk-Error] Receptionist execution failed: ${err.message || String(err)}`);
    if (err.stack) {
      addDebugLog(`[FrontDesk-Error-Stack] ${err.stack}`);
    }
    const isQuota = /429|quota|RESOURCE_EXHAUSTED/i.test(err.message || '');
    const is503 = /503|UNAVAILABLE|overloaded/i.test(err.message || '');
    const statusCode = (isQuota || is503) ? 503 : 500;
    
    // Omit stack trace in response for clean errors, only send stack on true 500
    res.status(statusCode).json({ 
       error: err.message, 
       stack: statusCode === 500 ? err.stack : undefined, 
       agentType: 'front_desk' 
    });
  }
});

// Direct Gemini Voice Transcription Endpoint (universal fallback for Web Speech API)
foodAnalyzeRouter.post("/api/gemini/voice-transcribe", async (req, res) => {
  try {
    const { audio, mimeType, language } = req.body;
    if (!audio) {
      return res.status(400).json({ error: "Missing audio payload" });
    }

    let base64Data = audio;
    let actualMime = mimeType || "audio/webm";
    if (typeof audio === 'string' && audio.startsWith("data:")) {
      const parts = audio.split(";base64,");
      const match = parts[0].match(/data:(.*)/);
      if (match) actualMime = match[1];
      base64Data = parts[1];
    }

    const ai = getGeminiClient();
    const langPrompt = language ? ` The audio language is likely ${language}.` : "";
    const prompt = `Transcribe the spoken words in this audio recording accurately.${langPrompt} Return ONLY the verbatim transcribed text, without commentary, markdown headers, or quotes. If there is no speech or only background noise, return an empty string.`;

    const response = await withGeminiRetry(() =>
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  data: base64Data,
                  mimeType: actualMime,
                },
              },
              {
                text: prompt,
              },
            ],
          },
        ],
      })
    );

    const text = (response.text || "").trim();
    return res.json({ text });
  } catch (err: any) {
    console.error("[VoiceTranscribe] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to transcribe audio" });
  }
});

// Contract #934 — auto-shared Live Compare debug traces.
// POST accepts { sessionId, userAgent, summary, events[] }, strips accidental
// base64 image blobs, caps the payload at 150 KB and persists the latest 20
// sessions (/tmp/live-compare-debug-traces/). GET /latest returns the newest
// trace + recent index; GET /:sessionId returns one session by id.
foodAnalyzeRouter.post("/api/live-compare/debug-trace", liveCompareDebugGuard, (req, res) => {
  try {
    const stored = acceptLiveCompareDebugTrace(req.body);
    return res.json({
      ok: true,
      sessionId: stored.sessionId,
      receivedAt: stored.receivedAt,
      bytes: stored.bytes,
      eventCount: stored.eventCount,
      truncated: stored.truncated,
      droppedEvents: stored.droppedEvents,
    });
  } catch (err: any) {
    console.error('[LiveCompareDebug] accept failed:', err?.message || err);
    return res.status(400).json({ error: err?.message || 'invalid debug trace payload' });
  }
});

foodAnalyzeRouter.get("/api/live-compare/debug-trace/latest", liveCompareDebugGuard, (_req, res) => {
  try {
    return res.json(getLatestLiveCompareDebugTrace());
  } catch (err: any) {
    console.error('[LiveCompareDebug] latest failed:', err?.message || err);
    return res.status(500).json({ error: 'failed to read latest debug trace' });
  }
});

foodAnalyzeRouter.get("/api/live-compare/debug-trace/:sessionId", liveCompareDebugGuard, (req, res) => {
  try {
    const trace = getLiveCompareDebugTrace(req.params?.sessionId);
    if (!trace) return res.status(404).json({ error: 'debug trace not found' });
    return res.json(trace);
  } catch (err: any) {
    console.error('[LiveCompareDebug] read failed:', err?.message || err);
    return res.status(500).json({ error: 'failed to read debug trace' });
  }
});

// Contract #934 / M1 #937 — capped live Compare scan for LiveCompareOverlay.
// Evaluation only: never logs meals, never persists raw camera frames, and
// makes zero barcode / Open Food Facts / external catalog calls.
const rawMultipartUpload = express.raw({ type: 'multipart/form-data', limit: '15mb' });

function parseLiveCompareUpload(req: any): { body: any; imageBuffer: Buffer | null; imagePayloads: string[] } {
  const ct = String(req.headers?.['content-type'] || '');
  if (Buffer.isBuffer(req.body) && /multipart\/form-data/i.test(ct)) {
    const parsed = parseMultipartFormData(req.body, ct);
    let meta: any = {};
    if (parsed.fields.meta) {
      try { meta = JSON.parse(parsed.fields.meta); } catch { meta = {}; }
    }
    const imgFile = parsed.files.find((f) => f.name === 'image') || parsed.files[0] || null;
    const buf = imgFile && imgFile.data.length > 0 ? imgFile.data : null;
    const mime = imgFile?.contentType || 'image/jpeg';
    const fallbackDataUrl = buf ? [`data:${mime};base64,${buf.toString('base64')}`] : [];
    return {
      body: { ...parsed.fields, ...meta },
      imageBuffer: buf,
      imagePayloads: Array.isArray(meta.images) && meta.images.length
        ? meta.images.filter(Boolean)
        : (meta.image ? [meta.image] : fallbackDataUrl),
    };
  }
  const body = req.body || {};
  const imagePayloads = Array.isArray(body.images)
    ? body.images.filter(Boolean)
    : (body.image ? [body.image] : []);
  return { body, imageBuffer: null, imagePayloads };
}

foodAnalyzeRouter.post("/api/gemini/food-compare-live", rawMultipartUpload, async (req, res) => {
  try {
    const { body, imageBuffer, imagePayloads } = parseLiveCompareUpload(req);
    if (!imageBuffer && !imagePayloads.length) {
      return res.status(400).json({ error: 'Missing image payload' });
    }
    const scanId = `scan_${randomUUID()}`;
    // #974 v0.3.2 — opt-in single reg_6 route behind default-off feature flag.
    if (isLiveCompareReg6Enabled() && (body.pipeline === 'reg_6' || body.reg6 === true)) {
      const frameId = typeof body.frameId === 'string' && body.frameId.trim() ? body.frameId.trim() : scanId;
      res.setHeader('X-Scan-Id', scanId);
      const wantsReg6Stream = body.stream === true || body.stream === 'true'
        || String(req.headers.accept || '').includes('application/x-ndjson');
      const triggerReason = typeof body.triggerReason === 'string' && body.triggerReason.trim()
        ? body.triggerReason.trim().slice(0, 64)
        : 'auto';
      const clinicalRankArgs = {
        frameId,
        triggerReason,
        userProfile: body.profile || body.userProfile || null,
        foodLogs: body.foodLogs || null,
        dailyNutrientTargets: body.dailyNutrientTargets || null,
        biomarkersNeedingImprovement: body.biomarkersNeedingImprovement || null,
        userMessage: typeof body.userMessage === 'string'
          ? body.userMessage
          : (typeof body.message === 'string' ? body.message : undefined),
        todayStr: typeof body.todayStr === 'string' ? body.todayStr : undefined,
      };
      const degradedClinical = (err: any) => ({
        frame_id: frameId,
        ranked: [],
        summary: '',
        recommendedId: '',
        meta: {
          latencyMs: 0,
          provider: 'none',
          ttftMs: null,
          hedged: false,
          fallback: false,
          degraded: true,
          error: String(err?.message || err),
        },
      });
      const runClinicalRank = async (items: any[], onCallEvent?: (ev: any) => void) => {
        try {
          return await runLiveCompareReg6ClinicalRank({
            items,
            ...clinicalRankArgs,
            ...(onCallEvent ? { onCallEvent } : {}),
          });
        } catch (err: any) {
          return degradedClinical(err);
        }
      };
      if (wantsReg6Stream) {
        res.status(200);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        const writeReg6 = (payload: any) => {
          if (res.writableEnded) return;
          try { res.write(`${JSON.stringify(payload)}\n`); } catch { /* client went away */ }
        };
        writeReg6({ type: 'reg6_ack', scanId, frame_id: frameId, serverStartMs: Date.now() });
        try {
          const emitCall = (ev: any) => {
            writeReg6({ type: 'reg6_call', scanId, frame_id: frameId, ...ev });
          };
          const reg6Result = await runLiveCompareReg6Scan({
            imagePayload: imageBuffer ? undefined : imagePayloads[0],
            ...(imageBuffer ? { imageBuffer } : {}),
            frameId,
            triggerReason,
            onProgress: (ev) => {
              writeReg6({ type: 'reg6_progress', scanId, frame_id: frameId, ...ev });
            },
            onCallEvent: emitCall,
          });
          // Write the vision result immediately so ranking adds zero vision latency.
          writeReg6({ type: 'reg6_complete', scanId, ...reg6Result });
          if (reg6Result.items.length > 0 && body.skipClinicalRank !== true) {
            const clinicalResult = await runClinicalRank(reg6Result.items, emitCall);
            writeReg6({ type: 'reg6_ranked', scanId, ...clinicalResult });
          }
        } catch (err: any) {
          console.error('[FoodCompareLive] reg_6 stream failed:', err?.message || err);
          writeReg6({ type: 'error', scanId, error: String(err?.message || 'reg_6 scan failed') });
        }
        return res.end();
      }
      const reg6Result = await runLiveCompareReg6Scan({
        imagePayload: imageBuffer ? undefined : imagePayloads[0],
            ...(imageBuffer ? { imageBuffer } : {}),
        frameId,
      });
      if (reg6Result.items.length > 0 && body.skipClinicalRank !== true) {
        const clinical = await runClinicalRank(reg6Result.items);
        return res.json({ ...reg6Result, clinical });
      }
      return res.json(reg6Result);
    }
    const scanArgs = {
      scanId,
      imagePayloads,
      userProfile: body.profile || body.userProfile || null,
      foodLogs: body.foodLogs || null,
      dailyNutrientTargets: body.dailyNutrientTargets || null,
      biomarkersNeedingImprovement: body.biomarkersNeedingImprovement || null,
      userMessage: typeof body.userMessage === 'string'
        ? body.userMessage
        : (typeof body.message === 'string' ? body.message : undefined),
      todayStr: typeof body.todayStr === 'string' ? body.todayStr : undefined,
      topN: body.topN,
      worstCallouts: body.worstCallouts,
      knownLabels: Array.isArray(body.knownLabels)
        ? body.knownLabels.filter((l: unknown) => typeof l === 'string').slice(0, 25)
        : undefined,
      engine: resolveLiveCompareScanModel(
        (typeof body.engine === 'object'
          ? body.engine?.name || body.engine?.model
          : body.engine) || process.env.LIVE_COMPARE_SCAN_MODEL || LIVE_COMPARE_SCAN_MODEL_AUTO,
        { openKodoConfigured: Boolean(cleanEnvValue(process.env.OPENKODO_API_KEY)) },
      ),
      maxOutputTokens: body.maxOutputTokens,
      callUnifiedLLM: (args: any) => callUnifiedLLM(args),
    };
    const acceptsNdjson = String(req.headers.accept || '').includes('application/x-ndjson');
    const wantsStream = body.stream === true || body.stream === 'true' || acceptsNdjson;
    res.setHeader('X-Scan-Id', scanId);
    if (wantsStream) {
      // Two-pass progressive streaming (NDJSON): {type:'item'} as each Pass 1
      // object closes, {type:'pass1_complete'}, then background
      // {type:'pass2_complete'}. Existing non-streaming JSON callers stay
      // byte-compatible on the branch below.
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      const writeEvent = (event: any) => {
        if (res.writableEnded) return;
        try { res.write(`${JSON.stringify(event)}\n`); } catch { /* client went away */ }
      };
      try {
        const requestedScanModel = String(
          typeof scanArgs.engine === 'object'
            ? (scanArgs.engine as any)?.name || (scanArgs.engine as any)?.model || ''
            : scanArgs.engine || '',
        ).toLowerCase();
        // Contract #934 follow-up: OpenKodo qualified at 512px one-call
        // (1851ms TTFI avg, 86% recall, 100% box valid/tight, zero Gemini
        // RPD) and is opt-in via OPENKODO_API_KEY. When no key is configured
        // server.ts transparently falls back to Gemini, so keep the Gemini
        // default two-pass progressive stream in that case.
        const openKodoSelected = requestedScanModel.startsWith('openkodo/')
          && Boolean(cleanEnvValue(process.env.OPENKODO_API_KEY));
        const openKodoSingleCall = openKodoSelected
          && body.singleCall !== false
          && body.twoPass !== true;
        await runLiveCompareScanStream({
          ...scanArgs,
          runPass2: body.pass2 !== false,
          pass2Vision: body.pass2Vision === true,
          // Speed addendum: Gemini one-call TTFI missed the <2.5s target on
          // the free tier (2913ms avg at 512px, 6984ms at 1024px vs
          // 1957ms/2433ms two-pass), so Gemini defaults to split two-call
          // progressive; OpenKodo's qualifying single-call stream defaults
          // to one streamed call. Override with singleCall:false / twoPass:true
          // or singleCall:true / twoPass:false.
          singleCall: body.singleCall === true || body.twoPass === false
            || openKodoSingleCall
            || process.env.LIVE_COMPARE_SINGLE_CALL === '1'
            || process.env.LIVE_COMPARE_TWO_PASS === '0',
          onEvent: writeEvent,
        });
      } catch (err: any) {
        console.error('[FoodCompareLive] streaming scan failed:', err?.message || err);
        writeEvent({ type: 'error', error: err?.message || 'Live compare streaming scan failed', scanId });
      }
      return res.end();
    }
    const result = await withGeminiRetry(() => runLiveCompareScan(scanArgs), { label: 'compare-live' });
    return res.json(result);
  } catch (err: any) {
    console.error('[FoodCompareLive] scan failed:', err?.message || err);
    return res.status(500).json({ error: err?.message || 'Live compare scan failed' });
  }
});

foodAnalyzeRouter.post("/api/gemini/food-analyze", (req, res) => {
  return runFoodAnalyze(req, res);
});


// #974 — Runtime reg_6 availability so client stays in sync even if a build omits VITE_LIVE_COMPARE_REG6.
foodAnalyzeRouter.get("/api/gemini/food-compare-live/config", (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ reg6Enabled: isLiveCompareReg6Enabled() });
});

// #974 v0.3.2 — Tap-to-identify single native-res crop endpoint (feature flag OFF by default).
foodAnalyzeRouter.post("/api/gemini/food-compare-live/tap-identify", rawMultipartUpload, async (req, res) => {
  if (!isLiveCompareReg6Enabled()) {
    return res.status(404).json({ error: 'Live Compare reg_6 feature flag is disabled' });
  }
  try {
    const { body, imageBuffer, imagePayloads } = parseLiveCompareUpload(req);
    const imagePayload = typeof body.image === 'string' ? body.image : (imagePayloads[0] || '');
    const tapX = Number(body.tapX);
    const tapY = Number(body.tapY);
    if (!imageBuffer && !imagePayload) {
      return res.status(400).json({ error: 'Missing image payload' });
    }
    if (!Number.isFinite(tapX) || !Number.isFinite(tapY) || tapX < 0 || tapX > 1 || tapY < 0 || tapY > 1) {
      return res.status(400).json({ error: 'tapX and tapY must be normalized numbers in [0, 1]' });
    }
    const frameId = typeof body.frameId === 'string' && body.frameId.trim()
      ? body.frameId.trim()
      : `tap_${randomUUID()}`;
    const result = await runLiveCompareTapIdentify({
      imagePayload: imageBuffer ? undefined : imagePayload,
      ...(imageBuffer ? { imageBuffer } : {}),
      tapX,
      tapY,
      frameId,
      preCropped: body.preCropped === true,
      cropFraction: Number.isFinite(Number(body.cropFraction)) ? Number(body.cropFraction) : undefined,
    });
    return res.json(result);
  } catch (err: any) {
    console.error('[FoodCompareLive] tap-identify failed:', err?.message || err);
    return res.status(500).json({ error: err?.message || 'tap-identify failed' });
  }
});

// #998 UX-3/UX-4 — Text-only nutrition/portion estimate for Look Closer new finds & "Name it".
foodAnalyzeRouter.post("/api/gemini/food-compare-live/estimate-item", async (req, res) => {
  if (!isLiveCompareReg6Enabled()) {
    return res.status(404).json({ error: 'Live Compare reg_6 feature flag is disabled' });
  }
  try {
    const body = req.body || {};
    const frameId = typeof body.frameId === 'string' && body.frameId.trim()
      ? body.frameId.trim()
      : `est_${randomUUID()}`;
    const triggerReason = typeof body.triggerReason === 'string' && body.triggerReason.trim()
      ? body.triggerReason.trim().slice(0, 64)
      : 'nutrition';

    // #998 PR 6: lazy single-item explanation loaded only when detail card opens.
    if (body.mode === 'explain') {
      const it = body.item || (Array.isArray(body.items) ? body.items[0] : null);
      const label = String(it?.label ?? it?.name ?? '').trim();
      const id = String(it?.id ?? '').trim();
      if (!id || !label) return res.status(400).json({ error: 'Missing item id or label' });
      const explain = await runLiveCompareItemExplain({
        item: {
          id,
          label,
          per100: it?.per100 || null,
          portionG: Number.isFinite(Number(it?.portionG)) ? Number(it.portionG) : undefined,
          form: it?.form,
        },
        userProfile: body.profile || body.userProfile || null,
        foodLogs: body.foodLogs || null,
        dailyNutrientTargets: body.dailyNutrientTargets || null,
        biomarkersNeedingImprovement: body.biomarkersNeedingImprovement || null,
        todayStr: typeof body.todayStr === 'string' ? body.todayStr : undefined,
      });
      return res.json(explain);
    }

    const rawItems = Array.isArray(body.items) ? body.items : (body.label ? [{ id: body.id || 'e1', label: body.label }] : []);

    // #998 PR 6: compact parallel nutrition estimate keyed strictly by itemId.
    if (body.mode === 'nutrition') {
      const nutItems = rawItems
        .map((it: any, idx: number) => ({
          id: String(it?.id || `e${idx + 1}`),
          label: String(it?.label ?? it?.name ?? '').trim(),
          ...(it?.category ? { category: String(it.category) } : {}),
          state: it?.state ?? it?.details?.state ?? 'unknown',
          container: it?.container ?? it?.details?.container ?? 'unknown',
          productType: it?.productType ?? it?.product_type ?? it?.details?.productType ?? 'unknown',
          visibleText: it?.visibleText ?? it?.visible_text ?? it?.details?.visibleText ?? 'unknown',
          brand: it?.brand ?? it?.details?.brand ?? 'unknown',
        }))
        .filter((it: any) => it.label.length > 0);
      if (nutItems.length === 0) return res.status(400).json({ error: 'Missing item label(s)' });
      const nutRes = await runLiveCompareReg6NutritionEstimate({
        frameId,
        triggerReason,
        items: nutItems,
      });
      return res.json(nutRes);
    }
    const items = rawItems
      .map((it: any, idx: number) => ({
        id: String(it?.id || `e${idx + 1}`),
        name: String(it?.label ?? it?.name ?? '').trim(),
        confidence: 0.9,
        region: 'estimate',
        frame_id: String(body.frameId || 'est'),
      }))
      .filter((it: any) => it.name.length > 0);
    if (items.length === 0) {
      return res.status(400).json({ error: 'Missing item label(s)' });
    }
    const result = await runLiveCompareReg6ClinicalRank({
      frameId,
      items,
      userProfile: body.profile || body.userProfile || null,
      foodLogs: body.foodLogs || null,
      dailyNutrientTargets: body.dailyNutrientTargets || null,
      biomarkersNeedingImprovement: body.biomarkersNeedingImprovement || null,
      userMessage: typeof body.userMessage === 'string' ? body.userMessage : undefined,
      todayStr: typeof body.todayStr === 'string' ? body.todayStr : undefined,
    });
    return res.json(result);
  } catch (err: any) {
    console.error('[FoodCompareLive] estimate-item failed:', err?.message || err);
    return res.status(500).json({ error: err?.message || 'estimate-item failed' });
  }
});

// #998 UX-5 — Dedicated nutrition-label OCR endpoint (<= 1280px, no image persisted).
foodAnalyzeRouter.post("/api/gemini/food-compare-live/read-label", async (req, res) => {
  if (!isLiveCompareReg6Enabled()) {
    return res.status(404).json({ error: 'Live Compare reg_6 feature flag is disabled' });
  }
  try {
    const body = req.body || {};
    const imagePayload = typeof body.image === 'string' ? body.image : '';
    if (!imagePayload) {
      return res.status(400).json({ error: 'Missing image payload' });
    }
    const frameId = typeof body.frameId === 'string' && body.frameId.trim()
      ? body.frameId.trim()
      : `lbl_${randomUUID()}`;
    const result = await runLiveCompareReadLabel({
      imagePayload,
      frameId,
    });
    return res.json(result);
  } catch (err: any) {
    console.error('[FoodCompareLive] read-label failed:', err?.message || err);
    return res.status(500).json({ error: err?.message || 'read-label failed' });
  }
});
