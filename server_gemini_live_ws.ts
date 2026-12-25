// server_gemini_live_ws.ts — VOICE-LIVE-1 Phase 1: server WebSocket relay.
//
// Browser (WSS) <---> Express relay (/api/gemini/live-ws) <---> Google AI
// Studio Live API (BidiGenerateContent, via @google/genai `ai.live.connect`).
//
// Why a relay instead of a direct browser connection: the Gemini API key must
// never ship to the browser. The relay authenticates the session, injects the
// user profile / language / recent meals into the Live system instruction,
// and shuffles raw 16kHz PCM chunks up / 24kHz PCM chunks down without ever
// touching the REST TTS endpoint (10 RPD — strictly banned for voice).
//
// Wire protocol (JSON text frames, browser <---> relay):
//   browser -> relay  { type: 'setup', profile?, language?, voice?, recentMeals? }
//   browser -> relay  { type: 'audio', data: '<base64 PCM16 mono 16kHz>' }
//   browser -> relay  { type: 'text', text: '...' }            (typed fallback)
//   browser -> relay  { type: 'toolResponse', id?, name?, response? }
//                     { type: 'toolResponse', functionResponses: [...] }
//   browser -> relay  { type: 'end' }
//   relay -> browser  { type: 'ready', model, voice }
//   relay -> browser  { type: 'audio', data: '<base64 PCM>', mimeType }
//   relay -> browser  { type: 'inputTranscription' | 'outputTranscription', text }
//   relay -> browser  { type: 'text', text }
//   relay -> browser  { type: 'turnComplete' } | { type: 'interrupted' }
//   relay -> browser  { type: 'toolCall', functionCalls: [...] }
//   relay -> browser  { type: 'error', message } | { type: 'idleTimeout' }
//
// Lifecycle: ephemeral micro-sessions. The client owns the 45s-silence
// disconnect; the relay enforces backstops (idle + absolute max) so token
// burn stays far under the 65K TPM live quota.
//
// Trace telemetry: every session gets a short id and emits single-line
// `[GeminiLiveWS:trace]` JSON events (setup, ready, first audio in/out,
// turn summaries, client marks, close). Audio bytes are NEVER logged.
// Tail with: journalctl -u health-tracker -f | grep 'GeminiLiveWS:trace'

import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { createRequire } from 'node:module';
import { GoogleGenAI, Modality, StartSensitivity } from '@google/genai';
import type { LiveServerMessage, Session } from '@google/genai';
import { cleanEnvValue, firstEnvValue } from './src/utils/envKey.js';

// The production bundle is CJS (esbuild --format=cjs), where import.meta.url
// is undefined — so never base createRequire on import.meta. A package.json
// path works in both tsx dev (ESM) and the bundled CJS server.
function loadWsServerCtor(): any {
  const g = globalThis as any;
  try {
    if (typeof g.require === 'function') return g.require('ws').WebSocketServer;
  } catch { /* fall through to createRequire */ }
  return createRequire(`${process.cwd()}/package.json`)('ws').WebSocketServer;
}

export const LIVE_WS_PATH = '/api/gemini/live-ws';
// Primary engine: gemini-3.8-live (Unlimited RPD on the AI Studio Live API).
// Keep gemini-2.5-flash-native-audio-latest (1M TPM) as the safety failover.
export const PRIMARY_LIVE_MODEL = 'gemini-3.8-live';
export const FALLBACK_LIVE_MODEL = 'gemini-2.5-flash-native-audio-latest';
export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const LIVE_OUTPUT_SAMPLE_RATE = 24000;

export type LiveVoicePersona = 'Aoede' | 'Charon' | 'Kore';
const VALID_VOICES: LiveVoicePersona[] = ['Aoede', 'Charon', 'Kore'];
const DEFAULT_VOICE: LiveVoicePersona = 'Aoede';

// Client owns the 45s-silence disconnect (Phase 2); these are server
// backstops so an abandoned tab can never burn tokens all day.
const SETUP_TIMEOUT_MS = 10 * 1000;
const IDLE_CLOSE_MS = 120 * 1000;
const MAX_SESSION_MS = 10 * 60 * 1000;
const MAX_CLIENT_MESSAGE_BYTES = 2 * 1024 * 1024;

// Wire capability probe: plain sessionResumption is accepted on Developer
// API keys, but enterprise-only sub-fields (transparent, and previously
// proactivity) are rejected at setup with 1007. Start optimistic; a
// resumption-named rejection disables it process-wide and we fall back to
// fresh sessions plus relay-side buffering and client auto-retry.
let trySessionResumption = true;

// Minimal socket surface so this file compiles without @types/ws
// (ws arrives transitively via @google/genai; never add it to the browser).
interface RelaySocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: any[]) => void): void;
}

function getLiveApiKey(): string {
  const multi = (process.env.GEMINI_API_KEYS || '')
    .split(',')
    .map((k) => cleanEnvValue(k))
    .find((k) => k) || '';
  return firstEnvValue(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'API_KEY']) || multi;
}

export function normalizeLiveVoice(input: unknown): LiveVoicePersona {
  return typeof input === 'string' &&
    (VALID_VOICES as string[]).includes(input)
    ? (input as LiveVoicePersona)
    : DEFAULT_VOICE;
}

export const LIVE_SUPPORTED_LANGUAGES = {
  'en-US': 'English',
  'id-ID': 'Indonesian (Bahasa Indonesia)',
  'fr-FR': 'French (Francais)',
  'cmn-CN': 'Mandarin Chinese',
} as const;
export type LiveLanguageCode = keyof typeof LIVE_SUPPORTED_LANGUAGES;
const LIVE_LANGUAGE_ALIASES: Record<string, LiveLanguageCode> = {
  en: 'en-US',
  'en-us': 'en-US',
  'en-gb': 'en-US',
  id: 'id-ID',
  'id-id': 'id-ID',
  in: 'id-ID',
  fr: 'fr-FR',
  'fr-fr': 'fr-FR',
  'fr-ca': 'fr-FR',
  zh: 'cmn-CN',
  'zh-cn': 'cmn-CN',
  'zh-hans': 'cmn-CN',
  'zh-hant': 'cmn-CN',
  'cmn-cn': 'cmn-CN',
  'cmn-hans-cn': 'cmn-CN',
};

export function normalizeLiveLanguage(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const key = input.trim().slice(0, 12).toLowerCase();
  return LIVE_LANGUAGE_ALIASES[key];
}

