import React, { useId } from 'react';
import type { DriverNutrientKey } from '../../liveCompare/nutritionModel';
import { computeIconFillRatio, computeNutrientLevel } from '../../liveCompare/nutritionModel';

const ICON_PATH: Record<DriverNutrientKey, string> = {
  addedSugar: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12L4 7.5',
  transFat: 'M12 3l9 16H3L12 3zM12 9v4.5M12 16.2h.01',
  carbohydrates: 'M12 3c2 2 2 5 0 7-2-2-2-5 0-7zM12 10c2 2 2 5 0 7-2-2-2-5 0-7zM7 13c2 0 4 2 5 5-3 0-5-2-5-5zM17 13c-2 0-4 2-5 5 3 0 5-2 5-5z',
  potassium: 'M12 2v6M9 5h6M12 8a7 7 0 1 0 0 14 7 7 0 0 0 0-14z',
  clinical: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5v5.5M12 16.2h.01',
  calories: 'M12 2.5c0 0 6 5 6 11a6 6 0 0 1-12 0c0-2.4 1.3-4.3 1.3-4.3S8.6 12 10.7 12C10.7 7.5 12 2.5 12 2.5z',
  saturatedFat: 'M12 2.5S5.5 10 5.5 14.5a6.5 6.5 0 0 0 13 0C18.5 10 12 2.5 12 2.5z',
  salt: 'M7.6 7.6C7.6 4.6 9.6 2.6 12 2.6s4.4 2 4.4 5zM7 8.6h10a.8.8 0 0 1 .8.8v1.4a.8.8 0 0 1-.8.8H7a.8.8 0 0 1-.8-.8V9.4a.8.8 0 0 1 .8-.8zM7.6 12.6h8.8l.7 7.6a1.3 1.3 0 0 1-1.3 1.4H8.2a1.3 1.3 0 0 1-1.3-1.4z',
};

const LEVEL_HEX = {
  low: '#34d399',
  amber: '#fbbf24',
  red: '#f87171',
} as const;

export function LiveCompareFillIcon({
  nutrient,
  pct,
  unclear = false,
  outlineOnly = false,
  size = 17,
}: {
  nutrient: DriverNutrientKey;
  pct?: number;
  unclear?: boolean;
  outlineOnly?: boolean;
  size?: number;
}) {
  const reactId = useId();
  const clipId = `lcf_${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const showFill = !unclear && !outlineOnly && typeof pct === 'number' && Number.isFinite(pct);
  const ratio = showFill ? computeIconFillRatio(pct!) : 0;
  const fh = ratio * 19.5;
  const y = 21.8 - fh;
  const fillHex = showFill ? LEVEL_HEX[computeNutrientLevel(pct!)] : '#cbd5e1';

  return (
    <svg
      className="inline-block shrink-0 align-middle"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-testid={`live-compare-fill-icon-${nutrient}`}
      data-fill-ratio={ratio.toFixed(2)}
    >
      {showFill && (
        <>
          <defs>
            <clipPath id={clipId}>
              <rect x="0" y={y} width="24" height={fh} />
            </clipPath>
          </defs>
          <path d={ICON_PATH[nutrient]} clipPath={`url(#${clipId})`} fill={fillHex} />
        </>
      )}
      <path
        d={ICON_PATH[nutrient]}
        fill="none"
        stroke="rgba(255,255,255,0.65)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {nutrient === 'salt' && (
        <>
          <circle cx="10.2" cy="5.4" r=".75" fill="rgba(11,16,32,0.85)" />
          <circle cx="12" cy="4.5" r=".75" fill="rgba(11,16,32,0.85)" />
          <circle cx="13.8" cy="5.4" r=".75" fill="rgba(11,16,32,0.85)" />
          <circle cx="12" cy="6.4" r=".75" fill="rgba(11,16,32,0.85)" />
        </>
      )}
    </svg>
  );
}

export function LiveCompareWeightIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      className="inline-block shrink-0 align-middle"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="rgba(255,255,255,0.75)"
      strokeWidth="1.7"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 9h14l1.5 11h-17z" />
      <circle cx="12" cy="5.5" r="2.5" />
    </svg>
  );
}
