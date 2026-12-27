import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  LiveCompareAgentActivity,
  resolveActivityCompareToggle,
  type LiveCompareAgentActivityLabels,
} from './LiveCompareAgentActivity';
import type { AgentActivitySnapshot } from '../../liveCompare/agentActivityModel';

const LABELS: LiveCompareAgentActivityLabels = {
  active: 'active',
  idle: 'idle',
  total: 'total',
  timeouts: 'timeouts',
  expandPanel: 'Show agent activity',
  collapsePanel: 'Hide agent activity',
  tracker: 'Tracker',
  tracked: 'tracked',
  untracked: 'untracked',
  keyframes: 'kf',
  relocks: 'relocks',
  calls: 'calls',
  tokens: 'tokens',
  cost: 'cost',
  trigger: 'Trigger',
  provider: 'Provider',
  state: 'State',
  ttft: 'TTFT',
  time: 'Time',
  noCallsYet: 'No model calls yet',
};

const SNAPSHOT: AgentActivitySnapshot = {
  activeAgents: 1,
  currentTask: 'vision:whole (initial-sharp)',
  activeElapsedMs: 1330,
  calls: [
    {
      callId: 'c1',
      role: 'vision',
      region: 'r1c0',
      triggerReason: 'displaced',
      provider: 'vercel',
      model: 'deepseek-v4.1-flash-1214',
      state: 'ok',
      startedAtMs: 1000,
      finishedAtMs: 2450,
      ttftMs: 620,
      totalMs: 1450,
      usage: {
        inputTokens: 900,
        cachedInputTokens: 256,
        outputTokens: 120,
        reasoningTokens: 0,
        totalTokens: 1276,
        costUsd: 0.000012,
        costSource: 'gateway',
      },
      error: null,
    },
    {
      callId: 'c2',
      role: 'nutrition',
      region: '1 items',
      triggerReason: 'look-closer',
      provider: 'vercel',
      model: 'deepseek-v4.1-flash-1214',
      state: 'running',
      startedAtMs: 2500,
      finishedAtMs: null,
      ttftMs: null,
      totalMs: null,
      usage: null,
      error: null,
    },
  ],
  tracker: {
    tracked: true,
    keyframeId: 'kf_4',
    keyframeCount: 4,
    fps: 35,
    acceptedRelocks: 4,
    rejectedRelocks: 2,
  },
  totals: {
    callCount: 2,
    activeCount: 1,
    okCount: 1,
    timeoutCount: 0,
    errorCount: 0,
    abortedCount: 0,
    totalCallMs: 1450,
    totalInputTokens: 900,
    totalCachedTokens: 256,
    totalOutputTokens: 120,
    totalReasoningTokens: 0,
    totalTokens: 1276,
    totalCostUsd: 0.000012,
    hasGatewayCost: true,
    hasComputedCost: false,
  },
};

describe('LiveCompareAgentActivity (#998 PR D)', () => {
  it('renders two-line call cards with zero table and zero horizontal scroll overflow', () => {
    const html = renderToStaticMarkup(
      <LiveCompareAgentActivity
        snapshot={SNAPSHOT}
        expanded={true}
        onToggleExpanded={() => {}}
        labels={LABELS}
      />,
    );
    expect(html).not.toContain('<table');
    expect(html).not.toContain('overflow-x-auto');
    expect(html).toContain('overflow-x-hidden');
    expect(html).toContain('data-testid="live-compare-agent-call-c1"');
    expect(html).toContain('vision:r1c0');
    expect(html).toContain('displaced');
    expect(html).toContain('TTFT 620ms');
    expect(html).toContain('$0.000012');
  });

  it('keeps state and time shrink-0 and always visible when collapsed', () => {
    const html = renderToStaticMarkup(
      <LiveCompareAgentActivity
        snapshot={SNAPSHOT}
        expanded={false}
        onToggleExpanded={() => {}}
        labels={LABELS}
      />,
    );
    expect(html).toContain('data-testid="live-compare-agent-activity-state"');
    expect(html).toContain('1 active');
    expect(html).toContain('data-testid="live-compare-agent-activity-time"');
    expect(html).toContain('1.45s');
    expect(html).toContain('shrink-0');
    expect(html).toContain('truncate min-w-0 flex-1');
  });

  it('collapses Compare when opening + and collapses + when opening Compare', () => {
    const openPlus = resolveActivityCompareToggle({
      action: 'toggle_activity',
      activityExpanded: false,
      compareOpen: true,
    });
    expect(openPlus).toEqual({
      activityExpanded: true,
      compareOpen: false,
      collapseCompareDetails: true,
    });

    const openCompare = resolveActivityCompareToggle({
      action: 'open_compare',
      activityExpanded: true,
      compareOpen: false,
    });
    expect(openCompare).toEqual({
      activityExpanded: false,
      compareOpen: true,
      collapseCompareDetails: false,
    });

    const toggleCompareOn = resolveActivityCompareToggle({
      action: 'toggle_compare',
      activityExpanded: true,
      compareOpen: false,
      hasItems: true,
    });
    expect(toggleCompareOn.activityExpanded).toBe(false);
    expect(toggleCompareOn.compareOpen).toBe(true);
  });
});