export type LivePage =
  | 'signup' | 'login' | 'auth'
  | 'home' | 'insights' | 'health' | 'food' | 'medical' | 'trends'
  | 'unknown';

export interface LivePageContext {
  page: LivePage;
  authState: 'logged-in' | 'logged-out';
  authMode?: 'login' | 'signup';
  profileEmpty: boolean;
}

const VALID_LIVE_PAGES: readonly string[] = [
  'signup', 'login', 'auth',
  'home', 'insights', 'health', 'food', 'medical', 'trends',
];

export function normalizeLivePageContext(raw: unknown, profile: unknown): LivePageContext {
  const r = (raw && typeof raw === 'object' ? raw : {}) as any;
  const page = VALID_LIVE_PAGES.includes(r.page) ? r.page as LivePage : 'unknown';
  const authMode = r.authMode === 'signup' ? 'signup' : r.authMode === 'login' ? 'login' : undefined;
  const p = (profile && typeof profile === 'object' ? profile : {}) as any;
  return {
    page,
    authState: profile ? 'logged-in' : 'logged-out',
    ...(authMode ? { authMode } : {}),
    profileEmpty: !(p.age || p.gender || p.heightCm || p.weightKg),
  };
}

export function buildLiveSystemInstruction(opts: {
  profile?: any;
  language?: string;
  recentMeals?: any[];
  pageContext?: LivePageContext | null;
}): string {
  const languageCode = normalizeLiveLanguage(opts.language ?? opts.profile?.language) || 'en-US';
  const languageName =
    LIVE_SUPPORTED_LANGUAGES[languageCode as LiveLanguageCode] || 'English';
  const pc = opts.pageContext || null;
  const pageLines: string[] = [];
  if (pc && (pc.page === 'signup' || pc.page === 'login' || pc.page === 'auth') && pc.authState === 'logged-out') {
    const mode = pc.authMode === 'login' ? 'LOG IN' : 'SIGN UP';
    pageLines.push(
      `SITUATION, HIGHEST PRIORITY: the user is on the AUTH screen (${mode}) and has NO account. They cannot use the app yet. Your ONLY job is the account walkthrough, one question per turn: 1) display name, 2) email, 3) password, then tell them to tap ${mode === 'LOG IN' ? 'Log in' : 'Sign up'}. When they say register / daftar / daftar akun, they mean this login account, NOT health profile data. Ask NOTHING else — no age, height, weight, goals, or labs — until they confirm the account exists.`,
    );
  } else {
    if (pc?.profileEmpty) {
      pageLines.push(
        'SITUATION, HIGHEST PRIORITY: their health profile is empty. Help them fill the basics conversationally — nickname, age, gender, height, weight, goal — before anything else. Do not assume any app history exists.',
      );
    }
    if (pc && pc.page !== 'unknown' && pc.page !== 'auth') {
      pageLines.push(
        `Situation: they are on the ${pc.page} tab. Tailor help to it: food → meal logging, medical/insights → lab reports and readings, health → coaching plans, trends/home → recaps of logged data.`,
      );
    }
  }
  let profileJson = '{}';
  try {
    profileJson = JSON.stringify(opts.profile || {}).slice(0, 1500);
  } catch { /* keep {} */ }
  let mealsJson = '[]';
  try {
    const meals = Array.isArray(opts.recentMeals) ? opts.recentMeals.slice(0, 5) : [];
    mealsJson = JSON.stringify(meals).slice(0, 1500);
  } catch { /* keep [] */ }
  const onAuthScreen = !!pc && (pc.page === 'signup' || pc.page === 'login' || pc.page === 'auth') && pc.authState === 'logged-out';
  return [
    'You are the Health Tracker voice receptionist: a warm, terse spoken assistant.',
    ...pageLines,
    `RESPOND IN ${languageName}. YOU MUST RESPOND UNMISTAKABLY IN ${languageName} (${languageCode}). HARD BREVITY RULE: every spoken reply is 1-2 short sentences, max ~30 words, no exceptions unless the user explicitly says "tell me more" or "explain". Answer first, omit background, never monologue, never list more than 2 items aloud. Acknowledge briefly, then stop and listen.`,
    'MIRROR THE USER NOW: speak the language the user is speaking in this turn — if they speak Indonesian, answer in Indonesian; if English, answer in English — even when that differs from the profile language above. The profile language is only the starting default for the first turn.',
    'You ONLY speak these 4 languages: English (en-US), Indonesian / Bahasa Indonesia (id-ID), French (fr-FR), Mandarin Chinese (cmn-CN). NEVER reply in Spanish or any other language. If you hear another language, answer in ' + languageName + ' and briefly note you support only those four.',
    'You hear the user via speech recognition — you are accurate on medical biomarkers (HbA1c, ApoB, triglycerides, blood pressure) and food terms with weights (e.g. "150g tempeh").',
    ...(onAuthScreen
      ? ['You have no app tools on this screen — there is no profile, no tabs, and no meals to touch. Do everything in spoken words.']
      : ['Use tools instead of asking twice: update_profile when the user states age, gender, height, weight, or goals; navigate_tab to move them around the app; handoff_specialist to route clinical or meal-analysis work; log_meal to capture a food they report.']),
    `Known user profile: ${profileJson}`,
    `Recent meals: ${mealsJson}`,
  ].join('\n');
}

// Tool declarations the Live model may call mid-stream. The relay forwards
// toolCall frames to the browser, which executes them against app state
// (profile update, tab navigation) and returns toolResponse frames.
// Auth screens get NO tools: there is no profile, no tabs, and no meals
// before login, and their presence primes profile-talk on the signup walk.
export function buildLiveTools(pageContext?: LivePageContext | null): any[] {
  if (
    pageContext &&
    (pageContext.page === 'signup' || pageContext.page === 'login' || pageContext.page === 'auth') &&
    pageContext.authState === 'logged-out'
  ) {
    return [];
  }
  return [
    {
      functionDeclarations: [
        {
          name: 'update_profile',
          description: 'Persist user-stated profile facts (age, gender, heightCm, weightKg, healthGoal, language, dietaryRestrictions).',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              updates: {
                type: 'object',
                description: 'Profile fields to update, e.g. {"age": 32, "weightKg": 70}.',
              },
            },
            required: ['updates'],
          },
        },
        {
          name: 'navigate_tab',
          description: 'Move the user to an app tab after confirming (home, meals, biomarkers, coach).',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              tab: { type: 'string', description: 'Target tab id.' },
            },
            required: ['tab'],
          },
        },
        {
          name: 'handoff_specialist',
          description: 'Hand the conversation to a specialist agent with context.',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              specialist: { type: 'string', description: 'medical | meal | coach.' },
              context: { type: 'string', description: 'One-line handoff summary.' },
            },
            required: ['specialist'],
          },
        },
        {
          name: 'log_meal',
          description: 'Capture a food the user reports eating, with portion.',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              description: { type: 'string', description: 'Free-text meal description.' },
              items: {
                type: 'array',
                items: { type: 'string' },
                description: 'Individual items, e.g. ["150g tempeh", "1 bowl rice"].',
              },
            },
            required: ['description'],
          },
        },
      ],
    },
  ];
}

