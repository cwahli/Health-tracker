import React, { useEffect, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import {
  formatCostUsd,
  formatDurationMs,
  formatTokens,
  type AgentActivitySnapshot,
  type AgentCallState,
} from '../../liveCompare/agentActivityModel';

const STATE_BADGE: Record<AgentCallState, string> = {
  running: 'bg-sky-500/25 text-sky-200 border-sky-400/40',
  ok: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/40',
  loop_guarded: 'bg-amber-500/25 text-amber-200 border-amber-400/40',
  timeout: 'bg-red-500/25 text-red-200 border-red-400/40',
  aborted: 'bg-slate-600/35 text-slate-300 border-slate-400/40',
  error: 'bg-red-500/25 text-red-200 border-red-400/40',
};

export function resolveActivityCompareToggle(args: {
  action: 'toggle_activity' | 'open_compare' | 'toggle_compare';
  activityExpanded: boolean;
  compareOpen: boolean;
  hasItems?: boolean;
}): { activityExpanded: boolean; compareOpen: boolean; collapseCompareDetails: boolean } {
  if (args.action === 'toggle_activity') {
    const nextActivity = !args.activityExpanded;
    return {
      activityExpanded: nextActivity,
      compareOpen: nextActivity ? false : args.compareOpen,
      collapseCompareDetails: nextActivity,
    };
  }
  if (args.action === 'open_compare') {
    return {
      activityExpanded: false,
      compareOpen: true,
      collapseCompareDetails: false,
    };
  }
  if (args.compareOpen) {
    return {
      activityExpanded: args.activityExpanded,
      compareOpen: false,
      collapseCompareDetails: true,
    };
  }
  if (args.hasItems) {
    return {
      activityExpanded: false,
      compareOpen: true,
      collapseCompareDetails: false,
    };
  }
  return {
    activityExpanded: args.activityExpanded,
    compareOpen: false,
    collapseCompareDetails: false,
  };
}

export interface LiveCompareAgentActivityLabels {
  active: string;
  idle: string;
  total: string;
  timeouts: string;
  expandPanel: string;
  collapsePanel: string;
  tracker: string;
  tracked: string;
  untracked: string;
  keyframes: string;
  relocks: string;
  calls: string;
  tokens: string;
  cost: string;
  trigger: string;
  provider: string;
  state: string;
  ttft: string;
  time: string;
  noCallsYet: string;
}

export function LiveCompareAgentActivity({
  snapshot,
  expanded,
  onToggleExpanded,
  labels,
}: {
  snapshot: AgentActivitySnapshot;
  expanded: boolean;
  onToggleExpanded: () => void;
  labels: LiveCompareAgentActivityLabels;
}) {
  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    if (snapshot.activeAgents <= 0) return;
    const id = window.setInterval(() => setTickNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [snapshot.activeAgents]);

  const liveElapsedMs = snapshot.activeAgents > 0
    ? Math.max(
        snapshot.activeElapsedMs,
        ...snapshot.calls
          .filter((c) => c.state === 'running')
          .map((c) => Math.max(0, tickNow - c.startedAtMs)),
      )
    : 0;

  const { totals, tracker } = snapshot;
  const collapsedStateLabel = snapshot.activeAgents > 0
    ? `${snapshot.activeAgents} ${labels.active}`
    : (totals.timeoutCount > 0 ? `${totals.timeoutCount} ${labels.timeouts}` : labels.idle);
  const collapsedTimeLabel = snapshot.activeAgents > 0
    ? `${formatDurationMs(liveElapsedMs)} · ${formatDurationMs(totals.totalCallMs)}`
    : formatDurationMs(totals.totalCallMs);

  return (
    <div
      data-testid="live-compare-agent-activity"
      className="border-b border-white/10 bg-slate-950/92 text-slate-100"
    >
      {expanded && (
        <div
          data-testid="live-compare-agent-activity-panel"
          className="max-h-[44vh] overflow-y-auto overflow-x-hidden px-3 pt-2.5 pb-2 border-b border-white/10 text-[12px]"
        >
          <div
            data-testid="live-compare-agent-activity-totals"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-2 pb-2 border-b border-white/10 text-slate-200"
          >
            <span><strong className="text-white">{totals.callCount}</strong> {labels.calls}</span>
            <span><strong className="text-sky-300">{totals.activeCount}</strong> {labels.active}</span>
            <span><strong className={totals.timeoutCount > 0 ? 'text-red-300' : 'text-white'}>{totals.timeoutCount}</strong> {labels.timeouts}</span>
            <span>{labels.total}: <strong className="text-white">{formatDurationMs(totals.totalCallMs)}</strong></span>
            <span>{labels.tokens}: <strong className="text-white">{totals.totalInputTokens}+{totals.totalCachedTokens}c/{totals.totalOutputTokens}</strong></span>
            <span>{labels.cost}: <strong data-testid="live-compare-agent-activity-total-cost" className="text-emerald-300">{formatCostUsd(totals.totalCostUsd)}</strong></span>
          </div>

          <div
            data-testid="live-compare-agent-activity-tracker"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-2 text-slate-300"
          >
            <span className="font-semibold text-white">{labels.tracker}:</span>
            <span className={tracker.tracked ? 'text-emerald-300 font-semibold' : 'text-amber-300'}>
              {tracker.tracked ? labels.tracked : labels.untracked}
              {tracker.keyframeId ? ` (${tracker.keyframeId})` : ''}
            </span>
            <span>{labels.keyframes}: <strong className="text-white">{tracker.keyframeCount}</strong></span>
            <span>FPS: <strong className="text-white">{tracker.fps !== null ? tracker.fps : '—'}</strong></span>
            <span>{labels.relocks}: <strong className="text-emerald-300">{tracker.acceptedRelocks}</strong>/<strong className="text-slate-200">{tracker.rejectedRelocks}</strong></span>
          </div>

          {snapshot.calls.length === 0 ? (
            <div className="py-2 text-slate-400">{labels.noCallsYet}</div>
          ) : (
            <div
              data-testid="live-compare-agent-activity-rows"
              className="flex flex-col divide-y divide-white/10"
            >
              {snapshot.calls.map((c) => {
                const durMs = c.state === 'running' ? Math.max(0, tickNow - c.startedAtMs) : c.totalMs;
                return (
                  <div
                    key={c.callId}
                    data-testid={`live-compare-agent-call-${c.callId}`}
                    className="py-1.5 min-w-0"
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="font-mono text-[11px] text-white truncate min-w-0">
                        {c.role}{c.region && c.region !== c.role ? `:${c.region}` : ''}
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0">
                        <span className={`inline-block rounded px-1.5 py-0.5 border text-[10px] font-semibold leading-none ${STATE_BADGE[c.state] || STATE_BADGE.ok}`}>
                          {c.state}
                        </span>
                        <span className="font-mono text-[11px] text-white tabular-nums">
                          {formatDurationMs(durMs)}
                        </span>
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 min-w-0 mt-0.5 text-[10.5px]">
                      <span className="text-slate-300 truncate min-w-0">
                        {c.triggerReason} · <span className="text-cyan-200">{c.provider}</span>
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0 font-mono tabular-nums text-slate-200">
                        <span>{labels.ttft} {formatDurationMs(c.ttftMs)}</span>
                        <span className="text-slate-500">·</span>
                        <span>{formatTokens(c.usage)}</span>
                        <span className="text-slate-500">·</span>
                        <span className="text-emerald-300">{formatCostUsd(c.usage?.costUsd)}</span>
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div
        role="status"
        aria-live="polite"
        data-testid="live-compare-agent-activity-line"
        className="flex items-center gap-2 min-h-[40px] pl-3.5 pr-1.5 py-1 text-[12px] leading-tight overflow-hidden"
      >
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${
            snapshot.activeAgents > 0
              ? 'bg-sky-400 animate-pulse motion-reduce:animate-none'
              : (totals.timeoutCount > 0 ? 'bg-amber-400' : 'bg-emerald-400')
          }`}
          aria-hidden="true"
        />
        <span
          data-testid="live-compare-agent-activity-state"
          className={`font-semibold shrink-0 whitespace-nowrap ${
            snapshot.activeAgents > 0
              ? 'text-sky-200'
              : (totals.timeoutCount > 0 ? 'text-amber-300' : 'text-white')
          }`}
        >
          {collapsedStateLabel}
        </span>
        <span className="text-slate-500 shrink-0">·</span>
        <span
          data-testid="live-compare-agent-activity-time"
          className="font-mono text-slate-200 shrink-0 whitespace-nowrap tabular-nums"
        >
          {collapsedTimeLabel}
        </span>
        <span className="text-slate-400 truncate min-w-0 flex-1">
          {snapshot.activeAgents > 0 || totals.callCount > 0 ? snapshot.currentTask : ''}
        </span>
        <button
          type="button"
          data-testid="live-compare-agent-activity-toggle"
          aria-label={expanded ? labels.collapsePanel : labels.expandPanel}
          aria-expanded={expanded}
          onClick={onToggleExpanded}
          className="w-11 h-9 rounded-lg flex items-center justify-center bg-white/10 hover:bg-white/20 text-white shrink-0"
        >
          {expanded ? <Minus className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
        </button>
      </div>
    </div>
  );
}
