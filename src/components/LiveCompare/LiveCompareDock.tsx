import React from 'react';
import { ChevronDown, ChevronUp, Mic, SlidersHorizontal, X } from 'lucide-react';
import { V10_COLOR_HEX } from './liveCompareCanvas';
import type { NutritionColorLevel } from '../../liveCompare/nutritionModel';
import { LiveCompareAgentActivity, type LiveCompareAgentActivityLabels } from './LiveCompareAgentActivity';
import type { AgentActivitySnapshot } from '../../liveCompare/agentActivityModel';

export interface DockMessagePickCandidate {
  itemId: string;
  label: string;
  color: NutritionColorLevel;
  closest?: boolean;
}

export interface DockMessageState {
  kind: 'idle' | 'scanning' | 'guidance' | 'voice' | 'label_reading' | 'label_applied' | 'label_ask' | 'reconnecting' | 'ok' | 'info';
  text: string;
  subText?: string;
  accentLabel?: string;
  speaker?: 'you' | 'agent';
  targetChip?: { label: string; color: NutritionColorLevel } | null;
  canCancel?: boolean;
  onCancel?: () => void;
  canUndo?: boolean;
  onUndo?: () => void;
  pickCandidates?: DockMessagePickCandidate[];
  onPickCandidate?: (itemId: string) => void;
  direction?: 'left' | 'right' | 'top' | 'bottom' | null;
}