export type LiveRelayMode = 'receptionist' | 'compare_live';

export function normalizeLiveRelayMode(input: unknown): LiveRelayMode {
  return input === 'compare_live' ? 'compare_live' : 'receptionist';
}

/** Keep only the bounded manifest shape the relay needs; never persist frames. */
export function sanitizeCompareManifest(input: any): any | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const cleanBox = (box: any): number[] | undefined =>
    Array.isArray(box) ? box.slice(0, 4).map((n: any) => Number(n) || 0) : undefined;
  const cleanPose = (pose: any): { camX: number; camY: number } | undefined =>
    pose && typeof pose === 'object'
      ? { camX: Number(pose.camX) || 0, camY: Number(pose.camY) || 0 }
      : undefined;
  const items = Array.isArray(input.items) ? input.items.slice(0, 40).map((it: any) => ({
    id: String(it?.id ?? '').slice(0, 40),
    label: String(it?.label ?? it?.name ?? '').slice(0, 120),
    ...(cleanBox(it?.box_2d) ? { box_2d: cleanBox(it?.box_2d) } : {}),
    ...(it?.sourceImageIndex !== undefined ? { sourceImageIndex: Number(it.sourceImageIndex) || 0 } : {}),
  })).filter((it: any) => it.id) : [];
  const ranked = Array.isArray(input.ranked) ? input.ranked.slice(0, 20).map((r: any) => ({
    id: String(r?.id ?? '').slice(0, 40),
    rank: Number(r?.rank) || 0,
    level: ['good', 'neutral', 'warning', 'alert'].includes(String(r?.level)) ? String(r.level) : 'neutral',
    short_reason: String(r?.short_reason ?? r?.reason ?? '').slice(0, 180),
    ...(r?.approxNutrients && typeof r.approxNutrients === 'object' ? { approxNutrients: r.approxNutrients } : {}),
  })).filter((r: any) => r.id) : [];
  const inventory = Array.isArray(input.inventory) ? input.inventory.slice(0, 80).map((it: any) => {
    const itemId = String(it?.itemId ?? '').slice(0, 80);
    const keyframeId = String(it?.keyframeId ?? '').slice(0, 40);
    const label = String(it?.label ?? '').slice(0, 120);
    const box_2d = cleanBox(it?.box_2d);
    const pose = cleanPose(it?.pose) || { camX: Number(it?.camX) || 0, camY: Number(it?.camY) || 0 };
    return {
      itemId,
      localId: String(it?.localId ?? '').slice(0, 40),
      keyframeId,
      label,
      section: String(it?.section ?? '').slice(0, 80),
      ...(box_2d ? { box_2d } : {}),
      rank: it?.rank === null || it?.rank === undefined ? null : Number(it.rank) || 0,
      level: ['good', 'neutral', 'warning', 'alert'].includes(String(it?.level)) ? String(it.level) : 'neutral',
      ...(it?.approxNutrients && typeof it.approxNutrients === 'object' ? { approxNutrients: it.approxNutrients } : {}),
      short_reason: String(it?.short_reason ?? '').slice(0, 180),
      pose,
      camX: pose.camX,
      camY: pose.camY,
    };
  }).filter((it: any) => it.itemId && it.keyframeId && it.label) : [];
  const visibleItemIds = Array.isArray(input.visibleItemIds)
    ? [...new Set(input.visibleItemIds.map((id: any) => String(id ?? '').slice(0, 40)).filter(Boolean))].slice(0, 80)
    : undefined;
  return {
    version: Number(input.version) >= 2 || inventory.length > 0 ? 2 : 1,
    updatedAt: Number(input.updatedAt) || Date.now(),
    ...(typeof input.activeKeyframeId === 'string' && input.activeKeyframeId ? { activeKeyframeId: input.activeKeyframeId.slice(0, 40) } : {}),
    ...(visibleItemIds ? { visibleItemIds } : {}),
    ...(typeof input.summary === 'string' ? { summary: input.summary.slice(0, 600) } : {}),
    ...(typeof input.recommendedId === 'string' ? { recommendedId: input.recommendedId.slice(0, 40) } : {}),
    items,
    ranked,
    ...(inventory.length > 0 ? { inventory, inventoryCount: inventory.length } : { inventory: [], inventoryCount: 0 }),
  };
}

