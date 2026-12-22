/**
 * Contract #934 follow-up — shared types + incremental parser for the
 * two-pass progressive Live Compare stream.
 *
 * Pure TypeScript (no DOM / no server-only imports) so the server route, the
 * browser overlay and the latency benchmark all speak the same NDJSON protocol.
 */
import type {
  CompareLevel,
  LiveCompareBox2d,
  LiveCompareManifestData,
} from '../components/LiveCompare/liveCompareCanvas.js';

export type Pass1ItemLevel = CompareLevel;

export interface Pass1StreamItem {
  id: string;
  label: string;
  box_2d: [number, number, number, number];
  rank: number;
  level: Pass1ItemLevel;
  sourceImageIndex: number;
}

export type LiveCompareStreamEvent =
  | {
      type: 'item';
      item: Pass1StreamItem;
      elapsedMs?: number;
    }
  | {
      type: 'pass1_complete';
      manifest: LiveCompareManifestData;
      meta?: {
        ttfiMs?: number | null;
        pass1Ms?: number;
        totalMs?: number;
        latencyMs?: number;
        itemCount?: number;
        model?: string;
        failoverFrom?: string | null;
        thinkingFallback?: string | null;
      };
    }
  | {
      type: 'pass2_complete';
      manifest: LiveCompareManifestData;
      meta?: {
        pass2Ms?: number;
        totalMs?: number;
        ttfiMs?: number | null;
        pass1Ms?: number;
        rankedCount?: number;
        model?: string;
        failoverFrom?: string | null;
        mode?: 'text' | 'vision';
        degraded?: boolean;
        error?: string;
      };
    }
  | {
      type: 'error';
      error: string;
      scanId?: string;
    };

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeBox(raw: unknown): [number, number, number, number] {
  const src = Array.isArray(raw) ? raw : [];
  const vals = [0, 1, 2, 3].map((i) => clampInt(src[i], 0, 1000, 0));
  let [ymin, xmin, ymax, xmax] = vals;
  if (ymin > ymax) [ymin, ymax] = [ymax, ymin];
  if (xmin > xmax) [xmin, xmax] = [xmax, xmin];
  return [ymin, xmin, ymax, xmax];
}

function normalizeLevel(raw: unknown): Pass1ItemLevel {
  const v = String(raw || '').toLowerCase();
  return v === 'good' || v === 'warning' || v === 'alert' ? v : 'neutral';
}

/**
 * Incremental parser that emits each complete `items[]` object the moment its
 * closing brace arrives in a streamed generateContentStream text response.
 * Tolerant of leading prose / markdown fences and partial chunks.
 */
export class LiveCompareItemStreamParser {
  private buffer = '';
  private arrayStart = -1;
  private cursor = -1;
  private arrayDone = false;
  private emitted = 0;
  private seenIds = new Set<string>();

  /** True once the closing `]` of the `items` array has been parsed. */
  get itemsClosed(): boolean {
    return this.arrayDone;
  }

  push(chunk: string): Pass1StreamItem[] {
    if (!chunk) return [];
    this.buffer += chunk;
    if (this.arrayDone) return [];
    if (this.arrayStart < 0) {
      const match = /"items"\s*:\s*\[/.exec(this.buffer);
      if (!match) return [];
      this.arrayStart = (match.index || 0) + match[0].length;
      this.cursor = this.arrayStart;
    }
    const out: Pass1StreamItem[] = [];
    while (this.cursor >= 0 && this.cursor < this.buffer.length) {
      // Skip whitespace and item separators.
      while (this.cursor < this.buffer.length && /[\s,]/.test(this.buffer[this.cursor])) this.cursor += 1;
      if (this.cursor >= this.buffer.length) break;
      const ch = this.buffer[this.cursor];
      if (ch === ']') {
        this.arrayDone = true;
        break;
      }
      if (ch !== '{') {
        // Unexpected token (e.g. junk before closing bracket) — skip it.
        this.cursor += 1;
        continue;
      }
      const end = this.findObjectEnd(this.cursor);
      if (end < 0) break; // object not complete yet
      const slice = this.buffer.slice(this.cursor, end + 1);
      this.cursor = end + 1;
      const item = this.normalizeItem(slice);
      if (item) out.push(item);
    }
    return out;
  }

  private findObjectEnd(start: number): number {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  private normalizeItem(slice: string): Pass1StreamItem | null {
    let raw: any;
    try {
      raw = JSON.parse(slice);
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    let id = String(raw.id || `i${this.emitted + 1}`).trim() || `i${this.emitted + 1}`;
    if (this.seenIds.has(id)) id = `${id}_${this.emitted + 1}`;
    this.seenIds.add(id);
    const item: Pass1StreamItem = {
      id,
      label: String(raw.label || raw.name || `Item ${this.emitted + 1}`).trim().slice(0, 120),
      box_2d: normalizeBox(raw.box_2d ?? raw.box2d ?? raw.boundingBox2D),
      rank: clampInt(raw.rank, 1, 99, this.emitted + 1),
      level: normalizeLevel(raw.level),
      sourceImageIndex: clampInt(raw.sourceImageIndex, 0, 10, 0),
    };
    this.emitted += 1;
    return item;
  }
}

/** Coarse Pass 1 manifest (boxes + rank + traffic-light; no nutrients yet). */
export function buildCoarseManifestFromPass1Items(
  rawItems: Array<Partial<Pass1StreamItem> & { id?: string; label?: string; box_2d?: any }>,
): LiveCompareManifestData {
  const seen = new Set<string>();
  const items: LiveCompareBox2d[] = [];
  const ranked: LiveCompareManifestData['ranked'] = [];
  rawItems.forEach((raw, idx) => {
    let id = String(raw?.id || `i${idx + 1}`).trim() || `i${idx + 1}`;
    if (seen.has(id)) id = `${id}_${idx + 1}`;
    seen.add(id);
    const box = normalizeBox(raw?.box_2d);
    items.push({
      id,
      label: String(raw?.label || `Item ${idx + 1}`).trim().slice(0, 120),
      box_2d: box,
      sourceImageIndex: clampInt(raw?.sourceImageIndex, 0, 10, 0),
    });
    ranked.push({
      id,
      rank: clampInt(raw?.rank, 1, 99, idx + 1),
      level: normalizeLevel(raw?.level),
      approxNutrients: {},
      short_reason: '',
    });
  });
  ranked.sort((a, b) => a.rank - b.rank);
  const recommendedId = ranked.find((r) => r.rank === 1)?.id || items[0]?.id || '';
  return { items, ranked, summary: '', recommendedId };
}

/** Parse a raw NDJSON line, tolerating empty/partial lines. */
export function parseStreamEventLine(line: string): LiveCompareStreamEvent | null {
  const text = String(line || '').trim();
  if (!text) return null;
  try {
    const ev = JSON.parse(text);
    if (ev && typeof ev === 'object' && typeof ev.type === 'string') {
      return ev as LiveCompareStreamEvent;
    }
  } catch { /* ignore partial/non-JSON line */ }
  return null;
}
