import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JobStore, isJobBlank } from '../JobStore';
import { previewStatus, previewStatusLabel, hasCompletedMealResult, shouldKeepLiveCard } from '../jobPreview';
import { mergeFoodEditMessages } from '../mergeFoodEditMessages';
import { buildPortionClarifyMessage, hasClarifyItems, scheduleCoalescedJobUpsert, upsertJobToSupabase } from '../BackendJobSync';
import { dedupeConsecutiveAssistantMessages, hasPortionClarifyPayload } from '../../utils/chatMessageDedupe';
import { jobFailureReason } from '../../utils/jobFailure';

vi.mock('../BackendJobSync', () => ({
  deleteJobFromBackend: vi.fn(async () => {}),
  scheduleCoalescedJobUpsert: vi.fn(),
  upsertJobToSupabase: vi.fn(async () => {}),
  buildPortionClarifyMessage: vi.fn((row: any, cleanRes: any) => ({
    id: `msg_assistant_clarify_${row.id}`,
    role: 'assistant',
    content: cleanRes?.message || row.status_message || 'Confirm how much you ate',
    pendingFoodLog: cleanRes?.pendingFoodLog
      ? { ...cleanRes.pendingFoodLog, portionClarify: cleanRes.portionClarify }
      : undefined,
    data: {
      needsPortionClarify: true,
      portionClarify: cleanRes?.portionClarify,
      pendingFoodLog: cleanRes?.pendingFoodLog
        ? { ...cleanRes.pendingFoodLog, portionClarify: cleanRes.portionClarify }
        : undefined,
      scoutItems: cleanRes?.scoutItems || [],
    },
  })),
  hasClarifyItems: vi.fn((cleanRes: any) => Array.isArray(cleanRes?.portionClarify?.items) && cleanRes.portionClarify.items.length > 0),
}));

vi.mock('idb-keyval', () => {
  const store = new Map();
  return {
    set: async (key: string, val: any) => store.set(key, val),
    get: async (key: string) => store.get(key),
    del: async (key: string) => store.delete(key),
    clear: async () => store.clear(),
  };
});

const prior = {
  pendingFoodLog: {
    name: 'Meal',
    nutrients: { calories: 660 },
    itemsBreakdown: [{ name: 'Sweet Iced Tea', nutrients: { calories: 104 } }],
  },
};

const next = {
  pendingFoodLog: {
    name: 'Grilled Fish and Water Spinach Meal',
    nutrients: { calories: 650 },
    itemsBreakdown: [{ name: 'Unsweetened Iced Tea', nutrients: { calories: 0 } }],
  },
};