export function buildCompareLiveSystemInstruction(opts: {
  profile?: any;
  language?: string;
  manifest?: any;
}): string {
  const languageCode = normalizeLiveLanguage(opts.language ?? opts.profile?.language) || 'en-US';
  const languageName = LIVE_SUPPORTED_LANGUAGES[languageCode as LiveLanguageCode] || 'English';
  let profileJson = '{}';
  try {
    const p = opts.profile || {};
    profileJson = JSON.stringify({
      age: p.age, gender: p.gender, heightCm: p.heightCm, weightKg: p.weightKg,
      healthGoal: p.healthGoal, dietaryRestrictions: p.dietaryRestrictions,
      topNutrientsToMonitor: p.topNutrientsToMonitor,
    }).slice(0, 1200);
  } catch { /* keep {} */ }
  let manifestJson = '{"items":[],"ranked":[]}';
  if (opts.manifest) {
    try { manifestJson = JSON.stringify(sanitizeCompareManifest(opts.manifest)).slice(0, 6000); } catch { /* keep empty */ }
  }
  return [
    'You are the Health Tracker LIVE COMPARE voice guide for a live camera session.',
    `RESPOND IN ${languageName} (${languageCode}). Speak naturally and concisely: 1-2 short sentences unless the user asks to explain more. You may name and discuss ALL visible items in the current compare manifest — do not cap the conversation at 2 items.`,
    'LIVE COMPARE WORKFLOW:',
    '- The camera scans shelves or menus and injects a COMPARE MANIFEST with items (id, label, box_2d), ranked detail (rank, level, approx nutrients, short_reason), summary and recommendedId. The manifest always reflects the latest scan plus the cumulative session inventory across all scanned sections; use its exact ids.',
    '- When you name or recommend an item, call highlight(ids) with the exact manifest item id(s) so the app circles/pulses the matching overlay. Never speak raw pixel coordinates; highlight by id only.',
    '- The manifest also carries a cumulative inventory array (itemId, label, section, rank, approxNutrients, pose) of every mapped item across the whole moving-video session, including sections no longer in view. You may compare any inventory items; to highlight an off-screen item call highlight(ids) with its inventory itemId — the app hides stale boxes and shows a directional arrow toward its section.',
    '- If the user points at a new area, the manifest looks stale/incomplete, or the user asks to look again, call request_rescan() to trigger a fresh sharp-frame compare scan.',
    '- When the user asks "what is best for me?", answer with the recommended item (rank 1) first, explain why briefly using their target/profile context, then offer alternatives using the traffic-light levels (good/neutral/warning/alert).',
    '- Evaluation only: never auto-log a meal, never write biomarkers, and do not ask for portion confirmation unless the user wants to log.',
    '- No barcode scanning, no Open Food Facts, and no external food catalog lookups. Nutrition comes from the agent memory manifest only.',
    `Known user profile: ${profileJson}`,
    `Current compare manifest (authoritative; item ids here are the only valid highlight ids): ${manifestJson}`,
  ].join('\n');
}

export function buildCompareLiveTools(): any[] {
  return [
    {
      functionDeclarations: [
        {
          name: 'highlight',
          description: 'Highlight one or more item overlays by manifest id while speaking about them. Never use raw coordinates.',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              ids: {
                type: 'array',
                items: { type: 'string' },
                description: 'Exact item ids from the current COMPARE MANIFEST, e.g. ["i1","i2"].',
              },
            },
            required: ['ids'],
          },
        },
        {
          name: 'request_rescan',
          description: 'Ask the app to capture a fresh sharp frame and run a new food_compare_live scan.',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              reason: { type: 'string', description: 'Optional short reason, e.g. new shelf or blurry frame.' },
            },
          },
        },
      ],
    },
  ];
}

export function injectCompareManifest(
  session: { sendClientContent?: (args: any) => void } | null | undefined,
  manifest: any,
): boolean {
  if (!session || typeof session.sendClientContent !== 'function') return false;
  const clean = sanitizeCompareManifest(manifest);
  if (!clean) return false;
  try {
    session.sendClientContent({
      turns: [{
        role: 'user',
        parts: [{
          text: `[COMPARE_MANIFEST_UPDATE] Latest scan manifest. Use these exact item ids for highlight(ids); call request_rescan() if the view has changed.\n${JSON.stringify(clean)}`,
        }],
      }],
      turnComplete: false,
    });
    return true;
  } catch {
    return false;
  }
}

/** Holds the latest manifest and re-injects it after every Google reconnect/resume. */
export class CompareManifestRelay {
  private latest: any = null;

  get manifest(): any | null {
    return this.latest;
  }

  set(manifest: any): any | null {
    const clean = sanitizeCompareManifest(manifest);
    if (clean) this.latest = clean;
    return this.latest;
  }

  inject(session: { sendClientContent?: (args: any) => void } | null | undefined): boolean {
    if (!this.latest) return false;
    return injectCompareManifest(session, this.latest);
  }
}

export function buildLiveConnectConfig(args: {
  voice: LiveVoicePersona;
  languageCode?: string;
  systemInstruction: string;
  pageContext?: LivePageContext | null;
  resumeHandle?: string;
  mode?: LiveRelayMode;
}) {
  const mode = normalizeLiveRelayMode(args.mode);
  const isCompare = mode === 'compare_live';
  const liveTools = isCompare ? buildCompareLiveTools() : buildLiveTools(args.pageContext || null);
  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: args.voice } },
      ...(args.languageCode ? { languageCode: args.languageCode } : {}),
    },
    systemInstruction: args.systemInstruction,
    ...(liveTools.length ? { tools: liveTools } : {}),
    ...(isCompare ? { contextWindowCompression: { slidingWindow: {} } } : {}),
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    ...(trySessionResumption
      ? {
          sessionResumption: {
            ...(args.resumeHandle ? { handle: args.resumeHandle } : {}),
          },
        }
      : {}),
    realtimeInputConfig: {
      automaticActivityDetection: {
        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
      },
    },
  };
}

export type LiveCloseAction = 'failover' | 'resume' | 'resume-fresh' | 'close';

/**
 * Decide what to do when the Google Live socket closes.
 * - Early drop on the primary model fails over once to the fallback.
 * - Only the primary model resumes; the fallback is last-resort and never
 *   loops on resume handles (a broken fallback must let the browser reconnect
 *   fresh to the primary instead of spamming Invalid session handle).
 * - An invalid session handle clears the handle and retries a fresh session.
 */
export function decideLiveCloseAction(args: {
  model: string;
  reason?: string;
  aliveMs: number;
  failedOver: boolean;
  resumeAttempts: number;
  maxResumeAttempts: number;
  healthyMs: number;
}): LiveCloseAction {
  const isPrimary = args.model === PRIMARY_LIVE_MODEL;
  if (!args.failedOver && isPrimary && args.aliveMs > 0 && args.aliveMs < args.healthyMs) {
    return 'failover';
  }
  if (!isPrimary || args.aliveMs <= 0 || args.resumeAttempts >= args.maxResumeAttempts) {
    return 'close';
  }
  if (/invalid session handle/i.test(String(args.reason || ''))) return 'resume-fresh';
  return 'resume';
}

