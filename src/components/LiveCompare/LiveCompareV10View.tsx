import { selectV10CountedItems } from '../../liveCompare/reg6RuntimeHelpers';
import React, { useMemo } from 'react';
import { LiveCompareEdgeLabels, type EdgeLabelItem } from './LiveCompareEdgeLabels';
import { LiveCompareDetailCard } from './LiveCompareDetailCard';
import { LiveCompareCompareTable, type CompareColumnItem } from './LiveCompareCompareTable';
import { LiveCompareDock, type DockMessageState } from './LiveCompareDock';
import { LiveCompareSettingsSheet } from './LiveCompareSettingsSheet';
import { LiveCompareLabelScanOverlay } from './LiveCompareLabelScanOverlay';
import { LiveCompareLookCloserHighlight } from './LiveCompareLookCloserHighlight';
import {
  resolveV10VisibleLabels,
  type V10LabelCandidate,
} from './liveCompareCanvas';
import type { ExtraDriverIcon, NutrientKey, NutritionBasis, NutritionColorLevel, Per100Values, SessionItemNutrition } from '../../liveCompare/nutritionModel';
import type { AgentActivitySnapshot } from '../../liveCompare/agentActivityModel';

export interface V10GuidanceChevron {
  direction: 'left' | 'right' | 'top' | 'bottom';
  distanceLabel: string;
}

export interface V10ViewItem {
  itemId: string;
  label: string;
  shortLabel: string;
  nutrition: SessionItemNutrition;
  color: NutritionColorLevel;
  driverIcon?: ExtraDriverIcon | null;
  shortReason?: string;
  detailSummary?: string;
  shortReasonLoaded?: boolean;
  unclear: boolean;
  identifying?: boolean;
  inView: boolean;
  /** #998 PR 1 — Dock counts include confirmed items only. */
  confirmed?: boolean;
  /** Container-normalized [0..1] box when inView. */
  boxNorm?: { x: number; y: number; w: number; h: number } | null;
  distanceLabel?: string | null;
  distanceDirection?: 'left' | 'right' | 'top' | 'bottom' | null;
  previousValues?: Partial<Record<NutrientKey, number>> | null;
}

