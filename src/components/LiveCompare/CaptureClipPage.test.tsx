import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import CaptureClipPage from './CaptureClipPage';
import { en } from '../../utils/translations/en';
import { id } from '../../utils/translations/id';

describe('CaptureClipPage', () => {
  it('renders the optional rear-camera capture utility in English', () => {
    const html = renderToStaticMarkup(<CaptureClipPage language="en" />);
    expect(html).toContain('data-testid="live-compare-capture-page"');
    expect(html).toContain(en.liveCaptureTitle);
    expect(html).toContain(en.liveCaptureStart);
    expect(html).toContain(en.liveCaptureHint);
    expect(html).toContain('<video');
  });

  it('uses translated Indonesian copy rather than hardcoded English chrome', () => {
    const html = renderToStaticMarkup(<CaptureClipPage language="id" />);
    expect(html).toContain(id.liveCaptureTitle);
    expect(html).toContain(id.liveCaptureStart);
    expect(html).not.toContain(en.liveCaptureTitle);
  });
});
