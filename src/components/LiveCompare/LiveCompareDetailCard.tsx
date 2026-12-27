import React from 'react';
import { LiveCompareFillIcon } from './LiveCompareFillIcon';
import { V10_COLOR_HEX } from './liveCompareCanvas';
import {
  NUTRIENT_KEYS,
  computeDisplayedValue,
  computeNutrientLevel,
  computeNutrientPct,
  getPer100Unit,
  type ExtraDriverIcon,
  type FoodForm,
  type NutritionBasis,
  type NutritionColorLevel,
  type Per100Values,
  type SessionItemNutrition,
} from '../../liveCompare/nutritionModel';

const BAR_HEX = {
  low: '#34d399',
  amber: '#fbbf24',
  red: '#f87171',
} as const;

export function LiveCompareDetailCard({
  itemId,
  label,
  nutrition,
  color,
  driverIcon,
  shortReason,
  detailSummary,
  explainLoading = false,
  basis,
  targets,
  boxPx,
  viewportW,
  viewportH,
  dockHeightPx = 110,
  onToggleBasis,
  onOpenCompare,
  labels,
}: {
  itemId: string;
  label: string;
  nutrition: SessionItemNutrition;
  color: NutritionColorLevel;
  driverIcon?: ExtraDriverIcon | null;
  shortReason?: string;
  detailSummary?: string;
  explainLoading?: boolean;
  basis: NutritionBasis;
  targets: Per100Values;
  boxPx: { x: number; y: number; w: number; h: number };
  viewportW: number;
  viewportH: number;
  dockHeightPx?: number;
  onToggleBasis: () => void;
  onOpenCompare: () => void;
  labels: {
    per100: string;
    total: string;
    wholeDish: string;
    wholePack: string;
    details: string;
    fromLabel: string;
    highTick: string;
    switchBasis: string;
  };
}) {
  const cardW = Math.min(264, Math.max(220, viewportW - 16));
  const left = Math.max(8, Math.min(viewportW - cardW - 8, boxPx.x + boxPx.w / 2 - cardW / 2));
  const maxTop = Math.max(12, viewportH - dockHeightPx - 210);
  const top = Math.max(12, Math.min(maxTop, boxPx.y + 18));
  const borderHex = V10_COLOR_HEX[color] || V10_COLOR_HEX.unknown;
  const hasLabelSource =
    nutrition.source.calories === 'label'
    || nutrition.source.saturatedFat === 'label'
    || nutrition.source.salt === 'label';
  const isDish = (f: FoodForm) => f === 'plated' || f === 'menu_line';
  const per100Label = nutrition.form === 'drink' ? 'per 100 ml' : labels.per100;
  const footerBasis = basis === 'total'
    ? (isDish(nutrition.form) ? labels.wholeDish : labels.wholePack)
    : per100Label;

  return (
    <div
      role="dialog"
      aria-label={label}
      data-testid="live-compare-detail-card"
      data-item-id={itemId}
      data-basis={basis}
      style={{
        left: `${left}px`,
        top: `${top}px`,
        width: `${cardW}px`,
        borderColor: borderHex,
      }}
      onClick={(e) => {
        e.stopPropagation();
        onOpenCompare();
      }}
      className="absolute z-[7] rounded-2xl p-3 border-[1.5px] bg-slate-950/88 backdrop-blur-md text-white shadow-2xl cursor-pointer"
    >
      {hasLabelSource && (
        <span className="inline-block mb-1 px-2 py-0.5 rounded-md bg-cyan-800/70 text-cyan-100 text-[12px] font-bold">
          {labels.fromLabel}
        </span>
      )}
      <div className="flex items-start justify-between gap-2 mb-1.5">
        <div className="text-[15px] font-semibold leading-snug line-clamp-2">{label}</div>
        <button
          type="button"
          data-testid="live-compare-card-basis-toggle"
          aria-label={labels.switchBasis}
          onClick={(e) => {
            e.stopPropagation();
            onToggleBasis();
          }}
          className="shrink-0 min-h-[44px] min-w-[44px] -mt-2 -mr-2 px-1 flex items-center justify-center rounded-xl text-white"
        >
          <span className="inline-flex items-center gap-1 rounded-full border border-white/40 bg-white/10 px-2.5 py-1 text-[12px] font-bold whitespace-nowrap">
            {basis === 'per100' ? per100Label : labels.total}
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 4v16M8 4L4.5 7.5M8 4l3.5 3.5M16 20V4M16 20l-3.5-3.5M16 20l3.5-3.5" />
            </svg>
          </span>
        </button>
      </div>

      <div className="space-y-1.5">
        {NUTRIENT_KEYS.map((key) => {
          const val = computeDisplayedValue(nutrition, key, basis);
          const pct = computeNutrientPct(nutrition, key, basis, targets);
          const lv = computeNutrientLevel(pct);
          const barW = Math.max(4, Math.min(100, (pct / (35 * 1.35)) * 100));
          return (
            <div key={key} className="grid grid-cols-[20px_1fr_86px] items-center gap-2">
              <LiveCompareFillIcon nutrient={key} pct={pct} size={19} />
              <div className="relative h-2 rounded bg-white/15">
                <span
                  className="absolute left-0 top-0 bottom-0 rounded"
                  style={{ width: `${barW}%`, background: BAR_HEX[lv] }}
                />
                <span
                  className="absolute -top-[3px] -bottom-[3px] w-[2px] rounded bg-white/80"
                  style={{ left: `${100 / 1.35}%` }}
                />
              </div>
              <div className={`text-right text-[14px] font-bold tabular-nums ${lv === 'red' ? 'text-rose-300' : 'text-white'}`}>
                {val ?? '—'}{key === 'calories' ? '' : <span className="text-[12px] opacity-80 ml-0.5">g</span>}
                <span className="text-[12px] text-slate-300 font-semibold ml-1">{Math.round(pct)}%</span>
              </div>
            </div>
          );
        })}
        {driverIcon && (
          <div
            data-testid={`live-compare-card-driver-${driverIcon.key}`}
            className="grid grid-cols-[20px_1fr_86px] items-center gap-2 pt-0.5"
          >
            <LiveCompareFillIcon
              nutrient={driverIcon.key}
              pct={driverIcon.pct ?? (driverIcon.level === 'red' ? 40 : 20)}
              size={19}
            />
            <div className="relative h-2 rounded bg-white/15">
              <span
                className="absolute left-0 top-0 bottom-0 rounded"
                style={{
                  width: `${Math.max(12, Math.min(100, ((driverIcon.pct ?? (driverIcon.level === 'red' ? 40 : 20)) / (35 * 1.35)) * 100))}%`,
                  background: BAR_HEX[driverIcon.level],
                }}
              />
            </div>
            <div className={`text-right text-[12px] font-bold ${driverIcon.level === 'red' ? 'text-rose-300' : 'text-amber-300'}`}>
              {driverIcon.key === 'addedSugar' ? 'Sugar' : driverIcon.key === 'transFat' ? 'Trans' : driverIcon.key}
              {typeof driverIcon.pct === 'number' ? ` ${Math.round(driverIcon.pct)}%` : ''}
            </div>
          </div>
        )}
      </div>

      {(explainLoading || shortReason || detailSummary) && (
        <div
          data-testid="live-compare-card-reason"
          className="mt-2 pt-1.5 border-t border-white/10 text-[12px] leading-snug text-slate-200"
        >
          {explainLoading ? (
            <span className="text-slate-400">Loading note…</span>
          ) : (
            <span>{detailSummary || shortReason}</span>
          )}
        </div>
      )}

      <div className="mt-2 pt-1.5 border-t border-white/10 flex items-center justify-between text-[12px] text-slate-300">
        <span>{footerBasis} · ▏= {labels.highTick}</span>
        <span className="font-semibold text-white">{labels.details} ›</span>
      </div>
    </div>
  );
}