export function LiveCompareV10View({
  viewportW,
  viewportH,
  items,
  basis,
  targets,
  compareOpen,
  selectedItemId,
  expandedItemId,
  cardItemId,
  explainLoadingItemId = null,
  settingsOpen,
  labelScanMode,
  labelScanBoxNorm,
  lookCloserRectPx,
  guidanceChevron,
  voiceLive,
  foodModel,
  voiceModel,
  message,
  showAgentActivity = true,
  agentActivitySnapshot,
  agentActivityExpanded = false,
  onToggleAgentActivityExpanded,
  onToggleShowAgentActivity,
  onLabelTap,
  onToggleBasis,
  onOpenCompareForItem,
  onToggleCompare,
  onSelectOrToggleExpand,
  onStepWeight,
  onEditNutrient,
  onResetItem,
  onScanLabel,
  onLookCloser,
  onNameUnclear,
  onToggleMic,
  onOpenSettings,
  onCloseSettings,
  onCloseOrFold,
  onRescan,
  onFreeze,
  onPhotoCompare,
  labels,
}: {
  viewportW: number;
  viewportH: number;
  items: V10ViewItem[];
  basis: NutritionBasis;
  targets: Per100Values;
  compareOpen: boolean;
  selectedItemId: string | null;
  expandedItemId: string | null;
  cardItemId: string | null;
  explainLoadingItemId?: string | null;
  settingsOpen: boolean;
  labelScanMode: 'off' | 'targeted' | 'free';
  labelScanBoxNorm?: [number, number, number, number] | null;
  lookCloserRectPx: { left: number; top: number; width: number; height: number } | null;
  guidanceChevron: V10GuidanceChevron | null;
  voiceLive: boolean;
  foodModel: string;
  voiceModel: string;
  message: DockMessageState | null;
  showAgentActivity?: boolean;
  agentActivitySnapshot?: AgentActivitySnapshot | null;
  agentActivityExpanded?: boolean;
  onToggleAgentActivityExpanded?: () => void;
  onToggleShowAgentActivity?: () => void;
  onLabelTap: (item: V10ViewItem) => void;
  onToggleBasis: () => void;
  onOpenCompareForItem: (itemId: string) => void;
  onToggleCompare: () => void;
  onSelectOrToggleExpand: (item: CompareColumnItem) => void;
  onStepWeight: (itemId: string, dir: -1 | 1) => void;
  onEditNutrient: (itemId: string, key: NutrientKey, value: number) => void;
  onResetItem: (itemId: string) => void;
  onScanLabel: (itemId: string) => void;
  onLookCloser: (itemId: string) => void;
  onNameUnclear: (itemId: string, name: string) => void;
  onToggleMic: () => void;
  onOpenSettings: () => void;
  onCloseSettings: () => void;
  onCloseOrFold: () => void;
  onRescan: () => void;
  onFreeze: () => void;
  onPhotoCompare: () => void;
  labels: any;
}) {
  // #998 PR 5/5: status shows "N found" immediately once items exist (prefer identified items, fall back to all if only unclear exist).
  const countedItems = useMemo(() => selectV10CountedItems(items), [items]);
  const foundCount = countedItems.length;
  const outOfViewCount = useMemo(() => countedItems.filter((i) => !i.inView).length, [countedItems]);
  const dockHeightPx = compareOpen ? (expandedItemId ? 310 : 210) : 104;

  const { edgeItems, labelPlacements } = useMemo(() => {
    const inViewWithBox = items.filter((i) => i.inView && i.boxNorm);
    const candidates: V10LabelCandidate[] = inViewWithBox.map((i) => ({
      id: i.itemId,
      label: i.shortLabel,
      x: i.boxNorm!.x,
      y: i.boxNorm!.y,
      w: i.boxNorm!.w,
      h: i.boxNorm!.h,
      unclear: i.unclear,
    }));
    const placements = resolveV10VisibleLabels(candidates, viewportW, viewportH, { dockHeightPx, maxDenseLabels: 6, denseThreshold: items.length >= 20 ? 0 : 6 });
    const dimOthers = selectedItemId !== null && (cardItemId !== null || expandedItemId !== null || voiceLive);
    const edge: EdgeLabelItem[] = inViewWithBox.map((i) => ({
      itemId: i.itemId,
      shortLabel: i.shortLabel,
      color: i.color,
      driverIcon: i.driverIcon || null,
      unclear: i.unclear,
      identifying: Boolean(i.identifying),
      nutrition: i.nutrition,
      selected: i.itemId === selectedItemId,
      dimmed: dimOthers && i.itemId !== selectedItemId,
    }));
    return { edgeItems: edge, labelPlacements: placements };
  }, [items, viewportW, viewportH, dockHeightPx, selectedItemId, cardItemId, expandedItemId, voiceLive]);

  const cardItem = useMemo(
    () => (cardItemId ? items.find((i) => i.itemId === cardItemId && !i.unclear && i.inView && i.boxNorm) || null : null),
    [cardItemId, items],
  );

  const compareItems: CompareColumnItem[] = useMemo(
    () => items.map((i) => ({
      itemId: i.itemId,
      label: i.label,
      shortLabel: i.shortLabel,
      nutrition: i.nutrition,
      color: i.color,
      unclear: i.unclear,
      inView: i.inView,
      distanceLabel: i.distanceLabel,
      distanceDirection: i.distanceDirection,
      previousValues: i.previousValues,
    })),
    [items],
  );

  const guidePosClass = guidanceChevron?.direction === 'left'
    ? 'left-2 top-[38%]'
    : guidanceChevron?.direction === 'top'
      ? 'left-1/2 -translate-x-1/2 top-6'
      : guidanceChevron?.direction === 'bottom'
        ? 'left-1/2 -translate-x-1/2 bottom-[240px]'
        : 'right-2 top-[38%]';
  const guideRotClass = guidanceChevron?.direction === 'left'
    ? 'rotate-180'
    : guidanceChevron?.direction === 'top'
      ? '-rotate-90'
      : guidanceChevron?.direction === 'bottom'
        ? 'rotate-90'
        : '';

  return (
    <div data-testid="live-compare-v10-root" className="pointer-events-none absolute inset-0 z-[3]">
      {/* Edge labels attached to bracket top edges */}
      <LiveCompareEdgeLabels
        items={edgeItems}
        placements={labelPlacements}
        basis={basis}
        targets={targets}
        hiddenItemId={cardItemId}
        hiddenAll={labelScanMode !== 'off'}
        unclearText={labels.unclearItem}
        onLabelTap={(edge) => {
          const full = items.find((i) => i.itemId === edge.itemId);
          if (full) onLabelTap(full);
        }}
      />

      {/* Look-closer dashed highlight */}
      <LiveCompareLookCloserHighlight rectPx={lookCloserRectPx} />

      {/* Label scan frame (targeted or free auto-detect) */}
      <LiveCompareLabelScanOverlay
        mode={labelScanMode}
        labelBoxNorm={labelScanBoxNorm}
        tipText={labels.fitLabelTip}
        badgeText={labels.nutritionLabelBadge}
      />

      {/* 4-direction pulsing off-screen guidance chevron */}
      {guidanceChevron && (
        <div
          data-testid="live-compare-v10-guidance-chevron"
          data-direction={guidanceChevron.direction}
          className={`pointer-events-none absolute z-[6] flex flex-col items-center gap-1 ${guidePosClass}`}
        >
          <svg
            className={`w-16 h-16 text-white animate-pulse motion-reduce:animate-none ${guideRotClass}`}
            style={{ filter: 'drop-shadow(0 0 10px rgba(52,211,153,0.9)) drop-shadow(0 2px 4px rgba(0,0,0,0.6))' }}
            viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
          >
            <path d="M9 5l7 7-7 7" />
          </svg>
          <span className="rounded-lg bg-emerald-950/90 text-emerald-100 px-2 py-0.5 text-[12px] font-bold whitespace-nowrap">
            {guidanceChevron.distanceLabel}
          </span>
        </div>
      )}

      {/* Light detail card */}
      {cardItem && cardItem.boxNorm && (
        <div className="pointer-events-auto">
          <LiveCompareDetailCard
            itemId={cardItem.itemId}
            label={cardItem.label}
            nutrition={cardItem.nutrition}
            color={cardItem.color}
            driverIcon={cardItem.driverIcon || null}
            shortReason={cardItem.shortReason}
            detailSummary={cardItem.detailSummary}
            explainLoading={explainLoadingItemId === cardItem.itemId}
            basis={basis}
            targets={targets}
            boxPx={{
              x: cardItem.boxNorm.x * viewportW,
              y: cardItem.boxNorm.y * viewportH,
              w: cardItem.boxNorm.w * viewportW,
              h: cardItem.boxNorm.h * viewportH,
            }}
            viewportW={viewportW}
            viewportH={viewportH}
            dockHeightPx={dockHeightPx}
            onToggleBasis={onToggleBasis}
            onOpenCompare={() => onOpenCompareForItem(cardItem.itemId)}
            labels={labels}
          />
        </div>
      )}

      {/* Full-width edge-to-edge bottom dock */}
      <div className="pointer-events-auto">
        <LiveCompareDock
          compareOpen={compareOpen}
          foundCount={foundCount}
          outOfViewCount={outOfViewCount}
          voiceLive={voiceLive}
          message={message}
          showAgentActivity={showAgentActivity}
          agentActivitySnapshot={agentActivitySnapshot}
          agentActivityExpanded={agentActivityExpanded}
          onToggleAgentActivityExpanded={onToggleAgentActivityExpanded}
          onToggleCompare={onToggleCompare}
          onToggleMic={onToggleMic}
          onOpenSettings={onOpenSettings}
          onCloseOrFold={onCloseOrFold}
          labels={labels}
        >
          <LiveCompareCompareTable
            open={compareOpen}
            items={compareItems}
            basis={basis}
            targets={targets}
            selectedItemId={selectedItemId}
            expandedItemId={expandedItemId}
            onToggleBasis={onToggleBasis}
            onSelectOrToggleExpand={onSelectOrToggleExpand}
            onStepWeight={onStepWeight}
            onEditNutrient={onEditNutrient}
            onResetItem={onResetItem}
            onScanLabel={onScanLabel}
            onLookCloser={onLookCloser}
            onNameUnclear={onNameUnclear}
            labels={labels}
          />
        </LiveCompareDock>
      </div>

      {/* Settings sheet (actions + models only, zero debug toggles) */}
      <div className="pointer-events-auto">
        <LiveCompareSettingsSheet
          open={settingsOpen}
          foodModel={foodModel}
          voiceModel={voiceModel}
          showAgentActivity={showAgentActivity}
          onToggleShowAgentActivity={onToggleShowAgentActivity}
          onClose={onCloseSettings}
          onRescan={onRescan}
          onFreeze={onFreeze}
          onPhotoCompare={onPhotoCompare}
          labels={labels.settingsSheet}
        />
      </div>
    </div>
  );
}
