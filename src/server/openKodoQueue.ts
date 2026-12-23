/**
 * Contract #934 follow-up — OpenKodo single-flight queue.
 *
 * OpenKodo enforces a per-account concurrency limit. Live Compare can have a
 * foreground scan and a background 1280px refine in flight at the same time,
 * so this queue serialises them to max 1 in-flight call, lets a foreground
 * scan jump ahead of a waiting background refine, and retries briefly when the
 * provider answers with a concurrency-limit error (as opposed to a quota or
 * credit error, which must still fail over to Gemini).
 */

export type OpenKodoPriority = 'foreground' | 'background';

export interface OpenKodoSingleFlightOptions {
  /** Extra attempts after a provider concurrency-limit error (default 2). */
  concurrencyRetries?: number;
  /** Base backoff between concurrency retries (default 350 ms). */
  retryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface OpenKodoSingleFlightStats {
  served: number;
  retried: number;
  peakInFlight: number;
}

/** True only for "you already have a call running" style provider errors. */
export function isOpenKodoConcurrencyError(err: unknown): boolean {
  const message = String((err as any)?.message || err || '');
  return /concurren|parallel|simultane|in[-_ ]?flight|too many requests at the same time/i.test(message);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class OpenKodoSingleFlight {
  private readonly options: Required<Omit<OpenKodoSingleFlightOptions, 'sleep'>> & Pick<OpenKodoSingleFlightOptions, 'sleep'>;
  private foreground: Array<() => void> = [];
  private background: Array<() => void> = [];
  private running = false;
  private inFlightCount = 0;
  private readonly statsState: OpenKodoSingleFlightStats = { served: 0, retried: 0, peakInFlight: 0 };

  constructor(options: OpenKodoSingleFlightOptions = {}) {
    this.options = {
      concurrencyRetries: Math.max(0, Number(options.concurrencyRetries ?? 2)),
      retryBaseMs: Math.max(0, Number(options.retryBaseMs ?? 350)),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    };
  }

  get busy(): boolean {
    return this.running;
  }

  get pending(): number {
    return this.foreground.length + this.background.length;
  }

  get stats(): OpenKodoSingleFlightStats {
    return { ...this.statsState };
  }

  /** Run `task` with max 1 in-flight; foreground work preempts queued background work. */
  run<T>(priority: OpenKodoPriority, task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.running = true;
        this.inFlightCount += 1;
        this.statsState.peakInFlight = Math.max(this.statsState.peakInFlight, this.inFlightCount);
        void this.execute(task, resolve, reject).finally(() => {
          this.inFlightCount -= 1;
          this.running = false;
          this.statsState.served += 1;
          this.next();
        });
      };
      if (priority === 'background') this.background.push(start);
      else this.foreground.push(start);
      this.next();
    });
  }

  private next(): void {
    if (this.running) return;
    const start = this.foreground.shift() || this.background.shift();
    if (start) start();
  }

  private async execute<T>(task: () => Promise<T>, resolve: (v: T) => void, reject: (e: unknown) => void): Promise<void> {
    const sleep = this.options.sleep || defaultSleep;
    let attempt = 0;
    for (;;) {
      try {
        resolve(await task());
        return;
      } catch (err) {
        if (attempt >= this.options.concurrencyRetries || !isOpenKodoConcurrencyError(err)) {
          reject(err);
          return;
        }
        attempt += 1;
        this.statsState.retried += 1;
        await sleep(this.options.retryBaseMs * attempt);
      }
    }
  }
}
