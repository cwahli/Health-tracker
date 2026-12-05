/**
 * PICKER_REPAIR_EVERY_PATH / CLEAN_RESULT_STRING_SAFE
 *
 * #909 exported ONE builder and claimed "one owner, every path", but the
 * sensors that "proved" it mocked BackendJobSync — so the real repair was
 * never executed. Three real paths existed and two were still broken:
 *   1. processJobRows, existing row      → repaired (#909)
 *   2. processJobRows, brand-new row     → built only when items present (#909)
 *   3. the realtime echo                 → only added a bubble if NONE existed,
 *      so a payload-less bubble was never replaced.
 * Plus `clean_result` may arrive as a JSON string; `hasClarifyItems` then saw
 * a string and built nothing.
 *
 * These tests call the REAL module with no mock.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('idb-keyval', () => {
  const store = new Map();
  return {
    set: async (k: string, v: any) => store.set(k, v),
    get: async (k: string) => store.get(k),
    del: async (k: string) => store.delete(k),
    clear: async () => store.clear(),
  };
});

const PICKER = {
  promptMessage: 'How much of “Bagel Thins” did you eat?',
  items: [
    {
      scoutIndex: 1,
      name: 'High Protein Sliced Bagel Thins',
      estimatedWeightGrams: 45,
      packGrams: 180,
      options: [
        { id: 'unit_1_45', label: '1 bagel thin (45g)', weightGrams: 45 },
        { id: 'pack_180', label: 'Whole pack (180g)', weightGrams: 180 },
      ],
      reason: 'Package weight (180g) differs from estimated portion',
    },
  ],
  scoutItems: [{ name: 'High Protein Sliced Bagel Thins' }],
  resolutions: {},
};

function cleanResult() {
  return {
    mode: 'new_log',
    needsPortionClarify: true,
    portionClarify: PICKER,
    message: 'Carbs look high — confirm portions.',
    pendingFoodLog: { name: 'Bagel Thins', items: [{ name: 'High Protein Sliced Bagel Thins' }] },
    messages: [],
  };
}

function row(id: string, overrides: any = {}) {
  return {
    id,
    user_id: 'probe',
    kind: 'food_log',
    mode: 'new_log',
    status: 'awaiting_user',
    status_message: 'Waiting for portion choice',
    created_at: '2026-12-05T00:08:23',
    updated_at: '2026-12-05T00:08:42',
    clean_result: cleanResult(),
    ...overrides,
  };
}

function pickerOf(job: any) {
  const msg = (job?.messages || []).find((m: any) => m.data?.portionClarify || m.pendingFoodLog?.portionClarify);
  return msg?.data?.portionClarify || msg?.pendingFoodLog?.portionClarify || null;
}

beforeEach(async () => {
  const { JobStore } = await import('../JobStore');
  for (const j of JobStore.getAllJobs()) JobStore.deleteJob?.(j.id);
});

describe('the picker survives every hydrate path (real module, no mock)', () => {
  it('a JSON-string clean_result still builds the picker', async () => {
    const { processJobRows } = await import('../BackendJobSync');
    const { JobStore } = await import('../JobStore');
    const id = 'job_string_row';
    processJobRows([row(id, { clean_result: JSON.stringify(cleanResult()) })], 'probe');
    const job = JobStore.getJob(id)!;
    expect(job, 'job must exist').toBeTruthy();
    const picker = pickerOf(job) || job.result?.portionClarify;
    expect(picker?.items?.length, 'string clean_result must still yield items').toBe(1);
    expect(picker.items[0].options.length).toBe(2);
  });

  it('an existing payload-less bubble is repaired in place', async () => {
    const { processJobRows } = await import('../BackendJobSync');
    const { JobStore } = await import('../JobStore');
    const id = 'job_repair_old_bubble';
    // The exact broken shape pre-fix code persisted: title, no items.
    JobStore.createJob({
      id, kind: 'food_log', mode: 'review', status: 'awaiting_user',
      statusMessage: 'Waiting for portion choice',
      messages: [{
        id: `msg_assistant_clarify_${id}`, role: 'assistant', content: 'Waiting for portion choice',
        timestamp: '2026-12-05T00:08:42', isLive: false,
        data: { needsPortionClarify: true, portionClarify: { needsPortionClarify: true } },
      }],
      result: { needsPortionClarify: true, portionClarify: { needsPortionClarify: true } },
    } as any);

    processJobRows([row(id)], 'probe');
    const job = JobStore.getJob(id)!;
    const picker = pickerOf(job);
    expect(picker?.items?.length, 'items must be repaired into the existing bubble').toBe(1);
    // In place: the bubble id and timestamp are preserved (no thread jump).
    const msg: any = (job.messages || []).find((m: any) => m.data?.portionClarify);
    expect(msg.id).toBe(`msg_assistant_clarify_${id}`);
    expect(msg.timestamp).toBe('2026-12-05T00:08:42');
  });

  it('a brand-new device row renders the picker', async () => {
    const { processJobRows } = await import('../BackendJobSync');
    const { JobStore } = await import('../JobStore');
    const id = 'job_new_device';
    processJobRows([row(id)], 'probe');
    const job = JobStore.getJob(id)!;
    expect(job.result?.portionClarify?.items?.length).toBe(1);
    expect(pickerOf(job)?.items?.length).toBe(1);
  });

  it('a thin row (no clean_result) never mints an empty question', async () => {
    const { processJobRows } = await import('../BackendJobSync');
    const { JobStore } = await import('../JobStore');
    const id = 'job_thin_row';
    processJobRows([{
      id, user_id: 'probe', kind: 'food_log', status: 'awaiting_user',
      status_message: 'Waiting for portion choice', updated_at: '2026-12-05T00:08:42',
    }], 'probe');
    const job = JobStore.getJob(id)!;
    const picker = pickerOf(job);
    expect(picker, 'no payload arrived, so no question card').toBeNull();
  });
});
