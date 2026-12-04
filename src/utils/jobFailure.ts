/**
 * Bare internal codes that a writer can store in `error` and that are NOT a
 * reason a human can read. `BackendJobSync`'s stuck-job watchdog stores exactly
 * `'timeout'`; rendering it verbatim put `⚠️ timeout` on the card (found in a
 * live DOM check 2026-12-04, after the unit sensors passed — they only proved
 * the card had a body, not that the body was human).
 */
const BARE_ERROR_TOKENS = ['timeout', 'timed_out', 'aborted', 'cancelled', 'canceled', 'unknown', 'error'];

function isBareErrorToken(s: string): boolean {
  return BARE_ERROR_TOKENS.includes(s.trim().toLowerCase());
}

/** Turn worker/Gemini abort strings into a line a human can act on. */
export function humanizeJobFailure(raw: string | null | undefined, modelHint?: string | null): string {
  const s = String(raw || '').trim();
  const model = modelHint || (s.match(/gemini-[a-z0-9.-]+/i) || [])[0] || 'this model';

  if (isBareErrorToken(s)) {
    if (/abort|cancel/i.test(s)) return 'The analysis was stopped before it finished. Please retry.';
    return 'The analysis hit a server timeout before it finished. Please retry — if it keeps happening, switch model.';
  }

  if (/429|RESOURCE_EXHAUSTED|quota exceeded|quota cooldown/i.test(s)) {
    return `Gemini free-tier quota on ${model} (15 requests/min). Wait the retry-after, or switch to Gemini 3.1 Flash Lite (separate bucket). Not a bad photo.`;
  }
  if (/stream stalled|no response from analysis engine|produced no tokens/i.test(s)) {
    return `Vision Scout went silent for 90s on ${model} after the prompt was sent. Gemini often hangs like this when the free-tier bucket is exhausted or the model is overloaded — not a bad photo. Switch to Gemini 3.1 Flash Lite and retry.`;
  }
  if (/timed out after 180s|timed out after 150/i.test(s)) {
    return `The meal job hit the 180s wall before Scout finished. Usually quota/overload, not your photos. Switch model and retry.`;
  }
  if (/503|UNAVAILABLE|high demand/i.test(s)) {
    return `Gemini ${model} is overloaded. Wait a moment or switch to Gemini 3.1 Flash Lite.`;
  }
  if (/Vision Scout Corrupted/i.test(s)) {
    return 'Analysis failed.';
  }
  // F1: raw Vision Scout failures must never render API JSON, status codes,
  // or key-validity text (e.g. 400 "API key not valid"). Normalize to a
  // modality-neutral meal message (fixes text meals told to "re-upload" an
  // image they never sent).
  if (/Vision Scout Failed/i.test(s)) {
    return "Couldn't analyze this meal. Please try again.";
  }
  // F1: raw fetch/protocol failures must never render bodies or codes.
  if (/Request failed|Server returned|Details:|\bAPI key\b|api key not valid/i.test(s) || (/\b[45]\d\d\b/.test(s) && /[\{\}]/i.test(s))) {
    return 'Analysis failed. Please try again.';
  }
  const out = s || 'Analysis failed.';
  return /Vision Scout Corrupted/i.test(out) ? 'Analysis failed.' : out;
}

/** Status placeholders that are not a failure reason — never echo them as one. */
const STATUS_PLACEHOLDERS = ['Analyzing on server...', 'Analyzing your meal...', 'Analysis complete'];

/**
 * The ONE owner of "why did this job fail".
 *
 * `job.error` is not always an object: `BackendJobSync`'s stuck-job watchdog
 * writes the bare string `'timeout'` (AnalyzeFailed), so `job.error?.message`
 * is undefined for those rows. The reason is then still present in
 * `statusMessage`, `result.message`/`text`, or the persisted error bubble.
 * Both the chat card and the preview card read this, so they cannot disagree
 * (the chat used to render a title with no body while History showed the reason).
 */
export function jobFailureReason(job: any, lastMessageContent?: string | null): string {
  const err = job?.error;
  const errRaw =
    typeof err === 'string' ? err : (typeof err?.message === 'string' ? err.message : '');
  // A bare code ('timeout') is a fallback, never a headline: if the server also
  // stored a human sentence, that one wins. Live DOM check found the token
  // rendered as the reason even though a readable status was present.
  const errText = isBareErrorToken(errRaw) ? '' : errRaw;
  const bareToken = isBareErrorToken(errRaw) ? errRaw : '';
  const statusText = typeof job?.statusMessage === 'string' ? job.statusMessage : '';
  const usableStatus = STATUS_PLACEHOLDERS.includes(statusText.trim()) ? '' : statusText;
  const resultText =
    (typeof job?.result?.message === 'string' && job.result.message) ||
    (typeof job?.result?.error === 'string' && job.result.error) ||
    (typeof job?.result?.text === 'string' && job.result.text) ||
    '';
  const cleanText =
    (typeof job?.result?.clean_result?.message === 'string' && job.result.clean_result.message) ||
    (typeof (job as any)?.clean_result?.message === 'string' && (job as any).clean_result.message) ||
    '';
  const bubbleText = typeof lastMessageContent === 'string' ? lastMessageContent : '';
  const raw = errText || usableStatus || resultText || cleanText || bareToken || bubbleText;
  const humanized = humanizeJobFailure(raw).trim();
  // Return '' when the only thing available is the generic sentence. Inventing
  // new English copy here would need four i18n packs; callers show their own
  // translated title instead, and the card is still not a title-with-no-body
  // because a real reason (the case users reported) always survives above.
  return humanized && !/^analysis failed\.?$/i.test(humanized) ? humanized : '';
}
