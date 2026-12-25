import React from 'react';
import type { ExtraDriverIcon } from '../../liveCompare/nutritionModel';
import { LiveCompareFillIcon } from './LiveCompareFillIcon';
import { isGenericFoodLabel } from '../../liveCompare/sessionInventory';
import { V10_COLOR_HEX, type V10LabelPlacement } from './liveCompareCanvas';
import {
  NUTRIENT_KEYS,
  computeNutrientPct,
  type NutritionBasis,
  type NutritionColorLevel,
  type Per100Values,
  type SessionItemNutrition,
} from '../../liveCompare/nutritionModel';

export interface EdgeLabelItem {
  driverIcon?: ExtraDriverIcon | null;
  itemId: string;
  shortLabel: string;
  color: NutritionColorLevel;
  unclear: boolean;
  identifying?: boolean;
  nutrition: SessionItemNutrition;
  selected?: boolean;
  dimmed?: boolean;
}

export function LiveCompareEdgeLabels({
  items,
  placements,
  basis,
  targets,
  hiddenItemId,
  hiddenAll = false,
  unclearText = 'Unclear item',
  onLabelTap,
}: {
  items: EdgeLabelItem[];
  placements: V10LabelPlacement[];
  basis: NutritionBasis;
  targets: Per100Values;
  hiddenItemId?: string | null;
  hiddenAll?: boolean;
  unclearText?: string;
  onLabelTap: (item: EdgeLabelItem) => void;
}) {
  if (hiddenAll || placements.length === 0) return null;
  const byId = new Map(items.map((it) => [it.itemId, it]));

  return (
    <div className="pointer-events-none absolute inset-0 z-[4]" data-testid="live-compare-edge-labels">
      {placements.map((pl) => {
        const it = byId.get(pl.id);
        if (!it || it.itemId === hiddenItemId) return null;
        const borderHex = it.identifying ? V10_COLOR_HEX.unknown : (V10_COLOR_HEX[it.color] || V10_COLOR_HEX.unknown);
        const displayName = it.unclear ? unclearText : (it.identifying && isGenericFoodLabel(it.shortLabel) ? 'Identifying…' : it.shortLabel);
        return (
          <button
            key={it.itemId}
            type="button"
            data-testid={`live-compare-edge-label-${it.itemId}`}
            data-color={it.color}
            data-unclear={it.unclear ? 'true' : 'false'}
            data-identifying={it.identifying ? 'true' : 'false'}
            onClick={(e) => {
              e.stopPropagation();
              onLabelTap(it);
            }}
            style={{
              left: `${pl.leftPx}px`,
              top: `${pl.topPx}px`,
              maxWidth: `${pl.widthPx}px`,
              borderColor: borderHex,
              boxShadow: `0 0 8px ${borderHex}70`,
              opacity: it.dimmed ? 0.35 : 1,
            }}
            className={`pointer-events-auto absolute flex items-center gap-1.5 rounded-[10px] px-2 py-1 min-h-[34px] border-[1.5px] bg-slate-950/82 backdrop-blur-md text-white transition-opacity motion-reduce:transition-none ${
              it.unclear ? 'border-dashed' : ''
            } ${it.selected ? 'ring-1 ring-white/70' : ''}`}
          >
            <span className="flex items-center gap-0.5 shrink-0">
              {NUTRIENT_KEYS.map((k) => (
                <LiveCompareFillIcon
                  key={k}
                  nutrient={k}
                  pct={(it.unclear || it.identifying) ? undefined : computeNutrientPct(it.nutrition, k, basis, targets)}
                  unclear={it.unclear || Boolean(it.identifying)}
                  size={15}
                />
              ))}
              {!it.unclear && !it.identifying && it.driverIcon && (
                <LiveCompareFillIcon
                  key={it.driverIcon.key}
                  nutrient={it.driverIcon.key}
                  pct={it.driverIcon.pct ?? (it.driverIcon.level === 'red' ? 40 : 20)}
                  size={15}
                />
              )}
            </span>
            <span className={`text-[13.5px] font-semibold leading-tight truncate ${it.unclear ? 'text-slate-200' : 'text-white'}`}>
              {displayName}
            </span>
          </button>
        );
      })}
    </div>
  );
}
