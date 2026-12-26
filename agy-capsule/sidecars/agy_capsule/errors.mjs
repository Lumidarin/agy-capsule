// "500ms", "36.1s", "5 minutes" or "1m30s"; a bare number is in seconds.
const WAIT = /\b(?:retry\s+in|retry-after|wait)\s*[:=]?\s*((?:(?:\d*\.)?\d+\s*(?:milliseconds?|ms|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])\s*)+|(?:\d*\.)?\d+\b)/i;
function waitSeconds(wait) {
  if (!wait) return null;
  let seconds = 0;
  for (const [, amount, unit = 's'] of wait[1].matchAll(/([\d.]+)\s*(ms|milli|h|m|s)?/gi)) {
    seconds += Number(amount) * { ms: 0.001, milli: 0.001, h: 3600, m: 60, s: 1 }[unit.toLowerCase()];
  }
  return Number.isFinite(seconds) ? Number(seconds.toFixed(2)) : null;
}

// Classify the latest reported model-request error, never inferred from quota %.
export function classifyRequestError(value = '') {
  const raw = String(value || '').trim();
  const diagnostic = raw.replace(/https?:\/\/[^\s"'<>]+/g, '<API>').replace(/[\r\n\t]+/g, ' ').slice(0, 400);
  // A delay such as "retry in 503 ms" is not an HTTP status.
  const wait = raw.match(WAIT);
  const text = wait ? raw.replace(wait[0], ' ') : raw;
  const result = (kind, retryAfterSec = null) => ({ kind, diagnostic, retryAfterSec });
  if (!text) return result('none');
  // Go context.Canceled (client aborted the stream) is always caller-side; deadlines are matched below.
  if (/\bcontext cancel(?:ed|led)\b|user cancel(?:led|ed)|cancel(?:led|ed) by user|request was aborted|AbortError/i.test(text)) return result('canceled');
  if (/\b(?:deadline[ _]exceeded|(?:idle|request|connect(?:ion)?|i\/o) timeout|timed out|ETIMEDOUT|TimeoutError)\b/i.test(text)) return result('request_timeout');
  if (/input token count(?:\s*\([^)]*\)|\s+[\d,]+)?\s+exceeds|context\s*(?:window|length|tokens?|limit|size|capacity)?.{0,35}(?:exceed|too long)|maximum context length|prompt exceeds maximum context length|prompt (?:is )?too long|max_tokens exceeded/i.test(text)) return result('context_overflow');
  if (/UNAUTHENTICATED|PERMISSION_DENIED|\b401\b|\b403\b|invalid api key|credentials expired|permission denied/i.test(text)) return result('auth_error');
  if (/UNAVAILABLE|\b50[234]\b|server overloaded|high demand|Bad Gateway|Service Unavailable/i.test(text)) return result('service_unavailable');
  if (/\bEOF\b|ECONNRESET|ECONNREFUSED|ENOTFOUND|connection reset|connection refused|socket hang up|fetch failed|NetworkError/i.test(text)) return result('network_error');
  if (/quota\s*(?:exceeded|reached|limit|exhausted)|out\s+of\s+quota|exhausted.*(?:capacity|quota)|resource_exhausted.*(?:quota|capacity|billing)|free\s+tier\s+quota|daily\s+quota|weekly\s+quota/i.test(text)) return result('quota_exhausted');
  if (/rate\s*limit|too\s+many\s+requests|\b429\b|RateLimitError|RESOURCE_EXHAUSTED.*rate/i.test(text)) {
    return result('rate_limited', waitSeconds(wait));
  }
  return result('unknown');
}