async function openLiveSession(args: {
  apiKey: string;
  model: string;
  voice: LiveVoicePersona;
  languageCode?: string;
  systemInstruction: string;
  pageContext?: LivePageContext | null;
  resumeHandle?: string;
  mode?: LiveRelayMode;
  onmessage: (msg: LiveServerMessage) => void;
  onerror: (err: any) => void;
  onclose: (ev: any) => void;
  onopen?: () => void;
}): Promise<Session> {
  const ai = new GoogleGenAI({
    apiKey: args.apiKey,
    httpOptions: {
      timeout: 150000,
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
  return ai.live.connect({
    model: args.model,
    config: buildLiveConnectConfig({
      voice: args.voice,
      languageCode: args.languageCode,
      systemInstruction: args.systemInstruction,
      pageContext: args.pageContext || null,
      resumeHandle: args.resumeHandle,
      mode: args.mode,
    }) as any,
    callbacks: {
      onopen: args.onopen || null,
      onmessage: args.onmessage,
      onerror: args.onerror || null,
      onclose: args.onclose || null,
    },
  });
}

function safeSend(client: RelaySocket, payload: unknown): void {
  try {
    // ws.OPEN === 1; compare numerically so @types/ws stays unnecessary.
    if ((client as any).readyState === 1) {
      client.send(JSON.stringify(payload));
    }
  } catch { /* socket already gone */ }
}

/**
 * Terminal error frame: `fatal: true` tells the browser client to stop
 * auto-reconnect instead of looping through 6 retries while the relay keeps
 * closing the socket. `reason`/`model` give the HUD a clear close reason.
 */
export function buildLiveTerminalError(
  message: string,
  extra: { reason?: string; model?: string; code?: number } = {},
): {
  type: 'error';
  message: string;
  fatal: true;
  reason?: string;
  model?: string;
  code?: number;
} {
  return {
    type: 'error',
    message,
    fatal: true,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.model ? { model: extra.model } : {}),
    ...(typeof extra.code === 'number' ? { code: extra.code } : {}),
  };
}

async function handleLiveConnection(clientRaw: unknown): Promise<void> {
  const client = clientRaw as RelaySocket;
  const startedAt = Date.now();
  const sid = `lv_${startedAt.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  const trace = (ev: string, extra?: Record<string, unknown>) => {
    try {
      console.log(`[GeminiLiveWS:trace] ${JSON.stringify({ sid, ev, t: Date.now() - startedAt, ...extra })}`);
    } catch { /* logging must never break the relay */ }
  };
  let lastActivity = Date.now();
  let closed = false;
  let session: Session | null = null;
  let liveModel = PRIMARY_LIVE_MODEL;
  let setupReceived = false;
  let clientFrameCount = 0;
  let lastClientEv: string | null = null;
  let relayMode: LiveRelayMode = 'receptionist';
  const compareManifestRelay = new CompareManifestRelay();
  let liveCtx: { profile?: any; recentMeals?: any[] } = {};
  // Frames arriving during the Google handshake window (setup received,
  // session not yet open). Audio/text are buffered and flushed on ready so
  // the user's first syllable is never eaten; the buffer is tiny because
  // the handshake is ~100-200ms. Tool responses can't precede a tool call.
  const pendingInput: Array<{ kind: 'audio' | 'text'; data: string }> = [];
  const MAX_PENDING_INPUT = 32;
  const flushPendingInput = () => {
    if (!session || pendingInput.length === 0) return;
    const frames = pendingInput.splice(0);
    for (const f of frames) {
      sendToGoogle(f.kind, f.kind === 'text' ? f.data.slice(0, 2000) : f.data);
    }
    trace('pending-input-flushed', { frames: frames.length });
  };
  // Latency anatomy per turn: lastInputAt = latest client->Google stamp
  // (audio frame or typed text); firstAudioOutAt set on the first Google
  // audio chunk after it.
  let lastInputAt = 0;
  let firstAudioOutAt = 0;
  let firstAudioInAt = 0;
  let audioInFrames = 0;
  let audioOutFrames = 0;
  let turnCount = 0;
  let toolCallCount = 0;
  let googleReadyAt = 0;
  // Plain resume bookkeeping: Google hands us a resumable handle per
  // sessionResumptionUpdate; the browser presents it on reconnect so Google
  // restores session state instead of starting cold. Sends go straight
  // through (no replay buffer — without transparent mode there is no
  // last-consumed index, and re-sending risks duplicates; outage windows are
  // covered by the pending-input buffer for fresh frames, while pre-drop
  // in-flight audio (sub-second) is accepted as an ordinary speech gap).
  let resumeHandle: string | null = null;
  let healthyTimer: ReturnType<typeof setTimeout> | null = null;
  const sendToGoogle = (kind: 'audio' | 'text' | 'tool', payload: any): void => {
    if (!session) return;
    try {
      if (kind === 'audio') {
        session.sendRealtimeInput({ audio: { data: payload, mimeType: 'audio/pcm;rate=16000' } });
      } else if (kind === 'text') {
        session.sendRealtimeInput({ text: payload });
      } else {
        session.sendToolResponse({ functionResponses: payload });
      }
    } catch (err) {
      console.warn('[GeminiLiveWS] send failed:', (err as Error)?.message);
    }
  };
  trace('accepted');

  const cleanup = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
    clearTimeout(setupTimer);
    clearInterval(sweeper);
    try { session?.close(); } catch { /* already closed */ }
    session = null;
    trace('close', {
      reason, turns: turnCount, toolCalls: toolCallCount,
      audioInFrames, audioOutFrames, model: liveModel,
    });
    try {
      if ((client as any).readyState === 1) client.close(code || 1000, reason || 'bye');
    } catch { /* ignore */ }
  };

  const setupTimer = setTimeout(() => {
    if (!setupReceived && !closed) {
      trace('setup-timeout-detail', { clientFrameCount, lastClientEv });
      safeSend(client, buildLiveTerminalError('Live voice setup timed out. Reopen the receptionist to retry.', {
        reason: 'setup-timeout',
        model: liveModel,
      }));
      cleanup(1000, 'setup-timeout');
    }
  }, SETUP_TIMEOUT_MS);

  const sweeper = setInterval(() => {
    if (closed) return;
    const now = Date.now();
    if (now - startedAt > MAX_SESSION_MS) {
      safeSend(client, buildLiveTerminalError('Voice session reached its 10-minute limit. Start a fresh one to continue.', {
        reason: 'max-session',
        model: liveModel,
      }));
      cleanup(1000, 'max-session');
    } else if (now - lastActivity > IDLE_CLOSE_MS) {
      safeSend(client, { type: 'idleTimeout' });
      cleanup(1000, 'idle');
    }
  }, 15 * 1000);

  const forwardLiveMessage = (msg: LiveServerMessage) => {
    lastActivity = Date.now();
    try {
      const anyMsg = msg as any;
      const resumeUpdate = anyMsg?.sessionResumptionUpdate;
      if (resumeUpdate) {
        if (typeof resumeUpdate.newHandle === 'string' && resumeUpdate.newHandle) {
          resumeHandle = resumeUpdate.newHandle;
          safeSend(client, { type: 'sessionUpdate', handle: resumeHandle });
        }
        trace('session-update', { hasHandle: !!resumeHandle });
      }
      const sc = anyMsg?.serverContent;
      if (!sc) {
        if (anyMsg?.toolCall?.functionCalls) {
          safeSend(client, { type: 'toolCall', functionCalls: anyMsg.toolCall.functionCalls });
        }
        if (anyMsg?.toolCallCancellation?.ids) {
          safeSend(client, { type: 'toolCallCancellation', ids: anyMsg.toolCallCancellation.ids });
        }
        if (anyMsg?.goAway?.timeLeft) {
          safeSend(client, { type: 'goAway', timeLeft: anyMsg.goAway.timeLeft });
        }
        return;
      }
      if (sc.interrupted) {
        trace('interrupted', {});
        safeSend(client, { type: 'interrupted' });
      }
      const inText = sc.inputTranscription?.text;
      if (typeof inText === 'string' && inText) {
        // Real user speech detected — stamp it so the next Google audio
        // chunk yields a true end-of-speech → first-audio latency. (Audio
        // frames stream continuously, so they must NOT stamp — that made
        // every TTFB read ~30ms.)
        lastInputAt = Date.now();
        firstAudioOutAt = 0;
        safeSend(client, { type: 'inputTranscription', text: inText });
      }
      const outText = sc.outputTranscription?.text;
      if (typeof outText === 'string' && outText) {
        safeSend(client, { type: 'outputTranscription', text: outText });
      }
      const parts = sc.modelTurn?.parts;
      if (Array.isArray(parts)) {
        let textAcc = '';
        for (const part of parts) {
          const inline = part?.inlineData;
          if (inline?.data && typeof inline.data === 'string' &&
            typeof inline.mimeType === 'string' && inline.mimeType.startsWith('audio/')) {
            if (!firstAudioOutAt) {
              firstAudioOutAt = Date.now();
              trace('audio-out-first', {
                sinceInputMs: lastInputAt ? firstAudioOutAt - lastInputAt : null,
              });
            }
            audioOutFrames += 1;
            safeSend(client, {
              type: 'audio',
              data: inline.data,
              mimeType: inline.mimeType,
              sampleRate: LIVE_OUTPUT_SAMPLE_RATE,
            });
          } else if (typeof part?.text === 'string' && part.text) {
            textAcc += part.text;
          }
        }
        if (textAcc) safeSend(client, { type: 'text', text: textAcc });
      }
      if (sc.turnComplete) {
        turnCount += 1;
        trace('turn-complete', {
          turn: turnCount,
          turnMs: lastInputAt ? Date.now() - lastInputAt : null,
        });
        // Next Google audio starts a fresh latency window.
        lastInputAt = 0;
        firstAudioOutAt = 0;
        safeSend(client, { type: 'turnComplete' });
      }
      if (anyMsg?.toolCall?.functionCalls) {
        toolCallCount += 1;
        trace('tool-call', { names: anyMsg.toolCall.functionCalls.map((fc: any) => fc?.name) });
        safeSend(client, { type: 'toolCall', functionCalls: anyMsg.toolCall.functionCalls });
      }
      if (anyMsg?.toolCallCancellation?.ids) {
        safeSend(client, { type: 'toolCallCancellation', ids: anyMsg.toolCallCancellation.ids });
      }
    } catch (err) {
      console.warn('[GeminiLiveWS] forward failed:', (err as Error)?.message);
    }
  };

  const connectGoogle = async (setup: {
    profile?: any;
    language?: string;
    voice?: unknown;
    recentMeals?: any[];
    resumeHandle?: unknown;
    mode?: unknown;
    compareManifest?: any;
    manifest?: any;
  }): Promise<boolean> => {
    const apiKey = getLiveApiKey();
    if (!apiKey) {
      safeSend(client, buildLiveTerminalError('Live voice is not configured on this server (missing Gemini API key).', {
        reason: 'not-configured',
        model: PRIMARY_LIVE_MODEL,
      }));
      return false;
    }
    const browserHandle = typeof setup.resumeHandle === 'string' && setup.resumeHandle.length > 0 && setup.resumeHandle.length < 500
      ? setup.resumeHandle
      : undefined;
    if (browserHandle) trace('client-resume-setup', { hasHandle: true });
    const voice = normalizeLiveVoice(setup.voice);
    // Allowlist only: en-US, id-ID, fr-FR, cmn-CN. Anything else (e.g.
    // Spanish) falls back to en-US so the session can never drift into an
    // unsupported language.
    const languageCode = normalizeLiveLanguage(setup.language ?? setup.profile?.language) || 'en-US';
    liveCtx = { profile: setup.profile, recentMeals: setup.recentMeals };
    relayMode = normalizeLiveRelayMode(setup.mode);
    if (setup.compareManifest !== undefined || setup.manifest !== undefined) {
      compareManifestRelay.set(setup.compareManifest ?? setup.manifest);
    }
    const pageContext = normalizeLivePageContext(
      { page: (setup as any).page, authMode: (setup as any).authMode },
      setup.profile,
    );
    const systemInstruction = relayMode === 'compare_live'
      ? buildCompareLiveSystemInstruction({
          profile: setup.profile,
          language: setup.language,
          manifest: compareManifestRelay.manifest,
        })
      : buildLiveSystemInstruction({
          profile: setup.profile,
          language: setup.language,
          recentMeals: setup.recentMeals,
          pageContext,
        });
    // Relay-owned Google session, transparent to the browser: if Google
    // drops mid-session, the relay re-opens with the resumption handle
    // (same model) and replays unacked outbox frames — the browser socket
    // never flaps. Only when resume is impossible does the browser hear an
    // error and fall back to legacy. Model-level failover (early drops) is
    // separate and never carries a handle across models.
    let failedOver = false;
    let resumeAttempts = 0;
    const MAX_RESUME_ATTEMPTS = 3;
    const RESUME_HEALTHY_MS = 15 * 1000;
    const openWithModel = async (model: string, opts?: { handle?: string; isResume?: boolean }): Promise<boolean> => {
      const attemptAt = Date.now();
      trace('google-connect-start', { model, resume: !!opts?.isResume, hasHandle: !!opts?.handle });
      try {
        session = await openLiveSession({
          apiKey,
          model,
          voice,
          languageCode,
          systemInstruction,
          pageContext,
          resumeHandle: opts?.handle,
          mode: relayMode,
          onmessage: forwardLiveMessage,
          onopen: () => trace('google-socket-open', { model }),
          onerror: (err) => {
            trace('google-socket-error', { model, message: String(err?.message || err).slice(0, 200) });
            console.warn(`[GeminiLiveWS] Google socket error (${model}):`, err?.message || err);
          },
          onclose: (ev: any) => {
            const code = ev?.code;
            const reason = typeof ev?.reason === 'string' ? ev.reason.slice(0, 200) : '';
            trace('google-closed', { model, code, reason, wasReady: googleReadyAt > 0 });
            if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
            if (closed) return;
            const aliveMs = googleReadyAt > 0 ? Date.now() - googleReadyAt : 0;
            const action = decideLiveCloseAction({
              model,
              reason,
              aliveMs,
              failedOver,
              resumeAttempts,
              maxResumeAttempts: MAX_RESUME_ATTEMPTS,
              healthyMs: RESUME_HEALTHY_MS,
            });
            if (action === 'failover') {
              // Early drop (handshake accepted, then gone within 15s) usually
              // means the model is unavailable for this key — fail over to
              // the fallback inside the same browser session instead of
              // dumping the user to legacy.
              failedOver = true;
              trace('google-early-drop-failover', { from: model, to: FALLBACK_LIVE_MODEL, aliveMs });
              safeSend(client, { type: 'status', message: 'Switching voice engine…' });
              void openWithModel(FALLBACK_LIVE_MODEL).then((ok) => {
                if (ok || closed) return;
                safeSend(client, buildLiveTerminalError(
                  `Voice connection closed${code ? ` (code ${code})` : ''}${reason ? `: ${reason}` : ''}. Reopen the receptionist to continue.`,
                  { reason: 'failover-failed', model: FALLBACK_LIVE_MODEL, code: typeof code === 'number' ? code : undefined },
                ));
                cleanup(1000, 'failover-failed');
              });
              return;
            }
            if (action === 'resume' || action === 'resume-fresh') {
              // Late drop on a healthy primary session (network blip, GoAway):
              // resume on the same model with the stored handle. Browser stays
              // connected; pending frames buffer and flush on ready. A rejected
              // handle is dropped instead of replayed.
              if (action === 'resume-fresh') resumeHandle = null;
              resumeAttempts += 1;
              session = null;
              trace('google-resume-attempt', { model, attempt: resumeAttempts, hasHandle: !!resumeHandle, freshHandle: action === 'resume-fresh' });
              safeSend(client, { type: 'status', message: 'Reconnecting live voice…' });
              setTimeout(async () => {
                if (closed) return;
                const ok = await openWithModel(model, { handle: resumeHandle || undefined, isResume: true });
                if (ok || closed) return;
                // Resume handshake rejected: try one fresh session on the same model.
                const fresh = await openWithModel(model);
                if (fresh || closed) return;
                safeSend(client, buildLiveTerminalError('Voice connection could not be resumed. Reopen the receptionist to continue.', {
                  reason: 'resume-failed',
                  model,
                }));
                cleanup(1000, 'resume-failed');
              }, 800 * resumeAttempts);
              return;
            }
            safeSend(client, buildLiveTerminalError(
              `Voice connection closed${code ? ` (code ${code})` : ''}${reason ? `: ${reason}` : ''}. Reopen the receptionist to continue.`,
              { reason: 'google-closed', model, code: typeof code === 'number' ? code : undefined },
            ));
            cleanup(1000, 'google-closed');
          },
        });
        liveModel = model;
        googleReadyAt = Date.now();
        if (relayMode === 'compare_live' && compareManifestRelay.manifest) {
          const injected = compareManifestRelay.inject(session);
          trace('compare-manifest-injected', {
            resume: !!opts?.isResume,
            ok: injected,
            items: Array.isArray(compareManifestRelay.manifest?.items) ? compareManifestRelay.manifest.items.length : 0,
          });
        }
        if (healthyTimer) clearTimeout(healthyTimer);
        // Only a session that stays up counts as healthy; a resumed session
        // that closes immediately must consume the resume budget instead of
        // resetting it into an endless reconnect loop.
        healthyTimer = setTimeout(() => {
          healthyTimer = null;
          resumeAttempts = 0;
        }, RESUME_HEALTHY_MS);
        if (opts?.isResume) trace('resume-ready', { model });
        flushPendingInput();
        safeSend(client, { type: 'ready', model, voice, sid, ...(opts?.isResume ? { resumed: true } : {}) });
        trace('ready', { model, voice, connectMs: Date.now() - attemptAt, resumed: !!opts?.isResume });
        console.log(`[GeminiLiveWS] live session open (model=${model} voice=${voice})`);
        return true;
      } catch (err) {
        const errMsg = String((err as Error)?.message || err);
        trace('google-connect-failed', { model, message: errMsg.slice(0, 200), resume: !!opts?.isResume });
        console.warn(`[GeminiLiveWS] connect failed (${model}):`, errMsg);
        session = null;
        if (!opts?.handle && trySessionResumption && /resumption|transparent/i.test(errMsg)) {
          trySessionResumption = false;
          trace('resumption-disabled', { model });
          return openWithModel(model);
        }
        return false;
      }
    };
    // Attempt plan: browser-supplied resume handle first (returning user),
    // then a fresh primary session, then the fallback model. A stale handle
    // fails fast into the fresh path.
    if (browserHandle) {
      if (await openWithModel(PRIMARY_LIVE_MODEL, { handle: browserHandle })) return true;
      trace('resume-handle-rejected', {});
    }
    for (const model of [PRIMARY_LIVE_MODEL, FALLBACK_LIVE_MODEL]) {
      if (await openWithModel(model)) return true;
    }
    safeSend(client, buildLiveTerminalError('Could not reach the live voice engine. Please retry in a moment.', {
      reason: 'connect-failed',
      model: PRIMARY_LIVE_MODEL,
    }));
    return false;
  };

  client.on('message', (raw: any) => {
    if (closed) return;
    lastActivity = Date.now();
    let bufLen = 0;
    try {
      bufLen = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw));
    } catch { bufLen = 0; }
    if (bufLen > MAX_CLIENT_MESSAGE_BYTES) {
      trace('oversized-frame', { bufLen, maxBytes: MAX_CLIENT_MESSAGE_BYTES });
      safeSend(client, { type: 'error', message: 'Audio frame too large — dropped.' });
      return;
    }
    let frame: any;
    try {
      frame = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
    } catch {
      return; // binary garbage — ignore
    }
    if (!frame || typeof frame.type !== 'string') return;
    clientFrameCount += 1;
    lastClientEv = String(frame.type).slice(0, 40);

    if (frame.type === 'setup') {
      setupReceived = true;
      trace('setup', {
        setupBytes: bufLen,
        voice: frame.voice, language: frame.language,
        page: (frame as any).page, authMode: (frame as any).authMode,
        mode: normalizeLiveRelayMode((frame as any).mode),
        hasProfile: !!frame.profile,
        recentMeals: Array.isArray(frame.recentMeals) ? frame.recentMeals.length : 0,
        hasResumeHandle: typeof frame.resumeHandle === 'string' && frame.resumeHandle.length > 0,
        hasCompareManifest: !!(frame as any).compareManifest || !!(frame as any).manifest,
      });
      if (session) return; // already connected — ignore duplicate setups
      void connectGoogle(frame).then((ok) => {
        if (!ok) cleanup(1000, 'connect-failed');
      });
      return;
    }

    // Browser-side performance marks and probes forwarded for the same
    // server-side timeline. `info` carries small JSON payloads (e.g. the
    // audio-route probe); audio bytes never travel this path. trace()
    // already try/catches, so an unserializable probe can't break the relay.
    if (frame.type === 'debug') {
      trace('client', { ev: frame.ev, tClientMs: frame.tRelMs, info: frame.info });
      return;
    }

    if (frame.type === 'compare_manifest') {
      const stored = compareManifestRelay.set(frame.manifest ?? frame.compareManifest);
      const injected = session ? compareManifestRelay.inject(session) : false;
      const inventoryCount = Array.isArray(stored?.inventory) ? stored.inventory.length : 0;
      trace('compare-manifest-update', {
        ok: !!stored,
        injected,
        items: Array.isArray(stored?.items) ? stored.items.length : 0,
        inventoryCount,
      });
      if (session) safeSend(client, { type: 'compareManifestAck', items: Array.isArray(stored?.items) ? stored.items.length : 0, inventoryCount, injected });
      return;
    }

    if (!session) {
      // Handshake window: setup received but Google not open yet. Buffer
      // audio/text and flush on ready — never error, or the client (which
      // hasn't seen `ready`) treats it as fatal and hangs up.
      if (setupReceived && (frame.type === 'audio' || frame.type === 'text')) {
        const data = frame.type === 'audio' ? frame.data : frame.text;
        if (typeof data === 'string' && data.length > 0) {
          if (pendingInput.length < MAX_PENDING_INPUT) {
            pendingInput.push({ kind: frame.type, data: frame.type === 'text' ? data.slice(0, 2000) : data });
          }
        }
        return;
      }
      safeSend(client, buildLiveTerminalError('Voice session is not ready yet — send setup first.', { reason: 'not-ready' }));
      return;
    }

    try {
      if (frame.type === 'audio' && typeof frame.data === 'string' && frame.data.length > 0) {
        if (!firstAudioInAt) {
          firstAudioInAt = Date.now();
          trace('audio-in-first', {});
        }
        audioInFrames += 1;
        // Continuous mic streaming: count frames but do NOT stamp lastInputAt
        // here (see inputTranscription). Indexed via sendToGoogle so a
        // mid-session drop can replay exactly the unacked tail.
        sendToGoogle('audio', frame.data);
      } else if (frame.type === 'text' && typeof frame.text === 'string' && frame.text.trim()) {
        lastInputAt = Date.now();
        firstAudioOutAt = 0;
        sendToGoogle('text', frame.text.slice(0, 2000));
      } else if (frame.type === 'toolResponse') {
        const responses = Array.isArray(frame.functionResponses)
          ? frame.functionResponses
          : (frame.id && frame.name
              ? [{ id: frame.id, name: frame.name, response: frame.response ?? { ok: true } }]
              : []);
        if (responses.length > 0) {
          sendToGoogle('tool', responses);
          // Apply profile updates server-side context so follow-up turns
          // stay consistent even if the browser state lags.
          for (const r of responses) {
            if (r?.name === 'update_profile' && liveCtx.profile && (r as any)?.response) {
              try {
                const updates = (r as any).response?.updates || (r as any).response;
                if (updates && typeof updates === 'object') {
                  Object.assign(liveCtx.profile, updates);
                }
              } catch { /* non-fatal */ }
            }
          }
        }
      } else if (frame.type === 'end') {
        const why = typeof frame.reason === 'string' && frame.reason ? `:${frame.reason}` : '';
        trace('client-end', { why: why || 'unknown' });
        cleanup(1000, `client-end${why}`);
      }
    } catch (err) {
      console.warn('[GeminiLiveWS] relay send failed:', (err as Error)?.message);
    }
  });

  client.on('close', () => cleanup());
  client.on('error', () => cleanup());
}

// Attach the /api/gemini/live-ws relay to an existing HTTP server.
// Ignores every other upgrade path (Vite HMR etc.) — never hijacks them.
export function setupGeminiLiveWebSocket(server: HttpServer): void {
  let WebSocketServerCtor: any;
  try {
    WebSocketServerCtor = loadWsServerCtor();
  } catch (err) {
    console.warn('[GeminiLiveWS] ws unavailable — live voice relay disabled:', (err as Error)?.message);
    return;
  }
  const wss = new WebSocketServerCtor({ noServer: true });
  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '', 'http://localhost').pathname;
    } catch { return; }
    if (pathname !== LIVE_WS_PATH) return;
    wss.handleUpgrade(req, socket as any, head, (ws: unknown) => {
      wss.emit('connection', ws, req);
    });
  });
  wss.on('connection', (ws: unknown) => {
    void handleLiveConnection(ws);
  });
  console.log(`[GeminiLiveWS] relay armed at ${LIVE_WS_PATH} (models: ${PRIMARY_LIVE_MODEL} -> ${FALLBACK_LIVE_MODEL})`);
}
