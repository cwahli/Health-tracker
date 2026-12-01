import { describe, it, expect } from 'vitest';
import { compareUploadRecency, getUploadedAtMs } from '../foodHistoryOrder';

/**
 * Sensor for UPLOAD_ORDER: Food History mixed saved logs with pending and
 * succeeded-but-unsaved job cards, but ranked them by meal `date` first.
 * A meal uploaded later with an older consumption date stayed below an older
 * upload. The primary key must be the upload/creation time for both item types.
 */
describe('Food History upload-recency ordering (UPLOAD_ORDER sensor)', () => {
  it('puts a newer pending job above a saved log with a later meal date', () => {
    const saved = {
      type: 'log' as const,
      data: { id: 'meal_1795818096730', date: '2026-11-28' },
      createdAt: '2026-11-28',
    };
    const pending = {
      type: 'job' as const,
      data: {
        id: 'job_1795818064828_u3vy6yf5x',
        createdAt: '2026-12-01T10:45:00.000Z',
        result: { pendingFoodLog: { id: 'meal_new', date: '2026-11-20' } },
      },
      createdAt: '2026-12-01T10:45:00.000Z',
    };

    expect(getUploadedAtMs(pending)!).toBeGreaterThan(getUploadedAtMs(saved)!);
    const sorted = [saved, pending].sort(compareUploadRecency);
    expect(sorted[0]).toBe(pending);
  });

  it('uses the id timestamp of a saved log rather than its meal date', () => {
    const olderDateNewerUpload = {
      type: 'log' as const,
      data: { id: 'meal_1795818096730', date: '2026-11-01' },
    };
    const newerDateOlderUpload = {
      type: 'log' as const,
      data: { id: 'meal_1795723779584', date: '2026-11-28' },
    };
    expect([olderDateNewerUpload, newerDateOlderUpload].sort(compareUploadRecency)[0]).toBe(
      olderDateNewerUpload,
    );
  });

  it('normalizes 10-digit epoch-second ids to milliseconds', () => {
    const item = {
      type: 'log' as const,
      data: { id: 'proof_heal_075_1796126400_75', date: '2027-01-15' },
    };
    expect(getUploadedAtMs(item)).toBe(1796126400000);
  });

  it('falls back to job updatedAt when createdAt is absent', () => {
    const item = {
      type: 'job' as const,
      data: { id: 'job_x', updatedAt: '2026-12-01T11:00:00.000Z' },
    };
    expect(getUploadedAtMs(item)).toBe(Date.parse('2026-12-01T11:00:00.000Z'));
  });

  it('defers to the meal-date tie-breaker when neither side has a timestamp', () => {
    const a = { type: 'log' as const, data: { id: 'injected_a', date: '2026-11-28' } };
    const b = { type: 'job' as const, data: { id: 'job_b', result: {} } };
    expect(compareUploadRecency(a, b)).toBe(0);
    expect(getUploadedAtMs(a)).toBeNull();
    expect(getUploadedAtMs(b)).toBeNull();
  });
});
