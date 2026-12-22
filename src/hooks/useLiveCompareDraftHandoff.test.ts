import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  readLiveCompareDraftHandoff,
  initialDraftHandoffImages,
  initialDraftHandoffInput,
} from './useLiveCompareDraftHandoff';

const PHOTO = 'data:image/jpeg;base64,FROZEN_FRAME';

function draftJob(overrides: Record<string, any> = {}) {
  return {
    id: 'job_live_1',
    kind: 'food_compare',
    status: 'draft',
    photoUrl: PHOTO,
    inputSnapshot: {
      text: 'Compare this item in the photo: Soto Ayam / Chicken Soup',
      imageRefs: [],
      hasImage: true,
      itemLabel: 'Soto Ayam / Chicken Soup',
      handoffSource: 'live-compare',
    },
    ...overrides,
  };
}

describe('Live Compare draft handoff hydration', () => {
  it('resolves both composer text and frozen photo from a live-compare draft', () => {
    const handoff = readLiveCompareDraftHandoff('job_live_1', () => draftJob());
    expect(handoff).not.toBeNull();
    expect(handoff!.jobId).toBe('job_live_1');
    expect(handoff!.text).toBe('Compare this item in the photo: Soto Ayam / Chicken Soup');
    expect(handoff!.photoUrl).toBe(PHOTO);
    expect(handoff!.itemLabel).toBe('Soto Ayam / Chicken Soup');

    // Values used to seed the Food LogChat composer (#food-chat-input) and
    // selectedImages thumbnail in one place.
    expect(initialDraftHandoffInput(handoff)).toBe(handoff!.text);
    expect(initialDraftHandoffImages(handoff)).toEqual([PHOTO]);
  });

  it('ignores non-live-compare drafts and non-draft jobs', () => {
    expect(readLiveCompareDraftHandoff('job_other', () => draftJob({
      inputSnapshot: { text: 'Other', handoffSource: 'front-desk' },
    }))).toBeNull();
    expect(readLiveCompareDraftHandoff('job_running', () => draftJob({ status: 'running' }))).toBeNull();
    expect(readLiveCompareDraftHandoff('', () => draftJob())).toBeNull();
    expect(readLiveCompareDraftHandoff('missing', () => undefined)).toBeNull();
    expect(initialDraftHandoffInput(null)).toBe('');
    expect(initialDraftHandoffImages(null)).toEqual([]);
  });

  it('keeps text hydration when the frozen frame has no data URL', () => {
    const handoff = readLiveCompareDraftHandoff('job_text', () => draftJob({ photoUrl: undefined }));
    expect(handoff).toMatchObject({
      jobId: 'job_text',
      text: 'Compare this item in the photo: Soto Ayam / Chicken Soup',
      photoUrl: null,
    });
    expect(initialDraftHandoffInput(handoff)).toContain('Soto Ayam');
    expect(initialDraftHandoffImages(handoff)).toEqual([]);
  });

  it('wires both #food-chat-input and the frozen photo thumbnail in Food LogChat', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../components/LogChat.tsx'),
      'utf8',
    );
    // Composer text state seeded from the live-compare draft and updated on hydration.
    expect(src).toContain('useState(() => initialDraftHandoffInput(draftHandoff))');
    expect(src).toContain('setInputText(draftHandoff.text)');
    // Photo state seeded from the frozen frame and updated on hydration.
    expect(src).toContain('useState<string[]>(() => initialDraftHandoffImages(draftHandoff))');
    expect(src).toContain("draftHandoff.photoUrl");
    // The two hydrated values are the ones actually rendered in the composer.
    const inputIdx = src.indexOf('id="food-chat-input"');
    expect(inputIdx).toBeGreaterThan(0);
    expect(src.slice(inputIdx, inputIdx + 600)).toContain('value={inputText}');
    const thumbIdx = src.indexOf('selectedImages.map((imgSrc, idx)');
    expect(thumbIdx).toBeGreaterThan(0);
    const thumbRegion = src.slice(thumbIdx, thumbIdx + 400);
    expect(thumbRegion).toContain('<img src={imgSrc}');
    expect(thumbRegion).toContain('Preview thumbnail');
  });
});
