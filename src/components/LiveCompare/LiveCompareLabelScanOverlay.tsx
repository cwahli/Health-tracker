import React from 'react';

export function LiveCompareLabelScanOverlay({
  mode,
  labelBoxNorm,
  tipText,
  badgeText,
}: {
  mode: 'off' | 'targeted' | 'free';
  labelBoxNorm?: [number, number, number, number] | null;
  tipText: string;
  badgeText: string;
}) {
  if (mode === 'off') return null;

  if (mode === 'free') {
    const [ymin, xmin, ymax, xmax] = labelBoxNorm || [180, 180, 620, 820];
    return (
      <div className="pointer-events-none absolute inset-0 z-[8]" data-testid="live-compare-free-label-overlay">
        <div
          style={{
            top: `${ymin / 10}%`,
            left: `${xmin / 10}%`,
            height: `${Math.max(12, (ymax - ymin) / 10)}%`,
            width: `${Math.max(20, (xmax - xmin) / 10)}%`,
          }}
          className="absolute rounded-[14px] border-2 border-cyan-400 bg-cyan-400/10"
        >
          <span className="absolute left-2 -top-3.5 rounded-md bg-cyan-400 text-teal-950 px-2 py-0.5 text-[12px] font-bold whitespace-nowrap">
            {badgeText}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none absolute inset-0 z-[8]" data-testid="live-compare-label-scan-overlay">
      <div className="absolute inset-x-0 top-14 text-center text-[14px] font-semibold text-white drop-shadow px-4">
        {tipText}
      </div>
      <div
        className="absolute left-1/2 top-[44%] -translate-x-1/2 -translate-y-1/2 w-[72%] max-w-[290px] h-[44%] max-h-[340px] rounded-[18px]"
        style={{ boxShadow: '0 0 0 2000px rgba(0,0,0,0.55)' }}
      >
        <svg className="absolute -inset-1 w-[calc(100%+8px)] h-[calc(100%+8px)] overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <path
            d="M 1 16 L 1 6 Q 1 1 6 1 L 16 1 M 84 1 L 94 1 Q 99 1 99 6 L 99 16 M 99 84 L 99 94 Q 99 99 94 99 L 84 99 M 16 99 L 6 99 Q 1 99 1 94 L 1 84"
            fill="none"
            stroke="#fff"
            strokeWidth="2.5"
            strokeLinecap="round"
            className="animate-pulse motion-reduce:animate-none"
          />
        </svg>
      </div>
    </div>
  );
}
