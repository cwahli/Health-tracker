import { describe, it, expect } from 'vitest';
import {
  normalizeLivePageContext,
  buildLiveSystemInstruction,
  buildLiveTools,
} from './server_gemini_live_ws.js';

describe('live page context', () => {
  it('sanitizes page and derives logged-out + empty profile', () => {
    expect(normalizeLivePageContext({ page: 'signup', authMode: 'signup' }, null)).toEqual({
      page: 'signup', authState: 'logged-out', authMode: 'signup', profileEmpty: true,
    });
    expect(normalizeLivePageContext({ page: '"><evil' }, { age: 30 })).toEqual({
      page: 'unknown', authState: 'logged-in', profileEmpty: false,
    });
    expect(normalizeLivePageContext({ page: 'food' }, { nickname: 'Bo' })).toEqual({
      page: 'food', authState: 'logged-in', profileEmpty: true,
    });
  });

  it('auth pages get signup walkthrough rules, never health forms', () => {
    const text = buildLiveSystemInstruction({
      language: 'id',
      profile: null,
      pageContext: { page: 'signup', authState: 'logged-out', authMode: 'signup', profileEmpty: true },
    });
    expect(text).toContain('AUTH screen (SIGN UP)');
    expect(text).toContain('Ask NOTHING else — no age, height, weight, goals, or labs');
  });

  it('empty logged-in profiles get profile-fill rules, tabs get tailored help', () => {
    const text = buildLiveSystemInstruction({
      language: 'en',
      profile: { language: 'en' },
      pageContext: { page: 'food', authState: 'logged-in', profileEmpty: true },
    });
    expect(text).toContain('health profile is empty');
    expect(text).toContain('food tab');
  });

  it('no page context means no page rules (legacy callers unaffected)', () => {
    const text = buildLiveSystemInstruction({ language: 'en', profile: { language: 'en' } });
    expect(text).not.toContain('PAGE RULE');
    expect(text).not.toContain('SITUATION');
  });

  it('auth sessions declare no tools; logged-in sessions keep all four', () => {
    expect(buildLiveTools({ page: 'signup', authState: 'logged-out', profileEmpty: true })).toEqual([]);
    expect(buildLiveTools({ page: 'food', authState: 'logged-in', profileEmpty: false }).length).toBe(1);
    expect(buildLiveTools(null).length).toBe(1);
    const authText = buildLiveSystemInstruction({
      language: 'id', profile: null,
      pageContext: { page: 'auth', authState: 'logged-out', profileEmpty: true },
    });
    expect(authText).toContain('no app tools on this screen');
  });
});

describe('live failover model id', () => {
  it('uses a model id the Live API actually serves', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    expect(mod.PRIMARY_LIVE_MODEL).toBe('gemini-3.8-live');
    expect(mod.FALLBACK_LIVE_MODEL).toBe('gemini-2.5-flash-native-audio-latest');
    expect(mod.FALLBACK_LIVE_MODEL).not.toBe(mod.PRIMARY_LIVE_MODEL);
    expect(mod.PRIMARY_LIVE_MODEL).not.toBe('gemini-live-1');
  });

  it('resumes only the primary model and drops invalid session handles', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    const base = {
      failedOver: false,
      aliveMs: 40000,
      resumeAttempts: 0,
      maxResumeAttempts: 3,
      healthyMs: 15000,
      reason: '',
    };
    const primary = mod.PRIMARY_LIVE_MODEL;
    const fallback = mod.FALLBACK_LIVE_MODEL;
    // Healthy primary late drop resumes with its handle.
    expect(mod.decideLiveCloseAction({ ...base, model: primary })).toBe('resume');
    // Invalid session handle clears the handle instead of replaying it.
    expect(mod.decideLiveCloseAction({
      ...base, model: primary, reason: 'Invalid session handle',
    })).toBe('resume-fresh');
    // Early primary drop fails over once.
    expect(mod.decideLiveCloseAction({
      ...base, model: primary, aliveMs: 2400,
    })).toBe('failover');
    // The fallback is last-resort: never resume-loop it after it closes.
    expect(mod.decideLiveCloseAction({
      ...base, model: fallback, failedOver: true, reason: 'Invalid session handle',
    })).toBe('close');
    expect(mod.decideLiveCloseAction({
      ...base, model: fallback, aliveMs: 8000,
    })).toBe('close');
    // Exhausted resume budget closes cleanly.
    expect(mod.decideLiveCloseAction({
      ...base, model: primary, resumeAttempts: 3,
    })).toBe('close');
  });
});

