/**
 * Contract #934 / M1 #937 — pure canvas/overlay helpers for Live Compare.
 *
 * Keeps geometry, highlight-by-id resolution and 2D drawing deterministic and
 * testable without a DOM. Highlights are resolved ONLY by manifest item id
 * (never by raw model coordinates).
 */

export type CompareLevel = 'good' | 'neutral' | 'warning' | 'alert';

export interface LiveCompareBox2d {
  id: string;
  label: string;
  /** [ymin, xmin, ymax, xmax] normalized 0..1000 (Gemini box_2d convention). */
  box_2d: [number, number, number, number];
  sourceImageIndex?: number;
}

export interface LiveCompareRanked {
  id: string;
  rank: number;
  level: CompareLevel;
  approxNutrients: Record<string, number>;
  short_reason: string;
}

export interface LiveCompareManifestData {
  items: LiveCompareBox2d[];
  ranked: LiveCompareRanked[];
  summary: string;
  recommendedId: string;
}

/** Axis-aligned box in 0..1 current-frame coordinates, ready to draw/hit-test. */
export interface OverlayDisplayBox {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
  rank: number | null;
  level: CompareLevel;
  recommended: boolean;
  approxNutrients: Record<string, number> | null;
  short_reason: string;
  highlighted: boolean;
  /** Stable session object number shown as `#ID` in the pill/dock. */
  objectId?: number | null;
  /** Estimated kcal for the pill (null while still scanning). */
  calories?: number | null;
  /** True while the item has no identified label/nutrients yet. */
  scanning?: boolean;
  /** performance.now() when this item flipped scanning -> identified. */
  lockOnAt?: number | null;
}

export interface CompareLiveToolCall {
  id?: string;
  name?: string;
  args?: any;
}

export interface CompareToolResponse {
  id?: string;
  name: string;
  response: any;
}

export interface CompareLiveToolOutcome {
  highlightIds: string[];
  rescan: boolean;
  responses: CompareToolResponse[];
}

export const LEVEL_COLORS: Record<CompareLevel, string> = {
  good: '#10b981',
  neutral: '#38bdf8',
  warning: '#f59e0b',
  alert: '#ef4444',
};

export function normalizeCompareLevel(raw: unknown): CompareLevel {
  const v = String(raw || '').toLowerCase();
  return v === 'good' || v === 'warning' || v === 'alert' ? v : 'neutral';
}

