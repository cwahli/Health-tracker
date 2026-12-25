import React from 'react';

export function LiveCompareLookCloserHighlight({
  rectPx,
}: {
  rectPx: { left: number; top: number; width: number; height: number } | null;
}) {
  if (!rectPx) return null;
  return (
    <div
      data-testid="live-compare-look-closer-highlight"
      style={{
        left: `${rectPx.left}px`,
        top: `${rectPx.top}px`,
        width: `${rectPx.width}px`,
        height: `${rectPx.height}px`,
        boxShadow: '0 0 0 2000px rgba(0,0,0,0.28)',
      }}
      className="pointer-events-none absolute z-[5] rounded-[20px] border-2 border-dashed border-sky-300 bg-sky-300/12"
    >
      <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-10 h-10 rounded-full border-2 border-white/80 animate-ping motion-reduce:animate-none" />
    </div>
  );
}