export function LiveCompareDock({
  compareOpen,
  foundCount,
  outOfViewCount,
  voiceLive,
  message,
  showAgentActivity = true,
  agentActivitySnapshot,
  agentActivityExpanded = false,
  onToggleAgentActivityExpanded,
  children,
  onToggleCompare,
  onToggleMic,
  onOpenSettings,
  onCloseOrFold,
  labels,
}: {
  compareOpen: boolean;
  foundCount: number;
  outOfViewCount: number;
  voiceLive: boolean;
  message: DockMessageState | null;
  showAgentActivity?: boolean;
  agentActivitySnapshot?: AgentActivitySnapshot | null;
  agentActivityExpanded?: boolean;
  onToggleAgentActivityExpanded?: () => void;
  children?: React.ReactNode;
  onToggleCompare: () => void;
  onToggleMic: () => void;
  onOpenSettings: () => void;
  onCloseOrFold: () => void;
  labels: {
    scanning: string;
    foundCount: string;
    outOfViewCount: string;
    talkToAgent: string;
    settings: string;
    close: string;
    foldCompare: string;
    undo: string;
    cancel: string;
    closestValues: string;
    agentActivity: LiveCompareAgentActivityLabels;
  };
}) {
  // #998 PR 5: agent activity line replaces passive status messages (no timer patch).
  // Only interactive prompts (pick chips, undo, cancel, live voice, off-screen guidance) remain visible above it.
  const hasInteractiveMessage = !!message && (
    (message.pickCandidates?.length ?? 0) > 0
    || Boolean(message.canUndo && message.onUndo)
    || Boolean(message.canCancel && message.onCancel)
    || message.kind === 'voice'
    || message.kind === 'guidance'
  );
  const usingActivityLine = Boolean(showAgentActivity && agentActivitySnapshot && onToggleAgentActivityExpanded);
  const showMsg = !!message && message.kind !== 'idle'
    && (message.text.length > 0 || (message.pickCandidates?.length ?? 0) > 0)
    && (!usingActivityLine || hasInteractiveMessage);
  const isGo = message?.kind === 'guidance';
  const isSpin = message?.kind === 'scanning' || message?.kind === 'label_reading';
  const isVoice = message?.kind === 'voice';

  return (
    <div
      data-testid="live-compare-v10-dock"
      data-compare-open={compareOpen ? 'true' : 'false'}
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      className="fixed inset-x-0 bottom-0 z-[10] flex flex-col justify-end bg-slate-950/88 backdrop-blur-lg border-t border-white/10"
    >
      {children}

      {showMsg && message && (
        <div
          role="status"
          aria-live="polite"
          data-testid="live-compare-message-line"
          data-msg-kind={message.kind}
          className={`flex flex-wrap items-center gap-2 min-h-[42px] px-3.5 py-2 text-[13px] leading-snug border-b border-white/10 ${
            isGo ? 'bg-emerald-900/65 text-emerald-100' : 'text-slate-200'
          }`}
        >
          {isSpin && (
            <span className="w-3.5 h-3.5 rounded-full border-2 border-white/25 border-t-sky-300 animate-spin motion-reduce:animate-none shrink-0" aria-hidden="true" />
          )}
          {isVoice && (
            <span className="flex items-center gap-0.5 h-4 shrink-0" aria-hidden="true">
              <span className="w-[3px] h-2 rounded bg-violet-400 animate-pulse motion-reduce:animate-none" />
              <span className="w-[3px] h-4 rounded bg-violet-400 animate-pulse motion-reduce:animate-none" />
              <span className="w-[3px] h-3 rounded bg-violet-400 animate-pulse motion-reduce:animate-none" />
              <span className="w-[3px] h-2 rounded bg-violet-400 animate-pulse motion-reduce:animate-none" />
            </span>
          )}
          {message.kind === 'ok' || message.kind === 'label_applied' ? (
            <span className="text-emerald-400 font-extrabold shrink-0" aria-hidden="true">✓</span>
          ) : null}
          {isGo && (
            <svg
              className={`w-4 h-4 shrink-0 ${
                message.direction === 'left' ? 'rotate-180' : message.direction === 'top' ? '-rotate-90' : message.direction === 'bottom' ? 'rotate-90' : ''
              }`}
              viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
            >
              <path d="M5 12h13M13 6l6 6-6 6" />
            </svg>
          )}
          {message.targetChip && (
            <span
              data-testid="live-compare-pinned-target"
              style={{ borderColor: V10_COLOR_HEX[message.targetChip.color] }}
              className="inline-flex items-center gap-1.5 rounded-full border-[1.5px] bg-white/10 px-2.5 py-0.5 text-[12px] font-semibold text-white shrink-0"
            >
              <span className="w-2 h-2 rounded-full" style={{ background: V10_COLOR_HEX[message.targetChip.color] }} />
              {message.targetChip.label}
            </span>
          )}
          <span className="min-w-0 flex-1">
            {message.accentLabel && <strong className="font-bold text-white mr-1">{message.accentLabel}</strong>}
            {message.text}
            {message.subText && <span className="text-slate-300 ml-1">{message.subText}</span>}
          </span>
          {message.canUndo && message.onUndo && (
            <button
              type="button"
              data-testid="live-compare-undo-btn"
              onClick={message.onUndo}
              className="min-h-[44px] px-3 text-[13px] font-bold text-cyan-200 hover:text-cyan-100 shrink-0"
            >
              {labels.undo}
            </button>
          )}
          {message.canCancel && message.onCancel && (
            <button
              type="button"
              data-testid="live-compare-cancel-btn"
              aria-label={labels.cancel}
              onClick={message.onCancel}
              className="w-11 h-11 flex items-center justify-center text-slate-300 hover:text-white shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          {message.pickCandidates && message.pickCandidates.length > 0 && (
            <div className="w-full flex flex-wrap gap-1.5 pt-1" data-testid="live-compare-label-pick-chips">
              {message.pickCandidates.slice(0, 3).map((cand, idx) => (
                <button
                  key={cand.itemId}
                  type="button"
                  data-testid={`live-compare-label-pick-${cand.itemId}`}
                  onClick={() => message.onPickCandidate?.(cand.itemId)}
                  style={{ borderColor: V10_COLOR_HEX[cand.color] }}
                  className="min-h-[44px] inline-flex items-center gap-1.5 rounded-full border-[1.5px] bg-white/10 px-3 py-1 text-[12.5px] font-semibold text-white"
                >
                  <span className="w-2 h-2 rounded-full" style={{ background: V10_COLOR_HEX[cand.color] }} />
                  <span>{cand.label}</span>
                  {(cand.closest || idx === 0) && (
                    <em className="not-italic text-[12px] font-bold text-cyan-200">{labels.closestValues}</em>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {usingActivityLine && agentActivitySnapshot && onToggleAgentActivityExpanded && (
        <LiveCompareAgentActivity
          snapshot={agentActivitySnapshot}
          expanded={agentActivityExpanded}
          onToggleExpanded={onToggleAgentActivityExpanded}
          labels={labels.agentActivity}
        />
      )}

      {/* Full-width bottom control bar */}
      <div className="flex items-center gap-1.5 h-[60px] px-2 pl-4">
        <button
          type="button"
          data-testid="live-compare-status-toggle"
          onClick={onToggleCompare}
          aria-expanded={compareOpen}
          className="flex-1 min-w-0 min-h-[44px] flex items-center gap-2 text-left text-[14.5px] text-slate-100 whitespace-nowrap overflow-hidden"
        >
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              foundCount > 0 ? 'bg-emerald-400 animate-pulse motion-reduce:animate-none' : 'bg-sky-300 animate-pulse motion-reduce:animate-none'
            }`}
            aria-hidden="true"
          />
          {foundCount > 0 ? (
            <span className="truncate">
              <strong className="font-bold">{labels.foundCount.replace('{n}', String(foundCount))}</strong>
              {outOfViewCount > 0 && (
                <span className="text-slate-300 ml-1">· {labels.outOfViewCount.replace('{m}', String(outOfViewCount))}</span>
              )}
            </span>
          ) : (
            <strong className="font-bold">{labels.scanning}</strong>
          )}
          {foundCount > 0 && !compareOpen && <ChevronUp className="w-4 h-4 text-slate-300 shrink-0" />}
        </button>

        <button
          type="button"
          data-testid="live-compare-mic-btn"
          aria-label={labels.talkToAgent}
          aria-pressed={voiceLive}
          onClick={onToggleMic}
          className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition-colors ${
            voiceLive ? 'bg-violet-600 text-white' : 'bg-white/10 text-white hover:bg-white/20'
          }`}
        >
          <Mic className="w-5 h-5" />
        </button>

        <button
          type="button"
          data-testid="live-compare-settings-btn"
          aria-label={labels.settings}
          onClick={onOpenSettings}
          className="w-11 h-11 rounded-full bg-white/10 text-white hover:bg-white/20 flex items-center justify-center shrink-0"
        >
          <SlidersHorizontal className="w-5 h-5" />
        </button>

        <button
          type="button"
          data-testid="live-compare-close-or-fold"
          aria-label={compareOpen ? labels.foldCompare : labels.close}
          onClick={onCloseOrFold}
          className="w-11 h-11 rounded-full bg-white/10 text-white hover:bg-white/20 flex items-center justify-center shrink-0"
        >
          {compareOpen ? <ChevronDown className="w-5 h-5" /> : <X className="w-5 h-5" />}
        </button>
      </div>
    </div>
  );
}