export function levelColor(level: CompareLevel | string | undefined): string {
  return LEVEL_COLORS[normalizeCompareLevel(level)];
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeBox2d(raw: any): [number, number, number, number] {
  const src = Array.isArray(raw) ? raw : [];
  const vals = [0, 1, 2, 3].map((i) => clampInt(src[i], 0, 1000, 0));
  let [ymin, xmin, ymax, xmax] = vals;
  if (ymin > ymax) [ymin, ymax] = [ymax, ymin];
  if (xmin > xmax) [xmin, xmax] = [xmax, xmin];
  return [ymin, xmin, ymax, xmax];
}

/** Convert a scan response into the bounded manifest shape used by overlay/live. */
export function normalizeLiveCompareManifest(raw: any): LiveCompareManifestData {
  const itemsRaw = Array.isArray(raw?.items) ? raw.items : [];
  const seen = new Set<string>();
  const items: LiveCompareBox2d[] = [];
  itemsRaw.slice(0, 40).forEach((it: any, idx: number) => {
    let id = String(it?.id || `i${idx + 1}`).trim() || `i${idx + 1}`;
    if (seen.has(id)) id = `${id}_${idx + 1}`;
    seen.add(id);
    items.push({
      id,
      label: String(it?.label || it?.name || `Item ${idx + 1}`).trim().slice(0, 120),
      box_2d: normalizeBox2d(it?.box_2d ?? it?.box2d),
      sourceImageIndex: clampInt(it?.sourceImageIndex, 0, 10, 0),
    });
  });

  const rankedRaw = Array.isArray(raw?.ranked) ? raw.ranked : [];
  const ranked: LiveCompareRanked[] = [];
  for (const r of rankedRaw) {
    const id = String(r?.id || '');
    if (!seen.has(id)) continue;
    const nutrients: Record<string, number> = {};
    if (r?.approxNutrients && typeof r.approxNutrients === 'object') {
      for (const [k, v] of Object.entries(r.approxNutrients)) {
        const n = Number(v);
        if (Number.isFinite(n)) nutrients[k] = n;
      }
    }
    ranked.push({
      id,
      rank: Math.max(1, Math.trunc(Number(r?.rank) || ranked.length + 1)),
      level: normalizeCompareLevel(r?.level),
      approxNutrients: nutrients,
      short_reason: String(r?.short_reason || r?.reason || '').trim().slice(0, 160),
    });
  }
  ranked.sort((a, b) => a.rank - b.rank);

  const recommended = seen.has(String(raw?.recommendedId))
    ? String(raw.recommendedId)
    : (ranked[0]?.id || items[0]?.id || '');
  return {
    items,
    ranked,
    summary: String(raw?.summary || '').trim().slice(0, 600),
    recommendedId: recommended,
  };
}

/** Convert box_2d [ymin,xmin,ymax,xmax]/1000 to the tracker's normalized box. */
export function box2dToTrackedBox(item: LiveCompareBox2d): { id: string; label: string; x: number; y: number; w: number; h: number } {
  const [ymin, xmin, ymax, xmax] = item.box_2d;
  return {
    id: item.id,
    label: item.label,
    x: xmin / 1000,
    y: ymin / 1000,
    w: Math.max(0, (xmax - xmin) / 1000),
    h: Math.max(0, (ymax - ymin) / 1000),
  };
}

/**
 * Resolve `highlight(ids)` args to the manifest ids that actually exist.
 * Unknown ids are dropped; raw coordinates are never accepted.
 */
export function resolveHighlightIds(rawIds: unknown, items: Array<{ id: string }>): string[] {
  if (!Array.isArray(rawIds)) return [];
  const known = new Set(items.map((it) => String(it.id)));
  const out: string[] = [];
  for (const raw of rawIds) {
    const id = String(raw);
    if (known.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Pure handler for Live tool calls received from the relay. Returns the ids to
 * highlight (resolved by item id only), whether a rescan is needed, and the
 * tool responses to send back to Gemini.
 */
export function handleCompareLiveToolCall(
  calls: CompareLiveToolCall[],
  items: Array<{ id: string }>,
): CompareLiveToolOutcome {
  const highlightIds: string[] = [];
  let rescan = false;
  const responses: CompareToolResponse[] = [];
  for (const call of Array.isArray(calls) ? calls : []) {
    const name = String(call?.name || '');
    if (name === 'highlight') {
      const ids = resolveHighlightIds(call?.args?.ids ?? call?.args?.itemIds, items);
      for (const id of ids) if (!highlightIds.includes(id)) highlightIds.push(id);
      responses.push({
        id: call?.id,
        name,
        response: ids.length > 0
          ? { ok: true, highlighted: ids }
          : { ok: false, error: 'unknown_item_ids' },
      });
    } else if (name === 'request_rescan') {
      rescan = true;
      responses.push({
        id: call?.id,
        name,
        response: { ok: true, status: 'rescan_requested' },
      });
    } else {
      responses.push({
        id: call?.id,
        name: name || 'unknown',
        response: { ok: false, error: 'unknown_tool' },
      });
    }
  }
  return { highlightIds, rescan, responses };
}

/** Build display boxes by matching tracker projections to manifest metadata. */
export function buildOverlayDisplayBoxes(args: {
  manifest: LiveCompareManifestData;
  projected: Array<{ id: string; x: number; y: number; w: number; h: number; visible?: boolean }>;
  highlightedIds: string[];
}): OverlayDisplayBox[] {
  const { manifest, projected, highlightedIds } = args;
  const itemById = new Map(manifest.items.map((it) => [it.id, it]));
  const rankById = new Map(manifest.ranked.map((r) => [r.id, r]));
  const hl = new Set(highlightedIds);
  const out: OverlayDisplayBox[] = [];
  for (const p of projected) {
    const item = itemById.get(p.id);
    if (!item) continue;
    const rank = rankById.get(p.id);
    out.push({
      id: p.id,
      label: item.label,
      x: p.x,
      y: p.y,
      w: p.w,
      h: p.h,
      visible: p.visible !== false,
      rank: rank?.rank ?? null,
      level: rank?.level || 'neutral',
      recommended: manifest.recommendedId === p.id || rank?.rank === 1,
      approxNutrients: rank?.approxNutrients || null,
      short_reason: rank?.short_reason || '',
      highlighted: hl.has(p.id),
    });
  }
  return out;
}

export function hitTestOverlayBoxes(
  boxes: OverlayDisplayBox[],
  xNorm: number,
  yNorm: number,
): OverlayDisplayBox | null {
  for (let i = boxes.length - 1; i >= 0; i--) {
    const b = boxes[i];
    if (!b.visible) continue;
    if (xNorm >= b.x && xNorm <= b.x + b.w && yNorm >= b.y && yNorm <= b.y + b.h) {
      return b;
    }
  }
  return null;
}

export function computePulseAlpha(nowMs: number): number {
  return 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(nowMs / 120));
}

function formatNutrientNumber(v: number): string {
  const rounded = v >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
  return String(rounded);
}

/** Compact chip text: calories + protein / sodium (or whatever is present). */
export function formatCompactNutrition(nutrients: Record<string, number> | null | undefined): string {
  if (!nutrients) return '';
  const parts: string[] = [];
  if (Number.isFinite(nutrients.calories) && nutrients.calories > 0) {
    parts.push(`${formatNutrientNumber(nutrients.calories)} kcal`);
  }
  if (Number.isFinite(nutrients.protein) && nutrients.protein > 0) {
    parts.push(`${formatNutrientNumber(nutrients.protein)}g protein`);
  }
  if (Number.isFinite(nutrients.sodium) && nutrients.sodium > 0) {
    parts.push(`${formatNutrientNumber(nutrients.sodium)}mg sodium`);
  }
  if (parts.length < 2 && Number.isFinite(nutrients.addedSugar) && nutrients.addedSugar > 0) {
    parts.push(`${formatNutrientNumber(nutrients.addedSugar)}g sugar`);
  }
  if (parts.length < 2 && Number.isFinite(nutrients.carbohydrates) && nutrients.carbohydrates > 0) {
    parts.push(`${formatNutrientNumber(nutrients.carbohydrates)}g carbs`);
  }
  return parts.slice(0, 2).join(' · ');
}

export type OffscreenArrowSide = 'left' | 'right' | 'top' | 'bottom';

export interface OffscreenEdgeArrow {
  show: boolean;
  side: OffscreenArrowSide | null;
  /** Anchor point on the inset viewport edge (CSS pixels). */
  x: number;
  y: number;
  /** Direction from viewport centre toward the off-screen box (radians). */
  angleRad: number;
  label: string;
  color: string;
  itemId: string | null;
  distancePx: number;
}

export interface OffscreenEdgeArrowInput {
  /** Display box in normalised container coordinates (0..1, may exceed 0..1). */
  box: { id?: string; x: number; y: number; w: number; h: number; visible?: boolean };
  viewportW: number;
  viewportH: number;
  /** Inset from the viewport edge so the arrow badge stays reachable. */
  margin?: number;
  label?: string;
  color?: string;
  rank?: number | null;
}

/**
 * Contract #934 / M2 #938 — compute the directional viewport-edge arrow that
 * points back to an off-screen item (typically rank #1). Returns `show:false`
 * when the box centre is inside the viewport.
 */
export function computeOffscreenEdgeArrow(input: OffscreenEdgeArrowInput): OffscreenEdgeArrow {
  const width = Math.max(1, Number(input.viewportW) || 1);
  const height = Math.max(1, Number(input.viewportH) || 1);
  const { box } = input;
  const cx = (box.x + box.w / 2) * width;
  const cy = (box.y + box.h / 2) * height;
  const onScreen =
    box.visible !== false &&
    Number.isFinite(cx) && Number.isFinite(cy) &&
    cx >= 0 && cx <= width && cy >= 0 && cy <= height;
  const rankLabel = input.label ?? (input.rank != null ? `#${input.rank}` : '#1');
  const color = input.color || LEVEL_COLORS.neutral;
  const itemId = box.id ? String(box.id) : null;

  if (onScreen) {
    return {
      show: false,
      side: null,
      x: Math.max(0, Math.min(width, cx)),
      y: Math.max(0, Math.min(height, cy)),
      angleRad: 0,
      label: rankLabel,
      color,
      itemId,
      distancePx: 0,
    };
  }

  const halfW = width / 2;
  const halfH = height / 2;
  const rawMargin = Math.max(0, Number(input.margin) || 28);
  const marginX = Math.min(rawMargin, Math.max(0, halfW - 1));
  const marginY = Math.min(rawMargin, Math.max(0, halfH - 1));
  let dx = cx - halfW;
  let dy = cy - halfH;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) {
    dx = 1;
    dy = 0;
  }
  const angleRad = Math.atan2(dy, dx);
  // Ray from viewport centre through the box centre meets the inset edge.
  const tx = dx > 0 ? (width - marginX - halfW) / dx : dx < 0 ? (marginX - halfW) / dx : Infinity;
  const ty = dy > 0 ? (height - marginY - halfH) / dy : dy < 0 ? (marginY - halfH) / dy : Infinity;
  const t = Math.max(0, Math.min(tx, ty));
  const x = Math.max(marginX, Math.min(width - marginX, halfW + dx * t));
  const y = Math.max(marginY, Math.min(height - marginY, halfH + dy * t));
  let side: OffscreenArrowSide;
  if (tx <= ty) side = dx >= 0 ? 'right' : 'left';
  else side = dy >= 0 ? 'bottom' : 'top';

  return {
    show: true,
    side,
    x,
    y,
    angleRad,
    label: rankLabel,
    color,
    itemId,
    distancePx: Math.hypot(cx - halfW, cy - halfH),
  };
}

function drawOffscreenArrow(
  ctx: any,
  arrow: OffscreenEdgeArrow,
  width: number,
  height: number,
  nowMs: number,
): void {
  if (!arrow.show) return;
  const pulse = computePulseAlpha(nowMs);
  const dirX = Math.cos(arrow.angleRad);
  const dirY = Math.sin(arrow.angleRad);
  const tipX = arrow.x;
  const tipY = arrow.y;
  const shaft = 16 + pulse * 4;
  const backX = tipX - dirX * shaft;
  const backY = tipY - dirY * shaft;
  ctx.save();
  ctx.fillStyle = arrow.color;
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.9)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(backX - dirY * 10, backY + dirX * 10);
  ctx.lineTo(backX + dirY * 10, backY - dirX * 10);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  const bx = Math.max(18, Math.min(width - 18, tipX - dirX * 38));
  const by = Math.max(16, Math.min(height - 16, tipY - dirY * 38));
  const label = arrow.label || '#1';
  ctx.font = '700 12px system-ui, -apple-system, Segoe UI, sans-serif';
  const textWidth = ctx.measureText ? ctx.measureText(label).width : label.length * 7;
  const bw = Math.max(28, textWidth + 14);
  const bh = 22;
  roundRectPath(ctx, bx - bw / 2, by - bh / 2, bw, bh, 11);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
  ctx.fill();
  ctx.strokeStyle = arrow.color;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, bx, by + 0.5);
  ctx.restore();
}