describe('compare_live mode (M1 #937)', () => {
  it('dedicated compare_live prompt is not the 2-item-capped receptionist prompt', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    expect(typeof mod.buildCompareLiveSystemInstruction).toBe('function');
    const text = mod.buildCompareLiveSystemInstruction({
      language: 'en',
      profile: { age: 34, language: 'en', topNutrientsToMonitor: ['sodium', 'addedSugar'] },
      manifest: { items: [{ id: 'i1', label: 'Nasi Uduk / Coconut Rice' }] },
    });
    expect(text).toContain('LIVE COMPARE');
    expect(text).toContain('highlight(ids)');
    expect(text).toContain('request_rescan');
    expect(text).not.toContain('voice receptionist');
    expect(text).not.toContain('never list more than 2 items aloud');
    expect(text).toContain('Nasi Uduk');
  });

  it('compare_live declares highlight(ids) and request_rescan() tools', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    const tools = mod.buildCompareLiveTools();
    expect(Array.isArray(tools)).toBe(true);
    const decls = tools[0].functionDeclarations.map((d: any) => d.name);
    expect(decls).toEqual(['highlight', 'request_rescan']);
    const highlight = tools[0].functionDeclarations.find((d: any) => d.name === 'highlight');
    expect(highlight.parametersJsonSchema.properties.ids.type).toBe('array');
    expect(highlight.parametersJsonSchema.required).toContain('ids');
    expect(tools[0].functionDeclarations.find((d: any) => d.name === 'request_rescan')).toBeTruthy();
    expect(decls).not.toContain('update_profile');
  });

  it('injectCompareManifest sends sendClientContent with turnComplete:false', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    const calls: any[] = [];
    const session = { sendClientContent: (args: any) => calls.push(args) };
    const manifest = {
      version: 1,
      items: [{ id: 'i1', label: 'Soto Ayam / Chicken Soup', box_2d: [100, 100, 400, 500] }],
      ranked: [{ id: 'i1', rank: 1, level: 'good' }],
      recommendedId: 'i1',
    };
    expect(mod.injectCompareManifest(session, manifest)).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0].turnComplete).toBe(false);
    expect(calls[0].turns[0].role).toBe('user');
    const text = calls[0].turns[0].parts[0].text;
    expect(text).toContain('COMPARE_MANIFEST');
    expect(text).toContain('Soto Ayam / Chicken Soup');
    expect(text).toContain('"id":"i1"');
    expect(mod.injectCompareManifest(null, manifest)).toBe(false);
  });

  it('preserves cumulative session inventory and active keyframe fields in sanitizeCompareManifest', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    const clean = mod.sanitizeCompareManifest({
      version: 2,
      updatedAt: 999,
      activeKeyframeId: 'kf_2',
      visibleItemIds: ['i1', 'i2', 'i1'],
      items: [{ id: 'i1', label: 'Freezer peas', box_2d: [10, 20, 300, 400] }],
      ranked: [{ id: 'i1', rank: 1, level: 'good', short_reason: 'High protein', approxNutrients: { protein: 12 } }],
      recommendedId: 'i1',
      inventory: [
        {
          itemId: 'kf_1_i2', localId: 'i2', keyframeId: 'kf_1', label: 'TopShelf Yogurt / Yogurt',
          section: 'top-shelf', box_2d: [500, 500, 900, 900], rank: 1, level: 'good',
          approxNutrients: { calories: 120, protein: 10 }, short_reason: 'High protein, low sugar.',
          pose: { camX: 0.7, camY: 0.7 }, camX: 0.7, camY: 0.7,
        },
        { itemId: 'kf_2_i1', localId: 'i1', keyframeId: 'kf_2', label: 'Freezer peas', section: 'freezer', box_2d: [10, 20, 300, 400], rank: 1, level: 'good', approxNutrients: { protein: 12 }, short_reason: '', pose: { camX: 2, camY: 1 }, camX: 2, camY: 1 },
        { itemId: 'bad' }, // filtered out for missing keyframe/label
      ],
    });
    expect(clean.version).toBe(2);
    expect(clean.activeKeyframeId).toBe('kf_2');
    expect(clean.visibleItemIds).toEqual(['i1', 'i2']);
    expect(clean.items.map((it: any) => it.label)).toEqual(['Freezer peas']);
    expect(clean.inventory).toHaveLength(2);
    expect(clean.inventory[0]).toMatchObject({
      itemId: 'kf_1_i2', keyframeId: 'kf_1', label: 'TopShelf Yogurt / Yogurt', section: 'top-shelf',
      rank: 1, level: 'good', camX: 0.7, camY: 0.7, pose: { camX: 0.7, camY: 0.7 },
    });
    expect(clean.inventory[0].approxNutrients).toEqual({ calories: 120, protein: 10 });
    expect(clean.inventoryCount).toBe(2);
  });

  it('compare system instruction explains cumulative inventory and off-screen highlight guidance', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    const text = mod.buildCompareLiveSystemInstruction({
      language: 'en',
      manifest: {
        version: 2,
        items: [{ id: 'i1', label: 'Freezer peas' }],
        ranked: [],
        inventory: [{ itemId: 'kf_1_i2', keyframeId: 'kf_1', label: 'Yogurt', section: 'top-shelf' }],
      },
    });
    expect(text).toMatch(/cumulative.*inventory/i);
    expect(text).toMatch(/off-screen/i);
    expect(text).toMatch(/inventory itemId/i);
    expect(text).toContain('kf_1_i2');
  });

  it('re-injects the latest manifest into every new/resumed session after reconnect', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    const relay = new mod.CompareManifestRelay();
    relay.set({ items: [{ id: 'i1', label: 'First scan' }], ranked: [] });
    const firstCalls: any[] = [];
    expect(relay.inject({ sendClientContent: (a: any) => firstCalls.push(a) })).toBe(true);
    expect(firstCalls[0].turns[0].parts[0].text).toContain('First scan');
    // New scan arrives while connected; reconnect opens a fresh Google session.
    relay.set({ items: [{ id: 'i2', label: 'Second scan' }], ranked: [] });
    const resumedCalls: any[] = [];
    expect(relay.inject({ sendClientContent: (a: any) => resumedCalls.push(a) })).toBe(true);
    expect(resumedCalls[0].turnComplete).toBe(false);
    expect(resumedCalls[0].turns[0].parts[0].text).toContain('Second scan');
    expect(resumedCalls[0].turns[0].parts[0].text).not.toContain('First scan');
  });

  it('compare_live connect config enables contextWindowCompression and compare tools', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    expect(typeof mod.buildLiveConnectConfig).toBe('function');
    const cfg = mod.buildLiveConnectConfig({
      mode: 'compare_live',
      voice: 'Aoede',
      languageCode: 'en-US',
      systemInstruction: 'compare prompt',
      pageContext: null,
    });
    expect(cfg.contextWindowCompression).toBeTruthy();
    expect(cfg.contextWindowCompression.slidingWindow).toBeTruthy();
    const names = cfg.tools[0].functionDeclarations.map((d: any) => d.name);
    expect(names).toEqual(['highlight', 'request_rescan']);
    const normal = mod.buildLiveConnectConfig({
      mode: 'receptionist',
      voice: 'Aoede',
      languageCode: 'en-US',
      systemInstruction: 'receptionist prompt',
      pageContext: { page: 'food', authState: 'logged-in', profileEmpty: false },
    });
    expect(normal.tools[0].functionDeclarations.map((d: any) => d.name)).toContain('update_profile');
  });
});

describe('live terminal error frames (Contract #934)', () => {
  it('buildLiveTerminalError marks fatal + reason + model so the client stops reconnecting', async () => {
    const mod: any = await import('./server_gemini_live_ws.js');
    expect(mod.buildLiveTerminalError('Voice connection closed (1006).', {
      reason: 'google-closed',
      model: 'gemini-3.8-live',
      code: 1006,
    })).toEqual({
      type: 'error',
      message: 'Voice connection closed (1006).',
      fatal: true,
      reason: 'google-closed',
      model: 'gemini-3.8-live',
      code: 1006,
    });
    expect(mod.buildLiveTerminalError('x')).toEqual({ type: 'error', message: 'x', fatal: true });
  });
});
