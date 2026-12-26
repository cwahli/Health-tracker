import React from 'react';
import { X } from 'lucide-react';

export function LiveCompareSettingsSheet({
  open,
  foodModel,
  voiceModel,
  showAgentActivity = true,
  onToggleShowAgentActivity,
  onClose,
  onRescan,
  onFreeze,
  onPhotoCompare,
  labels,
}: {
  open: boolean;
  foodModel: string;
  voiceModel: string;
  showAgentActivity?: boolean;
  onToggleShowAgentActivity?: () => void;
  onClose: () => void;
  onRescan: () => void;
  onFreeze: () => void;
  onPhotoCompare: () => void;
  labels: {
    title: string;
    close: string;
    rescan: string;
    freezeAndCompare: string;
    photoCompare: string;
    showAgentActivity: string;
    modelsInUse: string;
    foodDetection: string;
    voiceAgent: string;
  };
}) {
  if (!open) return null;
  return (
    <div className="absolute inset-0 z-[20]" data-testid="live-compare-settings-sheet">
      <button
        type="button"
        aria-label={labels.close}
        onClick={onClose}
        className="absolute inset-0 bg-black/55 w-full h-full cursor-default"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={labels.title}
        style={{ paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}
        className="absolute inset-x-0 bottom-0 rounded-t-[20px] bg-slate-900 text-white px-4 pt-4 border-t border-white/10 shadow-2xl"
      >
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-[16px] font-bold">{labels.title}</h2>
          <button
            type="button"
            data-testid="live-compare-settings-close"
            aria-label={labels.close}
            onClick={onClose}
            className="w-11 h-11 rounded-full flex items-center justify-center bg-white/10 hover:bg-white/20"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="grid grid-cols-3 gap-2 mb-4">
          <button
            type="button"
            data-testid="live-compare-settings-rescan"
            onClick={() => { onClose(); onRescan(); }}
            className="min-h-[48px] rounded-xl bg-slate-800 hover:bg-slate-700 px-2 py-2.5 text-[13px] font-semibold"
          >
            {labels.rescan}
          </button>
          <button
            type="button"
            data-testid="live-compare-settings-freeze"
            onClick={() => { onClose(); onFreeze(); }}
            className="min-h-[48px] rounded-xl bg-emerald-400 hover:bg-emerald-300 text-emerald-950 px-2 py-2.5 text-[13px] font-bold"
          >
            {labels.freezeAndCompare}
          </button>
          <button
            type="button"
            data-testid="live-compare-settings-photo"
            onClick={() => { onClose(); onPhotoCompare(); }}
            className="min-h-[48px] rounded-xl bg-slate-800 hover:bg-slate-700 px-2 py-2.5 text-[13px] font-semibold"
          >
            {labels.photoCompare}
          </button>
        </div>

        {onToggleShowAgentActivity && (
          <div className="flex items-center justify-between py-2.5 mb-2 border-b border-slate-800 text-[14px]">
            <span>{labels.showAgentActivity}</span>
            <button
              type="button"
              role="switch"
              aria-checked={showAgentActivity}
              data-testid="live-compare-settings-agent-activity"
              onClick={onToggleShowAgentActivity}
              className={`relative w-11 h-6 rounded-full transition-colors ${showAgentActivity ? 'bg-emerald-500' : 'bg-slate-700'}`}
            >
              <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform ${showAgentActivity ? 'translate-x-5' : 'translate-x-0'}`} />
            </button>
          </div>
        )}

        <h3 className="text-[12px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
          {labels.modelsInUse}
        </h3>
        <div className="divide-y divide-slate-800 text-[14px]">
          <div className="flex items-center justify-between py-2.5 gap-2">
            <span className="shrink-0">{labels.foodDetection}</span>
            <code data-testid="live-compare-settings-food-model" className="text-[12px] bg-slate-800 text-cyan-200 rounded-md px-2 py-1 whitespace-nowrap max-w-[68%] overflow-hidden text-ellipsis">
              {foodModel || '—'}
            </code>
          </div>
          <div className="flex items-center justify-between py-2.5 gap-2">
            <span className="shrink-0">{labels.voiceAgent}</span>
            <code data-testid="live-compare-settings-voice-model" className="text-[12px] bg-slate-800 text-cyan-200 rounded-md px-2 py-1 whitespace-nowrap max-w-[68%] overflow-hidden text-ellipsis">
              {voiceModel || '—'}
            </code>
          </div>
        </div>
      </div>
    </div>
  );
}
