import { describe, it, expect } from 'vitest';
import {
  buildBiomarkersNeedingImprovementPayload,
  deriveOutOfRangeBiomarkers,
  toBiomarkersNeedingImprovement,
} from './biomarkerContext';

describe('Live Compare biomarker context', () => {
  it('derives at-risk strings from the raw AppShell biomarker value map', () => {
    const list = deriveOutOfRangeBiomarkers(
      { ldl: 4.5, hdl: 1.2, vitamin_d: 12 },
      { language: 'en' },
      [],
    );
    const keys = list.map((b) => b.key);
    expect(keys).toContain('ldl');
    expect(keys).toContain('vitamin_d');
    expect(keys).not.toContain('hdl');

    const lines = toBiomarkersNeedingImprovement(list);
    expect(lines.join(' ')).toMatch(/LDL-C is high/);
    expect(lines.join(' ')).toMatch(/Vitamin D \(25-OH\) is low/);
  });

  it('returns null for an empty raw map and passes through an explicit array', () => {
    expect(buildBiomarkersNeedingImprovementPayload({}, {}, [])).toBeNull();
    expect(
      buildBiomarkersNeedingImprovementPayload(
        { vitamin_d: 12 },
        { language: 'en' },
        [],
      ),
    ).toEqual([expect.stringMatching(/^Vitamin D \(25-OH\) is low/)]);
    expect(
      buildBiomarkersNeedingImprovementPayload(['LDL-C is high (4.5 mmol/L)'], {}, []),
    ).toEqual(['LDL-C is high (4.5 mmol/L)']);
    expect(buildBiomarkersNeedingImprovementPayload([], {}, [])).toBeNull();
  });
});