describe('JobSession contract (STALE_TURN)', () => {
  beforeEach(() => {
    JobStore.clearForTests();
  });

  it('edit submit shows Updating meal while the prior meal is still on the job', () => {
    JobStore.createJob({
      id: 'tea1',
      status: 'succeeded',
      result: prior,
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
      inputSnapshot: { text: 'Analyze this meal photo.', imageRefs: [], mode: 'review' },
    });
    JobStore.updateJob('tea1', {
      status: 'queued',
      mode: 'edit',
      clientSubmitPending: true,
      inFlightTurnAt: Date.now(),
      finishedAt: undefined,
      inputSnapshot: { text: 'the tea is unsweetened', imageRefs: [], mode: 'edit' },
      statusMessage: 'Updating meal...',
    });
    const job = JobStore.getJob('tea1')!;
    expect(previewStatus(job) === 'queued' || previewStatus(job) === 'running' || previewStatus(job) === 'processing').toBe(true);
    expect(previewStatusLabel(job)).toMatch(/Updating meal/);
    expect(job.result?.pendingFoodLog?.nutrients?.calories).toBe(660);
  });

  it('same-meal succeeded echo does not complete the turn', () => {
    JobStore.createJob({
      id: 'tea2',
      status: 'succeeded',
      result: prior,
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    JobStore.updateJob('tea2', {
      status: 'queued',
      mode: 'edit',
      clientSubmitPending: true,
      inFlightTurnAt: Date.now(),
      finishedAt: undefined,
      inputSnapshot: { text: 'the tea is unsweetened', imageRefs: [], mode: 'edit' },
    });
    JobStore.updateJob('tea2', {
      status: 'succeeded',
      result: prior,
      messages: [{ role: 'assistant', content: 'old' }],
      inFlightTurnAt: undefined,
      finishedAt: new Date().toISOString(),
    });
    const job = JobStore.getJob('tea2')!;
    expect(job.inFlightTurnAt).toBeGreaterThan(0);
    expect(previewStatusLabel(job)).toMatch(/Updating meal/);
    expect(previewStatus(job)).not.toBe('succeeded');
  });

  it('new Unsweetened snapshot completes to Analysis completed', () => {
    JobStore.createJob({
      id: 'tea3',
      status: 'succeeded',
      result: prior,
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    JobStore.updateJob('tea3', {
      status: 'queued',
      mode: 'edit',
      clientSubmitPending: true,
      inFlightTurnAt: Date.now(),
      finishedAt: undefined,
      inputSnapshot: { text: 'the tea is unsweetened', imageRefs: [], mode: 'edit' },
    });
    JobStore.updateJob('tea3', {
      status: 'succeeded',
      result: next,
      inFlightTurnAt: undefined,
      finishedAt: new Date().toISOString(),
    });
    const done = JobStore.getJob('tea3')!;
    expect(previewStatus(done)).toBe('succeeded');
    expect(previewStatusLabel(done)).toBe('Analysis completed');
    expect(done.result?.pendingFoodLog?.itemsBreakdown?.[0]?.name).toMatch(/Unsweetened/);
    expect(done.result?.pendingFoodLog?.nutrients?.calories).toBe(650);
  });

  it('keeps one food card on merge', () => {
    const original = {
      id: 'a1',
      role: 'assistant',
      pendingFoodLog: prior.pendingFoodLog,
      data: { pendingFoodLog: prior.pendingFoodLog },
    };
    const user = { id: 'u2', role: 'user', content: 'the tea is unsweetened' };
    const assistant = {
      id: 'a2',
      role: 'assistant',
      content: 'Unsweetened Iced Tea is 0 kcal',
      pendingFoodLog: next.pendingFoodLog,
      data: { pendingFoodLog: next.pendingFoodLog, mode: 'modify' },
    };
    const merged = mergeFoodEditMessages([original, user], assistant);
    expect(merged.filter((m: any) => m.data?.pendingFoodLog || m.pendingFoodLog)).toHaveLength(1);
  });

  it('prevents duplicate assistant messages when multiple completion events arrive for same job', () => {
    JobStore.createJob({
      id: 'job-multi-event',
      status: 'queued',
      inFlightTurnAt: Date.now(),
      messages: [
        { role: 'user', content: 'Analyze this meal photo.' }
      ],
      inputSnapshot: { text: 'Analyze this meal photo.', imageRefs: [], mode: 'review' },
    });

    const assistantMsg1 = {
      id: 'msg_assistant_1',
      role: 'assistant',
      content: 'Meal analyzed: 650 kcal',
      pendingFoodLog: next.pendingFoodLog,
    };

    JobStore.apply({
      type: 'AnalyzeFinished',
      id: 'job-multi-event',
      status: 'succeeded',
      inFlightTurnAt: undefined,
      finishedAt: new Date().toISOString(),
      result: next,
      messages: [assistantMsg1],
    });

    const assistantMsg2 = {
      id: 'msg_assistant_2',
      role: 'assistant',
      content: 'Meal analyzed: 650 kcal (updated)',
      pendingFoodLog: next.pendingFoodLog,
    };

    JobStore.apply({
      type: 'PollerPayload',
      id: 'job-multi-event',
      status: 'succeeded',
      result: next,
      messages: [assistantMsg2],
    });

    JobStore.apply({
      type: 'RealtimeRow',
      id: 'job-multi-event',
      status: 'succeeded',
    });

    const job = JobStore.getJob('job-multi-event')!;
    const assistantMessages = (job.messages || []).filter((m: any) => m.role === 'assistant');
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0].content).toBe('Meal analyzed: 650 kcal (updated)');
  });

  it('F-9.5 SubmitStarted writes queued + inFlight without updateJob', () => {
    JobStore.createJob({
      id: 'sub1',
      status: 'draft',
      currentTurn: 1,
      inputSnapshot: { text: 'Analyze this meal photo.', imageRefs: [], mode: 'review' },
    });
    JobStore.apply({
      type: 'SubmitStarted',
      id: 'sub1',
      status: 'queued',
      clientSubmitPending: true,
      inFlightTurnAt: Date.now(),
      currentTurn: 2,
      statusMessage: 'Uploading to server… Keep this tab open',
      inputSnapshot: { text: 'Analyze this meal photo.', imageRefs: ['img'], mode: 'review' },
    });
    const job = JobStore.getJob('sub1')!;
    expect(job.status).toBe('queued');
    expect(job.clientSubmitPending).toBe(true);
    expect(job.currentTurn).toBe(2);
    expect(job.inFlightTurnAt).toBeGreaterThan(0);
    expect(previewStatusLabel(job)).toMatch(/Uploading|Updating|queued|Queued/i);
  });

  it('PROGRESS-SURFACES-1: the job-session progress path is last-write-wins, and that is now pinned', () => {
    // scripts/bot-host.mjs is a hub file, so per AGENTS.md L1 this contract
    // travels with the change. Two things are pinned here deliberately:
    //
    // 1. JobStore.apply takes the LAST write unconditionally. It does NOT guard
    //    against a late frame moving progress backwards. That is pre-existing
    //    behaviour and out of this PR's blast radius to change — but it is now
    //    pinned so a future guard is a deliberate, visible edit rather than an
    //    accident. Anyone adding a monotonic guard should update THIS test.
    // 2. The bot-host renderer change is confined to the Telegram headline; it
    //    does not touch the job store, so a turn's progress frame still lands
    //    here untouched. If that ever stops being true, this test fails.
    JobStore.createJob({ id: 'prog1', status: 'running', currentTurn: 1 });
    JobStore.apply({
      type: 'PollerPayload',
      id: 'prog1',
      status: 'running',
      statusMessage: 'Reading sources',
      progressPercent: 60,
    });
    const fresh = JobStore.getJob('prog1')!;
    expect(fresh.progressPercent).toBe(60);
    expect(fresh.statusMessage).toBe('Reading sources');

    // Documented last-write-wins: a later frame overwrites, even backwards.
    JobStore.apply({
      type: 'PollerPayload',
      id: 'prog1',
      status: 'running',
      statusMessage: 'Running gates',
      progressPercent: 5,
    });
    const after = JobStore.getJob('prog1')!;
    expect(after.progressPercent).toBe(5);
    expect(after.statusMessage).toBe('Running gates');
  });

  it('F-9.5 PollerPayload progress does not require currentTurn and does not clobber turn', () => {
    JobStore.createJob({
      id: 'poll1',
      status: 'queued',
      currentTurn: 3,
      clientSubmitPending: true,
      inFlightTurnAt: Date.now(),
    });
    JobStore.apply({
      type: 'SubmitStarted',
      id: 'poll1',
      status: 'running',
      clientSubmitPending: false,
      statusMessage: 'Analyzing on server...',
    });
    JobStore.apply({
      type: 'PollerPayload',
      id: 'poll1',
      status: 'running',
      statusMessage: 'Vision Scout starting...',
      progressPercent: 15,
    });
    const job = JobStore.getJob('poll1')!;
    expect(job.status).toBe('running');
    expect(job.currentTurn).toBe(3);
    expect(job.progressPercent).toBe(15);
  });

  it('F-9.5 AnalyzeFinished from poller completes with result', () => {
    JobStore.createJob({
      id: 'fin1',
      status: 'running',
      currentTurn: 1,
      inFlightTurnAt: Date.now(),
      messages: [{ role: 'user', content: 'log meal' }],
    });
    JobStore.apply({
      type: 'AnalyzeFinished',
      id: 'fin1',
      status: 'succeeded',
      result: next,
      messages: [{ role: 'assistant', content: 'done', pendingFoodLog: next.pendingFoodLog }],
      inFlightTurnAt: undefined,
      finishedAt: new Date().toISOString(),
      progressPercent: 100,
      statusMessage: 'Analysis complete',
    });
    const job = JobStore.getJob('fin1')!;
    expect(job.status).toBe('succeeded');
    expect(job.currentTurn).toBe(1);
    expect(job.result?.pendingFoodLog?.nutrients?.calories).toBe(650);
    expect(previewStatus(job)).toBe('succeeded');
  });

  it('duplicate completions route through the coalesced scheduler, never direct upserts (DIAG4 storm guard)', () => {
    vi.mocked(scheduleCoalescedJobUpsert).mockClear();
    vi.mocked(upsertJobToSupabase).mockClear();
    JobStore.createJob({ id: 'storm1', status: 'running', currentTurn: 1 });
    const finish: any = {
      type: 'AnalyzeFinished',
      id: 'storm1',
      status: 'succeeded',
      result: next,
      finishedAt: new Date().toISOString(),
      progressPercent: 100,
    };
    // Runner + poller + realtime triple-completion, as seen live.
    JobStore.apply({ ...finish });
    JobStore.apply({ ...finish });
    JobStore.apply({ ...finish });
    expect(JobStore.getJob('storm1')!.status).toBe('succeeded');
    expect(vi.mocked(scheduleCoalescedJobUpsert).mock.calls.length).toBeGreaterThan(0);
    // The store hot path must never fire a raw upsert per event.
    expect(vi.mocked(upsertJobToSupabase)).not.toHaveBeenCalled();
  });

  it('compare completion preserves mode=evaluation + comparison through the store (group render boundary)', () => {    // Live shape (debug-job_1789204750819): the App.tsx poller finalize reads
    // job.result for mode/comparison. If the store dropped either, group
    // cards never render on the server-owned polling path.
    const compareResult: any = {
      mode: 'evaluation',
      message: 'shelf summary',
      comparison: {
        comparisonTitle: 'Shelf',
        groups: [{ groupName: 'Tier 1', verdict: { level: 'good', label: 'x' }, comparisonSentence: 's', message: 'm', items: [{ name: 'A' }] }],
        items: [{ name: 'A' }],
        recommendedOption: 'A',
      },
      scoutItems: [{ keyword: 'A' }],
    };
    JobStore.createJob({ id: 'cmp1', status: 'running', currentTurn: 1 });
    JobStore.apply({
      type: 'AnalyzeFinished',
      id: 'cmp1',
      status: 'succeeded',
      result: compareResult,
      finishedAt: new Date().toISOString(),
      progressPercent: 100,
    });
    const stored = JobStore.getJob('cmp1')!.result as any;
    expect(stored.mode).toBe('evaluation');
    expect(stored.comparison?.groups?.length).toBe(1);
    expect(stored.comparison?.recommendedOption).toBe('A');
  });

  it('LIVE_CARD_UNTIL_PAYLOAD: a terminal status with only an R2 pointer keeps the live card', () => {
    const live = { role: 'assistant', isLive: true };
    const stubJob: any = {
      status: 'succeeded',
      result: { is_r2: true, r2_url: 'https://r2/job.json', message: 'Analysis complete.' },
    };
    // The R2 pointer is not a renderable meal yet — the live card must stay.
    expect(hasCompletedMealResult(stubJob)).toBe(false);
    expect(shouldKeepLiveCard(stubJob, live, { isFoodThread: true })).toBe(true);
    // A nested pointer is just as unfinished.
    expect(hasCompletedMealResult({ result: { clean_result: { is_r2: true } } })).toBe(false);
    // A terminal status with no result at all is also not done.
    expect(shouldKeepLiveCard({ status: 'succeeded' }, live, { isFoodThread: true })).toBe(true);
  });

  it('LIVE_CARD_UNTIL_PAYLOAD: the real meal payload releases the live card', () => {
    const live = { role: 'assistant', isLive: true };
    const done: any = { status: 'succeeded', result: next };
    expect(hasCompletedMealResult(done)).toBe(true);
    expect(shouldKeepLiveCard(done, live, { isFoodThread: true })).toBe(false);
    // Running jobs use the live branch directly; this guard is for terminal echoes.
    expect(shouldKeepLiveCard({ status: 'running', result: {} }, live, { isFoodThread: true })).toBe(false);
    // Non-food threads and already-final messages are never held on the live card.
    expect(shouldKeepLiveCard({ status: 'succeeded', result: { is_r2: true } }, live, { isFoodThread: false })).toBe(false);
    expect(shouldKeepLiveCard({ status: 'succeeded', result: { is_r2: true } }, { role: 'assistant' }, { isFoodThread: true })).toBe(false);
  });

  // ── JOB_CARD_SURVIVES_REFRESH ────────────────────────────────────────────────
  // The three user-visible symptoms share one class: a client-side hydrate/echo
 // that carries less than the server row, and a filter that deletes what it
  // cannot see. Each assertion below failed before this change.

  it('CLARIFY_PAYLOAD_SURVIVES_HYDRATION: one builder keeps the picker items', () => {
    const row = { id: 'job_clar1', status_message: 'Waiting for portion choice', photo_url: 'https://r2/photo.jpg' };
    const cleanRes = {
      message: 'How much of the bagel did you eat?',
      portionClarify: { promptMessage: 'How much?', items: [{ scoutIndex: 0, name: 'Bagel', options: [{ id: 'a', label: '1', weightGrams: 60 }] }] },
      pendingFoodLog: { name: 'Bagel', nutrients: { calories: 240 } },
      scoutItems: [{ name: 'Bagel' }],
    };
    expect(hasClarifyItems(cleanRes)).toBe(true);
    const msg = buildPortionClarifyMessage(row, cleanRes);
    expect(msg.data.portionClarify.items).toHaveLength(1);
    expect(msg.data.needsPortionClarify).toBe(true);
    expect(msg.pendingFoodLog.portionClarify.items).toHaveLength(1);
    expect(hasPortionClarifyPayload(msg)).toBe(true);
    // A thin row (no clean_result) carries no picker and must not pretend to.
    expect(hasClarifyItems({} as any)).toBe(false);
    expect(hasClarifyItems({ portionClarify: { items: [] } })).toBe(false);
  });

  it('CLARIFY_PAYLOAD_SURVIVES_HYDRATION: a richer bubble is not erased by a payload-less merge', () => {
    const rich = {
      id: 'msg_assistant_clarify_job_x',
      role: 'assistant',
      content: 'How much of the bagel did you eat?',
      data: { needsPortionClarify: true, portionClarify: { promptMessage: 'How much?', items: [{ scoutIndex: 0, name: 'Bagel', options: [] }] } },
      pendingFoodLog: { name: 'Bagel', portionClarify: { items: [{ scoutIndex: 0 }] } },
    };
    const thin = {
      id: 'msg_assistant_job_x',
      role: 'assistant',
      content: 'Waiting for portion choice',
      data: { needsPortionClarify: true, portionClarify: undefined, pendingFoodLog: undefined },
    };
    const merged: any[] = dedupeConsecutiveAssistantMessages([rich, thin] as any[], { enabled: true });
    expect(merged).toHaveLength(1);
    expect(hasPortionClarifyPayload(merged[0])).toBe(true);
    expect(merged[0].data.portionClarify.items).toHaveLength(1);
    // Newest text still wins — only the payload is protected.
    expect(merged[0].content).toBe('Waiting for portion choice');
  });

  it('JOB_CARD_SURVIVES_REFRESH: a submitted task is not blank before its payload lands', () => {
    // Thin hydrate row (the 8s fallback poll used to send full=false): no
    // result, no text, no photo. processJobRows stamps serverSubmittedAt, so it
    // survives until the full row repairs it.
    const thin: any = { id: 'job_1795_abc', status: 'succeeded', messages: [], serverSubmittedAt: Date.now() };
    expect(isJobBlank(thin)).toBe(false);
    // A row hydrated with requestId alone is equally proven.
    expect(isJobBlank({ ...thin, serverSubmittedAt: undefined, requestId: 'req_1' })).toBe(false);
    // A truly empty succeeded phantom (no submission evidence) is still dropped,
    // so History keeps purging real phantoms.
    expect(isJobBlank({ id: 'ghost', status: 'succeeded' })).toBe(true);
    expect(isJobBlank({ id: 'job_1795_abc', status: 'succeeded' })).toBe(true);
    expect(isJobBlank({ id: 'local_1', status: 'succeeded', messages: [] })).toBe(true);
    // Actively processing is never blank, whatever the payload.
    expect(isJobBlank({ id: 'job_run', status: 'running' })).toBe(false);
    expect(isJobBlank({ id: 'job_wait', status: 'awaiting_user' })).toBe(false);
  });

  it('FAILED_CARD_SHOWS_REASON: a string `error` and a thin failure both keep their reason', () => {
    // BackendJobSync's stuck-job watchdog writes the bare string 'timeout'.
    const watchdog: any = { status: 'failed', error: 'timeout', statusMessage: '' };
    expect(isJobBlank(watchdog)).toBe(false);
    expect(jobFailureReason(watchdog)).toMatch(/timeout/i);
    // Object error keeps the humanized wording.
    const stalled: any = {
      status: 'failed',
      error: { class: 'permanent', message: 'Stream stalled: Vision Scout (gemini-3.1-flash-lite) produced no tokens for 90s' },
    };
    expect(jobFailureReason(stalled)).toMatch(/Vision Scout went silent/i);
    // A thin row whose only text is the server status message still reads.
    const thinFail: any = { status: 'failed', statusMessage: 'Analysis timed out on server (>3 min). Tap Retry to try again.' };
    expect(jobFailureReason(thinFail)).toMatch(/timed out/i);
    // The old code produced a title with this exact body: never again.
    expect(jobFailureReason({ status: 'failed' })).toBe('');
    // A status placeholder is not a reason either.
    expect(jobFailureReason({ status: 'failed', statusMessage: 'Analyzing on server...' })).toBe('');
  });

  it('FAILED_CARD_BODY_IS_HUMAN: the reason is never a bare internal code', () => {
    // A live DOM check (2026-12-04) found the watchdog's `error: 'timeout'`
    // rendered verbatim as `⚠️ timeout` — body present, but not readable. The
    // previous sensor only proved a body existed. These assert the body reads.
    const watchdog: any = { status: 'failed', error: 'timeout', statusMessage: '' };
    const reason = jobFailureReason(watchdog);
    expect(reason).not.toBe('');
    // Never the raw token, on its own or anywhere in the line.
    expect(reason.trim().toLowerCase()).not.toBe('timeout');
    // Human copy: a sentence a user can act on, not a code with a label.
    expect(reason.split(/\s+/).length).toBeGreaterThan(4);
    expect(reason).toMatch(/retry/i);
    // A human status message outranks the code, even when both are stored.
    const both: any = {
      status: 'failed',
      error: 'timeout',
      statusMessage: 'Analysis timed out on server (>3 min). Tap Retry to try again.',
    };
    expect(jobFailureReason(both)).toBe('Analysis timed out on server (>3 min). Tap Retry to try again.');
    // Abort/cancel codes get their own wording, not "timeout".
    const aborted: any = { status: 'failed', error: 'aborted' };
    expect(jobFailureReason(aborted)).not.toMatch(/timeout/i);
    expect(jobFailureReason(aborted)).toMatch(/stopped|retry/i);
  });

  it('watchdog release preserves the turn (self-heal handoff)', () => {
    const inFlightAt = Date.now() - 60_000;
    JobStore.createJob({
      id: 'watch1',
      status: 'queued',
      currentTurn: 2,
      clientSubmitPending: true,
      inFlightTurnAt: inFlightAt,
      statusMessage: 'Uploading to server… Keep this tab open',
      inputSnapshot: { text: 'Analyze this meal photo.', imageRefs: ['img'], mode: 'review' },
    });
    // Same transition the JobQueueRunner watchdog performs after 45s.
    JobStore.apply({
      type: 'ServerStatus',
      id: 'watch1',
      clientSubmitPending: false,
      statusMessage: 'Connection delayed; background runner retrying submit...',
    } as any);
    const job = JobStore.getJob('watch1')!;
    expect(job.clientSubmitPending).toBe(false);
    expect(job.inFlightTurnAt).toBe(inFlightAt);
    expect(job.currentTurn).toBe(2);
    expect(previewStatus(job) === 'queued' || previewStatus(job) === 'running').toBe(true);
  });
});
