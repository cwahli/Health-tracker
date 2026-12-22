/**
 * Minimal isolated draft-handoff reader for the Live Compare -> Photo Compare /
 * Full Analysis handoff.
 *
 * The handoff creates a `food_compare` draft job whose `inputSnapshot` carries
 * `handoffSource: 'live-compare'`, the composer text and the frozen frame.
 * This hook resolves that draft into a tiny hydration payload without touching
 * LogChat submit / loadJobMessages / src/jobs.
 */
import { useEffect, useMemo, useState } from 'react';
import { JobStore } from '../jobs/JobStore';
import { ImageStore } from '../jobs/ImageStore';

export interface LiveCompareDraftHandoff {
  jobId: string;
  text: string;
  photoUrl: string | null;
  itemLabel?: string;
}

type GetJob = (id: string) => any;

export function readLiveCompareDraftHandoff(
  jobId: string | null | undefined,
  getJob: GetJob = (id) => JobStore.getJob(id),
): LiveCompareDraftHandoff | null {
  if (!jobId) return null;
  let job: any = null;
  try {
    job = getJob(jobId);
  } catch {
    job = null;
  }
  if (!job || job.status !== 'draft') return null;
  const snap = job.inputSnapshot;
  if (!snap || typeof snap !== 'object' || snap.handoffSource !== 'live-compare') return null;
  const text = typeof snap.text === 'string' ? snap.text.trim() : '';
  const photoUrl = typeof job.photoUrl === 'string' && job.photoUrl.startsWith('data:image/')
    ? job.photoUrl
    : null;
  if (!text && !photoUrl) return null;
  return {
    jobId,
    text,
    photoUrl,
    ...(typeof snap.itemLabel === 'string' && snap.itemLabel.trim()
      ? { itemLabel: snap.itemLabel.trim() }
      : {}),
  };
}

export function initialDraftHandoffInput(handoff: LiveCompareDraftHandoff | null | undefined): string {
  return handoff && typeof handoff.text === 'string' ? handoff.text : '';
}

export function initialDraftHandoffImages(handoff: LiveCompareDraftHandoff | null | undefined): string[] {
  return handoff && handoff.photoUrl ? [handoff.photoUrl] : [];
}

export function useLiveCompareDraftHandoff(
  jobId: string | null | undefined,
): LiveCompareDraftHandoff | null {
  const direct = useMemo(() => readLiveCompareDraftHandoff(jobId), [jobId]);
  const [asyncPhoto, setAsyncPhoto] = useState<{ jobId: string; url: string } | null>(null);
  const needsPhoto = !!direct && !direct.photoUrl && !!direct.jobId;
  const directJobId = direct?.jobId || null;

  useEffect(() => {
    if (!needsPhoto || !directJobId) return;
    let cancelled = false;
    void ImageStore.getImages(directJobId)
      .then((images) => {
        if (cancelled) return;
        const first = images.find(
          (img): img is string => typeof img === 'string' && img.startsWith('data:image/'),
        );
        if (first) setAsyncPhoto({ jobId: directJobId, url: first });
      })
      .catch(() => { /* ImageStore unavailable: draft text still hydrates. */ });
    return () => { cancelled = true; };
  }, [needsPhoto, directJobId]);

  if (!direct) return null;
  if (direct.photoUrl) return direct;
  if (asyncPhoto && asyncPhoto.jobId === direct.jobId) {
    return { ...direct, photoUrl: asyncPhoto.url };
  }
  return direct;
}
