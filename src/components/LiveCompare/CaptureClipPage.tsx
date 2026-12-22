import React, { useCallback, useEffect, useRef, useState } from 'react';
import { translations } from '../../utils/translations';

/**
 * Contract #934 / M0b #936 — lightweight unstabilised rear-camera clip capture.
 *
 * Optional utility for recording real Android Chrome test clips for the live
 * Compare tracker benchmark. It never uploads anything: the clip stays in a
 * local blob and the user downloads it explicitly. Does not block M0b.
 */

type CaptureState = 'idle' | 'recording' | 'recorded' | 'error';

function pickMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/webm;codecs=vp8',
    'video/webm;codecs=vp9',
    'video/webm',
    'video/mp4',
  ];
  for (const type of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      // ignore unsupported probe
    }
  }
  return '';
}

export interface CaptureClipPageProps {
  language?: string;
  onRecorded?: (blob: Blob, url: string) => void;
}

export default function CaptureClipPage({ language, onRecorded }: CaptureClipPageProps) {
  const t = translations[language || 'en'] || translations.en;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const urlRef = useRef<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const [state, setState] = useState<CaptureState>('idle');
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState('');
  const [clipUrl, setClipUrl] = useState<string | null>(null);
  const [clipSize, setClipSize] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const ok =
      typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof MediaRecorder !== 'undefined';
    setSupported(ok);
  }, []);

  const stopTracks = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearTimer();
      stopTracks();
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, [clearTimer, stopTracks]);

  const startRecording = useCallback(async () => {
    setError('');
    setClipSize(0);
    setElapsedSec(0);
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
      setClipUrl(null);
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      const mimeType = pickMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        clearTimer();
        stopTracks();
        const type = recorder.mimeType || mimeType || 'video/webm';
        const blob = new Blob(chunksRef.current, { type });
        const url = URL.createObjectURL(blob);
        urlRef.current = url;
        setClipUrl(url);
        setClipSize(blob.size);
        setState('recorded');
        onRecorded?.(blob, url);
      };
      recorder.onerror = () => {
        clearTimer();
        stopTracks();
        setError(t.liveCaptureUnsupported || 'Camera recording failed.');
        setState('error');
      };
      recorderRef.current = recorder;
      recorder.start(250);
      setState('recording');
      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => {
        setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
      }, 250);
    } catch (err: any) {
      clearTimer();
      stopTracks();
      const name = String(err?.name || '');
      setError(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? t.liveCapturePermissionDenied || 'Camera permission was denied.'
          : t.liveCaptureUnsupported || 'Camera recording is not supported in this browser.',
      );
      setState('error');
    }
  }, [clearTimer, onRecorded, stopTracks, t]);

  const stopRecording = useCallback(() => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
  }, []);

  const resetCapture = useCallback(() => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    setClipUrl(null);
    setClipSize(0);
    setElapsedSec(0);
    setError('');
    setState('idle');
  }, []);

  return (
    <div
      className="flex flex-col gap-3 p-4 rounded-2xl bg-slate-900 text-white border border-slate-700 max-w-md w-full"
      data-testid="live-compare-capture-page"
    >
      <div>
        <h2 className="text-base font-bold">{t.liveCaptureTitle || 'Live Clip Capture'}</h2>
        <p className="text-xs text-slate-300 mt-1">
          {t.liveCaptureDesc || 'Records an unstabilised rear-camera clip for testing live comparison tracking.'}
        </p>
      </div>

      <div className="relative overflow-hidden rounded-xl bg-black aspect-[9/16] max-h-[64vh]">
        <video
          ref={videoRef}
          className="w-full h-full object-contain"
          muted
          playsInline
          autoPlay
        />
        {state === 'recording' && (
          <span className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-1 rounded-full bg-red-600 text-[11px] font-semibold">
            <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
            {t.liveCaptureRecording || 'Recording…'} {elapsedSec}s
          </span>
        )}
      </div>

      <p className="text-[11px] text-slate-400">
        {t.liveCaptureHint || 'Hold the phone in portrait, pan slowly across the shelf or menu, then pan away and back.'}
      </p>

      {error && (
        <p className="text-xs text-red-400" role="alert">
          {error}
        </p>
      )}

      {!supported && state === 'idle' && (
        <p className="text-xs text-amber-400">
          {t.liveCaptureUnsupported || 'Camera recording is not supported in this browser.'}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {state !== 'recording' && state !== 'recorded' && (
          <button
            type="button"
            onClick={startRecording}
            disabled={!supported}
            className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-sm font-bold"
          >
            {t.liveCaptureStart || 'Start recording'}
          </button>
        )}
        {state === 'recording' && (
          <button
            type="button"
            onClick={stopRecording}
            className="px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-sm font-bold"
          >
            {t.liveCaptureStop || 'Stop recording'}
          </button>
        )}
        {state === 'recorded' && clipUrl && (
          <>
            <a
              href={clipUrl}
              download={`live_compare_clip_${Date.now()}.webm`}
              className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-sm font-bold"
            >
              {t.liveCaptureDownload || 'Download clip'}
            </a>
            <button
              type="button"
              onClick={resetCapture}
              className="px-4 py-2.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-sm font-bold"
            >
              {t.liveCaptureRetake || 'Retake'}
            </button>
            <span className="self-center text-xs text-slate-400">
              {(clipSize / (1024 * 1024)).toFixed(1)} MB
            </span>
          </>
        )}
      </div>
    </div>
  );
}
