import React, { useEffect, useRef, useState } from 'react';
import { Camera, ChevronDown, ChevronUp, RotateCcw, Search } from 'lucide-react';
import { LiveCompareFillIcon, LiveCompareWeightIcon } from './LiveCompareFillIcon';
import { V10_COLOR_HEX } from './liveCompareCanvas';
import {
  NUTRIENT_KEYS,
  computeDisplayedValue,
  computeNutrientLevel,
  computeNutrientPct,
  hasAnyNonEstimateSource,
  type NutrientKey,
  getPortionUnit,
  type NutritionBasis,
  type NutritionColorLevel,
  type Per100Values,
  type SessionItemNutrition,
} from '../../liveCompare/nutritionModel';

export interface CompareColumnItem {
  itemId: string;
  label: string;
  shortLabel: string;
  nutrition: SessionItemNutrition;
  color: NutritionColorLevel;
  unclear: boolean;
  inView: boolean;
  distanceLabel?: string | null;
  distanceDirection?: 'left' | 'right' | 'top' | 'bottom' | null;
  previousValues?: Partial<Record<NutrientKey, number>> | null;
}

const SRC_LABEL_MAP: Record<string, { text: string; cls: string }> = {
  estimate: { text: 'est.', cls: 'bg-white/10 text-slate-200' },
  pack: { text: 'pack', cls: 'bg-cyan-800/60 text-cyan-100' },
  label: { text: 'label', cls: 'bg-cyan-800/60 text-cyan-100' },
  user: { text: 'you', cls: 'bg-violet-700/60 text-violet-100' },
};

