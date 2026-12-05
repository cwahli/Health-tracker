/**
 * QUOTA_KEEPS_PICKER: `saveJobs()` used to drop `awaiting_user` jobs entirely
 * on a storage-quota hit (it was in neither the active nor the finished list),
 * and its last-resort fallback wrote records with NO `result` and NO messages.
 * Restored, those render the "Portion Choice Needed" title with zero options —
 * the exact "card has no portions" symptom — on a device that has accumulated
 * payloads (the reporting user carries 2.27MB of job payloads).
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

const MEM = new Map<string, string>();

beforeEach(() => {
  MEM.clear();
  (globalThis as any).localStorage = {
    getItem: (k: string) => MEM.get(k) ?? null,
    setItem: (k: string, v: string) => { MEM.set(k, v); },
    removeItem: (k: string) => { MEM.delete(k); },
    clear: () => MEM.clear(),
  };
});

const PICKER = {
  promptMessage: 'Confirm portions for: Bagel Thins',
  items: [
    { scoutIndex: 1, name: 'Bagel Thins', estimatedWeightGrams: 45, options: [{ id: 'a', label: '1 unit (45g)', weightGrams: 45 }, { id: 'b', label: 'Whole pack', weightGrams: 180 }] },
  ],
};

function awaitingUserJob(id: string) {
  return {
    id, kind: 'food_log', mode: 'review', status: 'awaiting_user',
    progressPercent: 100, statusMessage: 'Waiting for portion choice',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    serverSubmittedAt: Date.now(),
    messages: [{ id: `msg_assistant_clarify_${id}`, role: 'assistant', content: 'Confirm portions', timestamp: new Date().toISOString(), isLive: false, data: { needsPortionClarify: true, portionClarify: PICKER } }],
    result: { needsPortionClarify: true, portionClarify: PICKER },
  } as any;
}

async function loadStore() {
  const { JobStore } = await import('../JobStore');
  return JobStore;
}

describe('saveJobs on storage quota pressure', () => {
  it('never purges an awaiting_user job, and keeps its picker', async () => {
    const JobStore = await loadStore();
    const id = 'job_quota_picker';
    JobStore.createJob(awaitingUserJob(id) as any);
    expect(JobStore.getJob(id)).toBeTruthy();

    // First write throws, as a full localStorage does; the compact write
    // succeeds, so the job must be retained in BOTH places.
    const realSet = (globalThis as any).localStorage.setItem;
    let firstWrite = true;
    (globalThis as any).localStorage.setItem = (k: string, v: string) => {
      if (firstWrite) { firstWrite = false; throw new DOMException('QuotaExceededError', 'QuotaExceededError'); }
      return realSet(k, v);
    };

    JobStore.updateJob(id, { statusMessage: 'Waiting for portion choice' });

    const job: any = JobStore.getJob(id);
    expect(job, 'awaiting_user job must not be purged on quota').toBeTruthy();
    expect(job.status).toBe('awaiting_user');
    const picker = job.messages?.find?.((m: any) => m.data?.portionClarify)?.data?.portionClarify;
    expect(picker?.items?.length, 'picker payload must survive the quota path').toBe(1);

    // And the compact record actually persisted is still renderable.
    const persisted = JSON.parse(MEM.get('jobstore_jobs') || '[]');
    const saved = persisted.find((j: any) => j.id === id);
    expect(saved, 'the compact fallback must persist the job').toBeTruthy();
    const savedPicker = saved.result?.portionClarify || saved.messages?.find?.((m: any) => m.data?.portionClarify)?.data?.portionClarify;
    expect(savedPicker?.items?.length, 'the persisted picker must keep its items').toBe(1);
    expect(savedPicker.items[0].options.length, 'and its options').toBe(2);
  });

  it('when every write fails, the picker still survives in memory', async () => {
    const JobStore = await loadStore();
    const id = 'job_quota_lastresort';
    JobStore.createJob(awaitingUserJob(id) as any);

    let writes = 0;
    (globalThis as any).localStorage.setItem = () => { writes += 1; throw new DOMException('QuotaExceededError', 'QuotaExceededError'); };
    JobStore.updateJob(id, { statusMessage: 'Waiting for portion choice' });

    // full write, kept-jobs write, compact write: all attempted.
    expect(writes, 'the full, kept and compact writes were each attempted').toBeGreaterThan(2);

    const job: any = JobStore.getJob(id);
    expect(job, 'in-memory job must not be dropped').toBeTruthy();
    const picker = job.result?.portionClarify || job.messages?.find?.((m: any) => m.data?.portionClarify)?.data?.portionClarify;
    expect(picker?.items?.length, 'picker must remain renderable in memory').toBe(1);
    expect(picker.items[0].options.length).toBe(2);
  });
});
