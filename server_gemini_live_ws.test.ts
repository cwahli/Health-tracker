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
