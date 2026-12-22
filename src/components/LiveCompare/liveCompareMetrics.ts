/**
 * Contract #934 / polish pass — pure highlight render latency summaries.
 */

export interface HighlightLatencySummary {
  last: number | null;
  p95: number | null;
  count: number;
}

/** Nearest-rank percentile over an unsorted sample array (null when empty). */
export function computePercentile(samples: number[], percentile: number): number | null {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const p = Math.min(1, Math.max(0, percentile));
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

export function summarizeHighlightLatency(samples: number[]): HighlightLatencySummary {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { last: null, p95: null, count: 0 };
  }
  return {
    last: samples[samples.length - 1],
    p95: computePercentile(samples, 0.95),
    count: samples.length,
  };
}

export function latencyAttr(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}