export interface DrawOverlayArgs {
  width: number;
  height: number;
  boxes: OverlayDisplayBox[];
  nowMs: number;
  devicePixelRatio?: number;
  language?: string;
  /** Localized "Scanning…" pill text (defaults to English). */
  scanningLabel?: string;
  /** Directional edge arrows for off-screen items (#1 when panned away). */
  offScreenArrows?: OffscreenEdgeArrow[];
}

/** Cyan used while an object is still being identified (Scanning…). */
export const SCANNING_COLOR = '#22d3ee';
/** How long the lock-on reticle pulse plays after a scanning -> identified flip. */
export const LOCK_ON_PULSE_MS = 700;
const BRACKET_MIN_ARM = 10;
const BRACKET_MAX_ARM = 26;

function roundRectPath(ctx: any, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Path B v2 object reticle: four crisp L-shaped corner brackets instead of a
 * heavy full rectangle. Uses moveTo/lineTo only, so a minimal test context
 * without a full canvas implementation still renders.
 */
function drawCornerBrackets(ctx: any, x: number, y: number, w: number, h: number, arm: number): void {
  const a = Math.max(2, Math.min(arm, w / 2, h / 2));
  const lineTo = typeof ctx.lineTo === 'function' ? ctx.lineTo.bind(ctx) : () => {};
  ctx.beginPath();
  // Top-left
  ctx.moveTo(x, y + a); lineTo(x, y); lineTo(x + a, y);
  // Top-right
  ctx.moveTo(x + w - a, y); lineTo(x + w, y); lineTo(x + w, y + a);
  // Bottom-right
  ctx.moveTo(x + w, y + h - a); lineTo(x + w, y + h); lineTo(x + w - a, y + h);
  // Bottom-left
  ctx.moveTo(x + a, y + h); lineTo(x, y + h); lineTo(x, y + h - a);
  ctx.stroke();
}

/**
 * Compact dark floating pill above (or below when clipped) an object:
 * `[dot] #ID label · 260 kcal` while identified, `[cyan dot] #ID · Scanning…`
 * while the label/nutrients are still streaming in.
 */
function drawItemPill(ctx: any, args: {
  x: number;
  y: number;
  w: number;
  h: number;
  width: number;
  height: number;
  color: string;
  label: string;
  objectId?: number | null;
  rank?: number | null;
  calories?: number | null;
  nutrients?: Record<string, number> | null;
  scanning?: boolean;
  scanningLabel?: string;
  fontSize: number;
}): void {
  const idText = Number.isFinite(Number(args.objectId)) && Number(args.objectId) > 0
    ? `#${Math.trunc(Number(args.objectId))}`
    : args.rank
      ? `#${args.rank}`
      : '';
  const kcalText = args.scanning
    ? ''
    : Number.isFinite(Number(args.calories)) && Number(args.calories) > 0
      ? `${Math.round(Number(args.calories))} kcal`
      : formatCompactNutrition(args.nutrients);
  const core = args.scanning
    ? [idText, args.scanningLabel || 'Scanning…'].filter(Boolean).join(' · ')
    : `${idText ? `${idText} ` : ''}${args.label}`;
  let text = kcalText ? `${core} · ${kcalText}` : core;
  text = text.slice(0, 64);

  const padX = 7;
  const dotSpace = 8;
  const maxW = Math.max(24, args.width - 8);
  ctx.font = `600 ${args.fontSize}px system-ui, -apple-system, Segoe UI, sans-serif`;
  let textW = ctx.measureText(text).width;
  if (textW + padX * 2 + dotSpace > maxW) {
    while (text.length > 6) {
      text = text.slice(0, -2);
      textW = ctx.measureText(`${text}…`).width;
      if (textW + padX * 2 + dotSpace <= maxW) { text = `${text}…`; break; }
    }
  }
  const pillH = args.fontSize + 9;
  const pillW = Math.min(maxW, textW + padX * 2 + dotSpace);
  const pillX = Math.max(2, Math.min(args.width - pillW - 2, args.x + args.w / 2 - pillW / 2));
  const pillY = args.y >= pillH + 4
    ? args.y - pillH - 4
    : Math.min(args.height - pillH - 2, args.y + 4);

  ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
  roundRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2);
  ctx.fill();

  // Status dot: cyan while scanning, traffic-light once identified.
  ctx.fillStyle = args.color;
  ctx.beginPath();
  ctx.ellipse(pillX + padX, pillY + pillH / 2, 3, 3, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, pillX + padX + dotSpace, pillY + pillH / 2 + 0.5);
}