function DirArrow({ dir }: { dir?: 'left' | 'right' | 'top' | 'bottom' | null }) {
  const rot = dir === 'left' ? 'rotate-180' : dir === 'top' ? '-rotate-90' : dir === 'bottom' ? 'rotate-90' : '';
  return (
    <svg className={`w-3 h-3 shrink-0 ${rot}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h13M13 6l6 6-6 6" />
    </svg>
  );
}

export function LiveCompareCompareTable({
  open,
  items,
  basis,
  targets,
  selectedItemId,
  expandedItemId,
  onToggleBasis,
  onSelectOrToggleExpand,
  onStepWeight,
  onEditNutrient,
  onResetItem,
  onScanLabel,
  onLookCloser,
  onNameUnclear,
  labels,
}: {
  open: boolean;
  items: CompareColumnItem[];
  basis: NutritionBasis;
  targets: Per100Values;
  selectedItemId: string | null;
  expandedItemId: string | null;
  onToggleBasis: () => void;
  onSelectOrToggleExpand: (item: CompareColumnItem) => void;
  onStepWeight: (itemId: string, dir: -1 | 1) => void;
  onEditNutrient: (itemId: string, key: NutrientKey, value: number) => void;
  onResetItem: (itemId: string) => void;
  onScanLabel: (itemId: string) => void;
  onLookCloser: (itemId: string) => void;
  onNameUnclear: (itemId: string, name: string) => void;
  labels: {
    per100: string;
    total: string;
    switchBasis: string;
    calories: string;
    saturatedFat: string;
    salt: string;
    weight: string;
    unclearItem: string;
    notRecognisedYet: string;
    notInView: string;
    scanLabel: string;
    lookCloser: string;
    nameIt: string;
    whatIsIt: string;
    reset: string;
    lessWeight: string;
    moreWeight: string;
    toggleNutrientNames: string;
  };
}) {
  const [showNames, setShowNames] = useState<boolean>(() => {
    try {
      return typeof window !== 'undefined' && window.localStorage?.getItem('lc_v10_show_names') === '1';
    } catch {
      return false;
    }
  });
  const [editing, setEditing] = useState<{ itemId: string; key: NutrientKey } | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [namingItemId, setNamingItemId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [kbOffsetPx, setKbOffsetPx] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const colRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return;
    const vv = window.visualViewport;
    const onResize = () => {
      const diff = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKbOffsetPx(diff > 80 ? diff : 0);
      if (expandedItemId && colRefs.current[expandedItemId]) {
        colRefs.current[expandedItemId]?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
      }
    };
    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', onResize);
    return () => {
      vv.removeEventListener('resize', onResize);
      vv.removeEventListener('scroll', onResize);
    };
  }, [expandedItemId]);

  useEffect(() => {
    if (expandedItemId && colRefs.current[expandedItemId]) {
      colRefs.current[expandedItemId]?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
  }, [expandedItemId]);

  const toggleNames = () => {
    setShowNames((prev) => {
      const next = !prev;
      try { window.localStorage?.setItem('lc_v10_show_names', next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  };

  if (!open) return null;

  const hasDrinks = items.some((it) => !it.unclear && it.nutrition.form === 'drink');
  const hasSolids = items.some((it) => !it.unclear && it.nutrition.form !== 'drink');
  const per100ToggleLabel = hasDrinks && !hasSolids ? 'per 100 ml' : (hasDrinks && hasSolids ? 'per 100 g/ml' : labels.per100);
  const inViewIdentified = items.filter((it) => it.inView && !it.unclear);
  const inViewUnclear = items.filter((it) => it.inView && it.unclear);
  const outOfView = items.filter((it) => !it.inView);
  const hasExpanded = expandedItemId !== null;

  const nutrientNameMap: Record<NutrientKey, string> = {
    calories: labels.calories,
    saturatedFat: labels.saturatedFat,
    salt: labels.salt,
  };

  const commitEdit = (itemId: string, key: NutrientKey, currentVal: number | null) => {
    const parsed = parseFloat(editDraft);
    setEditing(null);
    if (Number.isFinite(parsed) && parsed >= 0 && (currentVal === null || Math.abs(parsed - currentVal) > 1e-6)) {
      onEditNutrient(itemId, key, parsed);
    }
  };

  const renderColumn = (it: CompareColumnItem) => {
    const ex = it.itemId === expandedItemId;
    const isSel = it.itemId === selectedItemId;
    const borderHex = V10_COLOR_HEX[it.color] || V10_COLOR_HEX.unknown;
    const edited = !it.unclear && hasAnyNonEstimateSource(it.nutrition);
    const srcInfo = SRC_LABEL_MAP[it.nutrition.source.weightG] || SRC_LABEL_MAP.estimate;
    const weightUnit = getPortionUnit(it.nutrition.form);
        const weightText = `${it.nutrition.source.weightG === 'estimate' ? '~' : ''}${it.nutrition.weightG} ${weightUnit}`;

    return (
      <div
        key={it.itemId}
        ref={(el) => { colRefs.current[it.itemId] = el; }}
        data-testid={`live-compare-col-${it.itemId}`}
        data-expanded={ex ? 'true' : 'false'}
        data-unclear={it.unclear ? 'true' : 'false'}
        data-in-view={it.inView ? 'true' : 'false'}
        style={{
          flexBasis: ex ? 'min(272px, calc(100vw - 74px))' : '104px',
          borderTopColor: borderHex,
        }}
        onClick={() => onSelectOrToggleExpand(it)}
        className={`shrink-0 flex flex-col border-t-[3px] border-r border-r-white/10 cursor-pointer transition-[flex-basis,background-color] duration-200 motion-reduce:transition-none ${
          isSel ? 'bg-white/10' : 'bg-transparent'
        }`}
      >
        <div className="h-[54px] px-2 pt-1.5 overflow-hidden">
          <div className="flex items-start justify-between gap-1">
            <div className={`flex-1 min-w-0 text-[12px] font-semibold text-white leading-[15px] ${ex ? 'line-clamp-3' : 'line-clamp-2'}`}>
              {it.unclear ? labels.unclearItem : it.label}
              {!it.unclear && basis === 'per100' && hasDrinks && hasSolids && (
                <span className="ml-1 text-[10px] font-medium text-slate-300">
                  {it.nutrition.form === 'drink' ? '100 ml' : '100 g'}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label={ex ? `Collapse ${it.label}` : `Expand ${it.label}`}
              aria-expanded={ex}
              onClick={(e) => {
                e.stopPropagation();
                onSelectOrToggleExpand(it);
              }}
              className="shrink-0 -mt-1 -mr-1 w-7 h-7 flex items-center justify-center text-slate-300"
            >
              {ex ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          </div>
          {!it.inView && it.distanceLabel && (
            <span className="mt-0.5 inline-flex items-center gap-0.5 rounded bg-emerald-950/90 text-emerald-200 px-1.5 py-0.5 text-[12px] font-semibold whitespace-nowrap leading-none">
              <DirArrow dir={it.distanceDirection} />
              {it.distanceLabel}
            </span>
          )}
        </div>

        {NUTRIENT_KEYS.map((key) => {
          if (it.unclear) {
            return (
              <div key={key} className="h-[32px] px-2 flex items-center gap-1.5 border-t border-white/10">
                <LiveCompareFillIcon nutrient={key} unclear size={16} />
                <div className="h-3.5 flex-1 rounded bg-white/15 animate-pulse motion-reduce:animate-none" />
              </div>
            );
          }
          const val = computeDisplayedValue(it.nutrition, key, basis);
          const pct = computeNutrientPct(it.nutrition, key, basis, targets);
          const lv = computeNutrientLevel(pct);
          const src = it.nutrition.source[key];
          const prev = it.previousValues?.[key];
          const changed = typeof prev === 'number' && val !== null && prev !== val;
          const isEditingThis = ex && editing?.itemId === it.itemId && editing?.key === key;
          return (
            <div
              key={key}
              className={`h-[32px] px-2 flex items-center gap-1.5 border-t border-white/10 text-[13.5px] font-bold whitespace-nowrap ${
                lv === 'red' ? 'text-rose-300' : 'text-white'
              } ${changed ? 'text-cyan-200' : ''}`}
            >
              <LiveCompareFillIcon nutrient={key} pct={pct} size={16} />
              {isEditingThis ? (
                <input
                  type="number"
                  inputMode="decimal"
                  step="any"
                  autoFocus
                  data-testid={`live-compare-edit-input-${key}`}
                  value={editDraft}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitEdit(it.itemId, key, val);
                    if (e.key === 'Escape') setEditing(null);
                  }}
                  onBlur={() => commitEdit(it.itemId, key, val)}
                  aria-label={nutrientNameMap[key]}
                  className="w-16 rounded-md bg-slate-800 border border-violet-400 px-1.5 py-0.5 text-[13px] font-bold text-white text-right outline-none"
                />
              ) : (
                <button
                  type="button"
                  data-testid={`live-compare-val-${it.itemId}-${key}`}
                  disabled={!ex}
                  onClick={(e) => {
                    if (!ex) return;
                    e.stopPropagation();
                    setEditDraft(val !== null ? String(val) : '0');
                    setEditing({ itemId: it.itemId, key });
                  }}
                  className={`inline-flex items-center gap-0.5 text-left tabular-nums ${
                    ex ? 'border-b border-dotted border-white/45 min-h-[28px]' : ''
                  }`}
                >
                  {changed && <s className="text-[12px] opacity-55 mr-0.5 font-normal">{prev}</s>}
                  {val ?? '—'}
                  {key !== 'calories' && <span className="text-[12px] opacity-75 font-semibold">g</span>}
                  {src === 'user' && <span className="inline-block w-1.5 h-1.5 rounded-full bg-violet-400 ml-0.5 -mt-2" aria-label="edited" />}
                  {src === 'label' && <span className="inline-block w-1.5 h-1.5 rounded-full bg-cyan-400 ml-0.5 -mt-2" aria-label="from label" />}
                </button>
              )}
              {ex && <span className={`ml-auto text-[12px] font-semibold tabular-nums ${lv === 'red' ? 'text-rose-300' : 'text-slate-300'}`}>{Math.round(pct)}%</span>}
            </div>
          );
        })}

        {hasExpanded && (
          <>
            {ex && it.unclear ? (
              <>
                <div className="h-[44px] px-2 flex items-center border-t border-white/10" onClick={(e) => e.stopPropagation()}>
                  {namingItemId === it.itemId ? (
                    <input
                      type="text"
                      autoFocus
                      data-testid={`live-compare-name-input-${it.itemId}`}
                      placeholder={labels.whatIsIt}
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const v = nameDraft.trim();
                          setNamingItemId(null);
                          setNameDraft('');
                          if (v) onNameUnclear(it.itemId, v);
                        }
                        if (e.key === 'Escape') setNamingItemId(null);
                      }}
                      onBlur={() => setNamingItemId(null)}
                      aria-label={labels.nameIt}
                      className="w-full rounded-lg bg-slate-800 border border-violet-400 px-2 py-1.5 text-[13px] text-white outline-none"
                    />
                  ) : (
                    <span className="text-[12px] text-slate-300">{labels.notRecognisedYet}</span>
                  )}
                </div>
                <div className="h-[48px] px-1.5 flex items-center gap-1.5 border-t border-white/10" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    data-testid={`live-compare-look-closer-${it.itemId}`}
                    onClick={() => onLookCloser(it.itemId)}
                    className="flex-1 min-h-[44px] rounded-lg bg-slate-200 text-slate-950 text-[12px] font-bold inline-flex items-center justify-center gap-1 px-2"
                  >
                    <Search className="w-3.5 h-3.5" />
                    {labels.lookCloser}
                  </button>
                  <button
                    type="button"
                    data-testid={`live-compare-name-it-${it.itemId}`}
                    onClick={() => { setNamingItemId(it.itemId); setNameDraft(''); }}
                    className="min-h-[44px] rounded-lg bg-white/12 text-white text-[12px] font-semibold px-2.5"
                  >
                    {labels.nameIt}
                  </button>
                </div>
              </>
            ) : ex ? (
              <>
                <div className="h-[44px] px-1.5 flex items-center justify-between gap-1 border-t border-white/10" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    data-testid={`live-compare-weight-minus-${it.itemId}`}
                    aria-label={labels.lessWeight}
                    onClick={() => onStepWeight(it.itemId, -1)}
                    className="w-11 h-11 rounded-full bg-white/12 text-white text-[18px] font-bold flex items-center justify-center shrink-0"
                  >
                    −
                  </button>
                  <div className="flex flex-col items-center leading-tight min-w-0">
                    <span className={`text-[13px] font-bold text-white tabular-nums ${it.nutrition.source.weightG === 'estimate' ? 'italic' : ''}`} data-testid={`live-compare-weight-${it.itemId}`}>
                      {weightText}
                    </span>
                    <span className={`rounded px-1.5 py-0.5 text-[12px] font-semibold leading-none ${srcInfo.cls}`}>
                      {srcInfo.text}
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid={`live-compare-weight-plus-${it.itemId}`}
                    aria-label={labels.moreWeight}
                    onClick={() => onStepWeight(it.itemId, 1)}
                    className="w-11 h-11 rounded-full bg-white/12 text-white text-[18px] font-bold flex items-center justify-center shrink-0"
                  >
                    +
                  </button>
                </div>
                <div className="h-[48px] px-1.5 flex items-center gap-1.5 border-t border-white/10" onClick={(e) => e.stopPropagation()}>
                  {it.inView ? (
                    <>
                      <button
                        type="button"
                        data-testid={`live-compare-scan-label-${it.itemId}`}
                        onClick={() => onScanLabel(it.itemId)}
                        style={{ background: borderHex }}
                        className="flex-1 min-h-[44px] rounded-lg text-slate-950 text-[12px] font-bold inline-flex items-center justify-center gap-1 px-2 whitespace-nowrap"
                      >
                        <Camera className="w-3.5 h-3.5 shrink-0" />
                        {labels.scanLabel}
                      </button>
                      <button
                        type="button"
                        data-testid={`live-compare-look-closer-${it.itemId}`}
                        onClick={() => onLookCloser(it.itemId)}
                        className="min-h-[44px] rounded-lg bg-white/12 text-white text-[12px] font-semibold inline-flex items-center justify-center gap-1 px-2 whitespace-nowrap"
                      >
                        <Search className="w-3.5 h-3.5 shrink-0" />
                        {labels.lookCloser}
                      </button>
                    </>
                  ) : (
                    <span className="flex-1 text-[12px] text-slate-300 font-semibold px-1">{labels.notInView}</span>
                  )}
                  {edited && (
                    <button
                      type="button"
                      data-testid={`live-compare-reset-${it.itemId}`}
                      aria-label={labels.reset}
                      onClick={() => onResetItem(it.itemId)}
                      className="w-11 h-11 rounded-lg border border-white/25 text-slate-200 flex items-center justify-center shrink-0"
                    >
                      <RotateCcw className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="h-[44px] border-t border-white/10" />
                <div className="h-[48px] border-t border-white/10" />
              </>
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="live-compare-v10-table"
      data-basis={basis}
      style={kbOffsetPx > 0 ? { marginBottom: `${Math.min(kbOffsetPx, 320)}px` } : undefined}
      className="flex w-full border-b border-white/10 overflow-hidden bg-slate-950/60"
    >
      {/* Left icon / toggle column */}
      <button
        type="button"
        data-testid="live-compare-icon-column"
        aria-label={labels.toggleNutrientNames}
        onClick={toggleNames}
        className={`shrink-0 flex flex-col text-left border-r border-white/15 bg-white/5 transition-[width] duration-200 motion-reduce:transition-none ${
          showNames ? 'w-[104px]' : 'w-[76px]'
        }`}
      >
        <div className="h-[52px] flex items-end px-1 pb-1">
          <span
            role="button"
            tabIndex={0}
            data-testid="live-compare-table-basis-toggle"
            aria-label={labels.switchBasis}
            onClick={(e) => {
              e.stopPropagation();
              onToggleBasis();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                onToggleBasis();
              }
            }}
            className="min-h-[44px] min-w-[64px] px-2 rounded-full border border-white/40 bg-white/10 text-white text-[12px] font-bold inline-flex items-center justify-center gap-1 whitespace-nowrap"
          >
            {basis === 'per100' ? per100ToggleLabel : labels.total}
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 4v16M8 4L4.5 7.5M8 4l3.5 3.5M16 20V4M16 20l-3.5-3.5M16 20l3.5-3.5" />
            </svg>
          </span>
        </div>
        {NUTRIENT_KEYS.map((key) => (
          <div key={key} className="h-[32px] px-2 flex items-center gap-1.5 border-t border-white/10 text-[12px] text-slate-200 whitespace-nowrap overflow-hidden">
            <LiveCompareFillIcon nutrient={key} outlineOnly size={15} />
            {showNames && <span>{nutrientNameMap[key]}</span>}
          </div>
        ))}
        {hasExpanded && (
          <>
            <div className="h-[44px] px-2 flex items-center gap-1.5 border-t border-white/10 text-[12px] text-slate-200 whitespace-nowrap overflow-hidden">
              <LiveCompareWeightIcon size={15} />
              {showNames && <span>{labels.weight}</span>}
            </div>
            <div className="h-[48px] border-t border-white/10" />
          </>
        )}
      </button>

      {/* Scrollable item columns */}
      <div ref={scrollRef} className="flex-1 flex overflow-x-auto overscroll-x-contain">
        {inViewIdentified.map(renderColumn)}
        {inViewUnclear.map(renderColumn)}
        {outOfView.length > 0 && (
          <div
            data-testid="live-compare-outofview-divider"
            className="shrink-0 w-[14px]"
            style={{ background: 'repeating-linear-gradient(135deg, rgba(255,255,255,0.12) 0 4px, transparent 4px 8px)' }}
          />
        )}
        {outOfView.map(renderColumn)}
      </div>
    </div>
  );
}
