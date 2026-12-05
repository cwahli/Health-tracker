/**
 * Guards the exact expression LogChat used, so the failure is behavioural
 * (a string clean_result yields no items) rather than "helper not exported".
 * Demonstrates the bug the old code had, then proves the new reader fixes it.
 */
import { describe, it, expect } from 'vitest';
import { readPortionClarify } from '../../utils/chatMessageDedupe';

const PICKER = {
  promptMessage: 'How much?',
  items: [
    { scoutIndex: 1, name: 'Bagel Thins', estimatedWeightGrams: 45, options: [
      { id: 'u', label: '1 unit (45g)', weightGrams: 45 },
      { id: 'p', label: 'Whole pack', weightGrams: 180 },
    ] },
  ],
};
const INNER = { needsPortionClarify: true, portionClarify: PICKER };

/** The OLD LogChat expression, verbatim. */
function oldRead(job: any) {
  const rawResult = job.result?.clean_result || job.result || job.clean_result || {};
  return rawResult.portionClarify || (job.result as any)?.data?.portionClarify;
}

describe('LogChat picker read: old vs new on the held shapes', () => {
  it('OLD expression loses the picker when clean_result is a JSON string', () => {
    const job = { result: { clean_result: JSON.stringify(INNER) } };
    const old = oldRead(job);
    // The bug, pinned: a string has no `.portionClarify`.
    expect(old, 'old expression must NOT resolve a string payload').toBeUndefined();
  });

  it('NEW reader resolves the same string payload', () => {
    const job = { result: { clean_result: JSON.stringify(INNER) } };
    const now = readPortionClarify(job.result);
    expect(now?.items?.length, 'new reader must resolve items').toBe(1);
    expect(now.items[0].options.length).toBe(2);
  });

  it('both resolve the object shape (control)', () => {
    const job = { result: { clean_result: INNER } };
    expect(oldRead(job)?.items?.length).toBe(1);
    expect(readPortionClarify(job.result)?.items?.length).toBe(1);
  });
});
