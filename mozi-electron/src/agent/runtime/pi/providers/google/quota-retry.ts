import { setTimeout as sleep } from 'node:timers/promises';

const INPUT_TPM = 'GenerateContentPaidTierInputTokensPerModelPerMinute';
const TYPE = 'type.googleapis.com/google.rpc.';
const MAX_WAIT_MS = 60_000;
const MAX_ERROR_BYTES = 64 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Accept Google's object and the one JSON-encoded error envelope used by gateways. */
export function googleQuotaDelayMs(body: unknown): number | undefined {
  let error = record(record(body)?.error);
  if (!error || error.code !== 429) return;
  if (!Array.isArray(error.details) && typeof error.message === 'string') {
    try { error = record(record(JSON.parse(error.message))?.error); } catch { return; }
  }
  if (error?.code !== 429 || error.status !== 'RESOURCE_EXHAUSTED' || !Array.isArray(error.details)) return;
  const failures = error.details.filter(d => record(d)?.['@type'] === TYPE + 'QuotaFailure');
  // Don't retry mixed quotas (e.g. a minute quota and a daily limit together).
  if (!failures.length || !failures.every(d => Array.isArray(d.violations) && d.violations.length &&
    d.violations.every((v: unknown) => record(v)?.quotaId === INPUT_TPM))) return;
  const duration = error.details.find(d => record(d)?.['@type'] === TYPE + 'RetryInfo')?.retryDelay;
  const match = typeof duration === 'string' && /^(\d{1,12})(?:\.(\d{1,9}))?s$/.exec(duration);
  if (!match) return;
  return Number(match[1]) * 1000 + Math.ceil(Number((match[2] ?? '').padEnd(9, '0')) / 1_000_000);
}

async function delayFromBody(response: Response): Promise<number | undefined> {
  if (Number(response.headers.get('content-length')) > MAX_ERROR_BYTES) return;
  const reader = response.clone().body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ERROR_BYTES) return;
      chunks.push(value);
    }
    return googleQuotaDelayMs(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch { return; } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Scoped to one model invocation. Never replay one-shot bodies or an opened success stream. */
export function quotaRetryFetch(fetchFn: typeof fetch, callSignal?: AbortSignal, maxDelayMs = MAX_WAIT_MS): typeof fetch {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    if (response.status !== 429 || init?.method !== 'POST' || typeof init.body !== 'string' ||
      (typeof input !== 'string' && !(input instanceof URL))) return response;
    const delay = await delayFromBody(response);
    if (delay === undefined) return response;
    // Never retry earlier than a stricter server header, or truncate the server's wait to our cap.
    const after = response.headers.get('retry-after');
    const headerMs = after === null ? 0 : /^\d+(?:\.\d+)?$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    const wait = Math.ceil(Math.max(delay, Number.isFinite(headerMs) ? headerMs : 0, Number(response.headers.get('retry-after-ms')) || 0));
    if (wait > Math.min(MAX_WAIT_MS, maxDelayMs > 0 ? maxDelayMs : MAX_WAIT_MS)) return response;
    const signals = [callSignal, init.signal].filter((s): s is AbortSignal => !!s);
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    await response.body?.cancel();
    await sleep(wait, undefined, { signal });
    signal?.throwIfAborted();
    return fetchFn(input, { ...init, signal });
  };
}