/** Draw Path B v2 reticles (corner brackets + floating pills) onto a 2D context. */
export function drawLiveCompareOverlay(ctx: any, args: DrawOverlayArgs): void {
  const { width, height, boxes, nowMs } = args;
  if (!ctx || width <= 0 || height <= 0) return;
  ctx.clearRect(0, 0, width, height);
  const pulse = computePulseAlpha(nowMs);
  const fontSize = Math.max(11, Math.min(15, Math.round(width / 48)));

  for (const b of boxes) {
    if (!b.visible) continue;
    const x = Math.max(0, Math.min(width, b.x * width));
    const y = Math.max(0, Math.min(height, b.y * height));
    const w = Math.max(1, Math.min(width - x, b.w * width));
    const h = Math.max(1, Math.min(height - y, b.h * height));
    if (w <= 1 || h <= 1) continue;
    const scanning = b.scanning === true;
    const color = scanning ? SCANNING_COLOR : levelColor(b.level);
    const lockOnAt = Number.isFinite(Number(b.lockOnAt)) ? Number(b.lockOnAt) : null;
    const lockProgress = lockOnAt != null
      ? Math.max(0, Math.min(1, (nowMs - lockOnAt) / LOCK_ON_PULSE_MS))
      : 1;

    ctx.save();
    // Highlight glow / pulsing lock-on ring.
    if (b.highlighted || (lockOnAt != null && lockProgress < 1)) {
      const cx = x + w / 2;
      const cy = y + h / 2;
      const rx = w * 0.62 + 6 + pulse * 4;
      const ry = h * 0.62 + 6 + pulse * 4;
      ctx.globalAlpha = b.highlighted ? 0.35 + 0.45 * pulse : 0.55 * (1 - lockProgress);
      ctx.strokeStyle = color;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    const arm = Math.max(BRACKET_MIN_ARM, Math.min(BRACKET_MAX_ARM, Math.min(w, h) * 0.22));
    ctx.strokeStyle = color;
    ctx.lineWidth = b.highlighted ? 3.5 : (b.recommended ? 3 : 2.5);
    ctx.globalAlpha = scanning
      ? 0.55 + 0.4 * pulse
      : b.highlighted
        ? 0.75 + 0.25 * pulse
        : 0.95;
    drawCornerBrackets(ctx, x, y, w, h, arm);
    ctx.globalAlpha = 1;

    // Lock-on: a second bracket set expands and fades once after the flip
    // Scanning… (cyan) -> identified (level colour).
    if (lockOnAt != null && lockProgress < 1) {
      const grow = 6 * lockProgress;
      ctx.globalAlpha = 0.5 * (1 - lockProgress);
      ctx.lineWidth = 2;
      drawCornerBrackets(ctx, x - grow, y - grow, w + grow * 2, h + grow * 2, arm * 0.8);
      ctx.globalAlpha = 1;
    }

    drawItemPill(ctx, {
      x, y, w, h,
      width,
      height,
      color,
      label: b.label,
      objectId: b.objectId,
      rank: b.rank,
      calories: b.calories,
      nutrients: b.approxNutrients,
      scanning,
      scanningLabel: args.scanningLabel,
      fontSize,
    });
    ctx.restore();
  }

  for (const arrow of args.offScreenArrows || []) {
    drawOffscreenArrow(ctx, arrow, width, height, nowMs);
  }
}

/** Label key for a traffic-light level (i18n). */
export function levelLabelKey(level: CompareLevel | string | undefined): string {
  switch (normalizeCompareLevel(level)) {
    case 'good': return 'liveCompareLevelGood';
    case 'warning': return 'liveCompareLevelWarning';
    case 'alert': return 'liveCompareLevelAlert';
    default: return 'liveCompareLevelNeutral';
  }
}

/** Letterboxed video content rect inside a container (object-fit: contain). */
export function computeContainedRect(
  containerW: number,
  containerH: number,
  videoW: number,
  videoH: number,
): { x: number; y: number; w: number; h: number } {
  if (containerW <= 0 || containerH <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  if (videoW <= 0 || videoH <= 0) return { x: 0, y: 0, w: containerW, h: containerH };
  const scale = Math.min(containerW / videoW, containerH / videoH);
  const w = videoW * scale;
  const h = videoH * scale;
  return { x: (containerW - w) / 2, y: (containerH - h) / 2, w, h };
}

/** Convert video-frame normalized boxes into container-normalized canvas boxes. */
export function videoBoxesToCanvasBoxes<T extends { x: number; y: number; w: number; h: number }>(
  boxes: T[],
  containerW: number,
  containerH: number,
  videoW: number,
  videoH: number,
): T[] {
  const rect = computeContainedRect(containerW, containerH, videoW, videoH);
  if (containerW <= 0 || containerH <= 0) return [];
  return boxes.map((b) => ({
    ...b,
    x: (rect.x + b.x * rect.w) / containerW,
    y: (rect.y + b.y * rect.h) / containerH,
    w: (b.w * rect.w) / containerW,
    h: (b.h * rect.h) / containerH,
  }));
}
