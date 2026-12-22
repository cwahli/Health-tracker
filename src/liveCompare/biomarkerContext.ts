/**
 * Contract #934 — derive the at-risk biomarker list for Live Compare scans.
 *
 * AppShell owns the raw biomarker value map (`{ ldl: 4.5, vitamin_d: 12 }`),
 * while the scan API expects `biomarkersNeedingImprovement` strings. Keeping
 * the derivation pure prevents raw maps from being sent as arrays.
 */
import {
  biomarkerDefinitions,
  getBiomarkerStatus,
  getBiomarkerStatusLabel,
  isBiomarkerApproved,
  isBiomarkerValueImprobable,
} from '../utils/biomarkers.js';
import { toYYYYMMDD } from '../utils/dateUtils.js';

export interface AtRiskBiomarker {
  key: string;
  name: string;
  value: any;
  status: string;
  normalRange: string;
  unit: string;
}

export function deriveOutOfRangeBiomarkers(
  biomarkers: Record<string, any> | null | undefined,
  profile: any,
  activeHistory?: Array<{ date?: string; biomarkers?: Record<string, any> }>,
): AtRiskBiomarker[] {
  const list: AtRiskBiomarker[] = [];
  const allKeys = new Set<string>();
  Object.keys(biomarkers || {}).forEach((key) => allKeys.add(key));
  (activeHistory || []).forEach((entry) => {
    Object.keys(entry?.biomarkers || {}).forEach((key) => allKeys.add(key));
  });

  Array.from(allKeys).forEach((key) => {
    const def = biomarkerDefinitions.find((d) => d.key === key);
    const customDef = profile?.customBiomarkers?.[key];
    if (!def && !customDef) return;
    if (!isBiomarkerApproved(key, profile, activeHistory)) return;

    let val = biomarkers?.[key];
    const historyLogs = activeHistory
      ? activeHistory.filter((h) => h.biomarkers && h.biomarkers[key] !== undefined)
      : [];
    if (historyLogs.length > 0) {
      const sortedLogs = [...historyLogs].sort((a, b) =>
        toYYYYMMDD(b.date).localeCompare(toYYYYMMDD(a.date)),
      );
      val = sortedLogs[0].biomarkers![key];
    }

    const normalRange = customDef?.normalRange || def?.normalRange || '';
    const unit = customDef?.unit || def?.unit || '';
    const name = customDef?.name || def?.name || key;
    const status = getBiomarkerStatus(key, val, normalRange, customDef || def, profile);
    const isImprobable = isBiomarkerValueImprobable(key, val, normalRange);
    const statusLabel = getBiomarkerStatusLabel(key, status, customDef, val, profile).toLowerCase();
    const isOptimallyLabeled =
      statusLabel.includes('optimal') ||
      statusLabel === 'normal' ||
      statusLabel === 'remission / healthy';
    if (status === 'flagged' || isImprobable) return;
    if ((status === 'high' || status === 'low' || status === 'critical') && !isOptimallyLabeled) {
      list.push({ key, name, value: val, status, normalRange, unit });
    }
  });

  return list;
}

/** Format at-risk biomarkers exactly like LogChat's scan submissions. */
export function toBiomarkersNeedingImprovement(list: AtRiskBiomarker[]): string[] {
  return (Array.isArray(list) ? list : [])
    .filter((b) => b && b.status !== 'flagged')
    .map((b) => `${b.name} is ${b.status} (${b.value} ${b.unit})`.trim());
}

/** Normalize a raw map or an already-formed array for the scan payload. */
export function buildBiomarkersNeedingImprovementPayload(
  biomarkers: any,
  profile: any,
  history?: any[],
): string[] | Array<{ name: string; direction?: string }> | null {
  if (Array.isArray(biomarkers)) return biomarkers.length > 0 ? biomarkers : null;
  const lines = toBiomarkersNeedingImprovement(
    deriveOutOfRangeBiomarkers(biomarkers, profile, history),
  );
  return lines.length > 0 ? lines : null;
}
