import { describe, it, expect } from 'vitest';
import {
  OpenKodoSingleFlight,
  isOpenKodoConcurrencyError,
} from './openKodoQueue.js';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

describe('OpenKodoSingleFlight (#934 follow-up)', () => {
  it('never runs more than one OpenKodo call at a time', async () => {
    const queue = new OpenKodoSingleFlight();
    let inFlight = 0;
    let peak = 0;
    const gates = [deferred(), deferred(), deferred()];
    const task = (i: number) => async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await gates[i].promise;
      inFlight -= 1;
      return i;
    };
    const all = Promise.all([
      queue.run('foreground', task(0)),
      queue.run('background', task(1)),
      queue.run('foreground', task(2)),
    ]);
    gates[0].resolve();
    await Promise.resolve();
    gates[1].resolve();
    await Promise.resolve();
    gates[2].resolve();
    expect(await all).toEqual([0, 1, 2]);
    expect(peak).toBe(1);
    expect(queue.stats.peakInFlight).toBe(1);
  });

  it('lets a waiting foreground scan preempt queued background refine', async () => {
    const queue = new OpenKodoSingleFlight();
    const order: string[] = [];
    const first = deferred();
    const running = queue.run('foreground', async () => {
      order.push('scan-1');
      await first.promise;
    });
    const bg = queue.run('background', async () => { order.push('refine'); });
    const fg = queue.run('foreground', async () => { order.push('scan-2'); });
    first.resolve();
    await Promise.all([running, bg, fg]);
    expect(order).toEqual(['scan-1', 'scan-2', 'refine']);
  });

  it('retries a provider concurrency-limit error briefly, then succeeds', async () => {
    const queue = new OpenKodoSingleFlight({ concurrencyRetries: 2, retryBaseMs: 0 });
    let attempts = 0;
    const result = await queue.run('foreground', async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('429 concurrency limit exceeded: one request at a time');
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(queue.stats.retried).toBe(2);
  });

  it('does not retry quota/credit or unrelated errors', async () => {
    const queue = new OpenKodoSingleFlight({ concurrencyRetries: 2, retryBaseMs: 0 });
    let attempts = 0;
    await expect(queue.run('foreground', async () => {
      attempts += 1;
      throw new Error('five_hour_credit_limit exceeded');
    })).rejects.toThrow('five_hour_credit_limit');
    expect(attempts).toBe(1);
    expect(isOpenKodoConcurrencyError(new Error('parallel request limit'))).toBe(true);
    expect(isOpenKodoConcurrencyError(new Error('quota exceeded'))).toBe(false);
  });
});
