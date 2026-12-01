const HEADER_WINDOWS = ['5h', 'weekly', 'monthly'];
const LIMIT_KEYS = new Set([...HEADER_WINDOWS, 'five_hour']);
const MAX_ERROR_BODY = 64 * 1024;

const QUOTA_CODES = new Set([
  'usage_limit_reached',
  'usage_limit_exceeded',
  'insufficient_quota',
  'quota_exhausted',
  'quota_exceeded',
  'insufficient_credits',
  'credits_exhausted',
]);

function parseRemaining(value) {
  if (value == null || value === '') return null;
  const text = typeof value === 'string' ? value.trim().replace(/%$/, '') : value;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

// Absolute timestamps only: seconds, milliseconds, or an ISO/HTTP date. Never a duration.
function parseReset(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') {
    return value >= 1e12 ? value : value >= 1e9 ? value * 1000 : 0;
  }
  const text = String(value).trim();
  const numeric = Number(text);
  if (Number.isFinite(numeric)) {
    return numeric >= 1e12 ? numeric : numeric >= 1e9 ? numeric * 1000 : 0;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function headerReset(headers, at) {
  let until = 0;
  let exhausted = 0;
  let complete = true;
  for (const window of HEADER_WINDOWS) {
    const remaining = parseRemaining(headers.get(`x-ccode-limit-${window}-remaining`));
    if (remaining === null || remaining > 0) continue;
    exhausted += 1;
    const reset = parseReset(headers.get(`x-ccode-limit-${window}-reset`));
    if (reset > at) {
      if (reset > until) until = reset;
    } else {
      complete = false;
    }
  }
  return { until, complete: exhausted > 0 && complete };
}

export function limitWindows(data) {
  if (!data || typeof data !== 'object') return {};
  const tierWindows = data.tiers && typeof data.tiers === 'object' ? data.tiers.free?.windows : undefined;
  const windows = tierWindows && Object.keys(tierWindows).length ? tierWindows : data.windows;
  return windows && typeof windows === 'object' ? windows : {};
}

function limitsReset(data, at) {
  const windows = limitWindows(data);
  let until = 0;
  for (const [name, window] of Object.entries(windows)) {
    if (!LIMIT_KEYS.has(name) || !window || typeof window !== 'object') continue;
    const remaining = parseRemaining(window.remaining);
    if (remaining === null || remaining > 0) continue;
    const reset = parseReset(window.resets_at ?? window.reset_at ?? window.reset ?? window.resetsAt);
    if (reset > at && reset > until) until = reset;
  }
  return until;
}

// Consume one body once, up to `limit` bytes. Overflow is cancelled without waiting on the stream,
// so a body that never closes cannot hold the request. `failed` says the body broke off while it was read.
export async function readBounded(response, limit = MAX_ERROR_BODY) {
  const stream = response.body;
  if (!stream) return { raw: null, json: null, truncated: false, failed: false };
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  let failed = false;
  try {
    while (size <= limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit - size;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          size = limit;
        }
        truncated = true;
        try {
          void reader.cancel().catch(() => {});
        } catch {}
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    failed = true;
    try {
      void reader.cancel().catch(() => {});
    } catch {}
  }
  const raw = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let json = null;
  if (!truncated) {
    try {
      json = JSON.parse(new TextDecoder().decode(raw));
    } catch {}
  }
  return { raw: size ? raw : null, json, truncated, failed };
}

function terminal(response, raw) {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(raw, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isQuotaError(status, data) {
  if (status === 401 || status < 400 || status >= 500) return false;
  const error = data && typeof data === 'object' ? (data.error ?? data) : null;
  if (!error || typeof error !== 'object') return false;
  const code = typeof error.code === 'string' ? error.code.toLowerCase() : '';
  const type = typeof error.type === 'string' ? error.type.toLowerCase() : '';
  if (status === 403 && code !== 'usage_limit_reached' && type !== 'usage_limit_reached') return false;
  return QUOTA_CODES.has(code) || QUOTA_CODES.has(type);
}

function retryAfterReset(response, at) {
  const value = response.headers.get('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds > 0 ? at + seconds * 1000 : 0;
  const date = Date.parse(value);
  return Number.isFinite(date) && date > at ? date : 0;
}

function waitFor(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// `onRejected(key)` is called when CCode answers a request with 401 for that key.
export function createKeyPool({ keys, request, now = Date.now, onRejected }) {
  const cooldowns = new Map();
  const checks = new Map();
  const classifications = new Map();
  const localErrors = new WeakSet();
  const errors = new WeakMap();

  const activeUntil = (key, at) => {
    const cooldown = cooldowns.get(key);
    if (!cooldown) return 0;
    if (cooldown.until <= at) {
      cooldowns.delete(key);
      return 0;
    }
    return cooldown.until;
  };

  const cool = (key, until, at) => {
    if (until > at) cooldowns.set(key, { until: Math.max(cooldowns.get(key)?.until ?? 0, until), checkedAt: at });
  };

  const readLimits = async (key, signal) => {
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error('limits request timed out')), 15_000);
    timer.unref?.();
    try {
      return await waitFor((async () => {
        const response = await request('/limits', key, { method: 'GET', signal: combined });
        const { json } = await readBounded(response);
        return response.ok ? json : null;
      })(), combined);
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const classifyLimits = (key) => {
    const cached = classifications.get(key);
    if (cached && (cached.pending || now() - cached.at < 5000)) return cached.promise;
    const entry = { pending: true };
    entry.promise = readLimits(key).then((data) => {
      entry.pending = false;
      entry.at = now();
      return data;
    });
    classifications.set(key, entry);
    return entry.promise;
  };

  const recheck = (key, cooldown) => {
    if (checks.has(key)) return checks.get(key);
    const pending = readLimits(key).then((data) => {
      // A newer quota error must not be cleared by an older limits response.
      if (cooldowns.get(key) !== cooldown) return;
      const windows = Object.entries(limitWindows(data)).filter(([name]) => LIMIT_KEYS.has(name));
      if (windows.length && windows.every(([, window]) => parseRemaining(window?.remaining) > 0)) {
        cooldowns.delete(key);
      } else {
        cooldown.until = Math.max(cooldown.until, limitsReset(data, now()));
        cooldown.checkedAt = now();
      }
    }).finally(() => checks.delete(key));
    checks.set(key, pending);
    return pending;
  };

  const unavailable = (usable, at) => {
    let nearest = 0;
    let earliestReset = 0;
    let allCooled = usable.length > 0;
    for (const key of usable) {
      const until = activeUntil(key, at);
      if (!until) {
        allCooled = false;
        continue;
      }
      const next = Math.min(until, cooldowns.get(key).checkedAt + 60_000);
      if (!nearest || next < nearest) nearest = next;
      if (!earliestReset || until < earliestReset) earliestReset = until;
    }
    if (!allCooled) nearest = 0;
    const headers = { 'content-type': 'application/json' };
    if (nearest) headers['retry-after'] = String(Math.max(1, Math.ceil((nearest - at) / 1000)));
    const response = new Response(
      JSON.stringify({
        error: {
          message: 'No upstream key is currently usable.' + (earliestReset ? ' Earliest quota reset: ' + new Date(earliestReset).toISOString() + '.' : ''),
          type: 'insufficient_quota',
          code: 'insufficient_quota',
        },
      }),
      { status: 429, headers },
    );
    localErrors.add(response);
    return response;
  };

  async function complete(body, options = {}) {
    const { signal, allowedKeys, path = '/chat/completions' } = options;
    const usable = allowedKeys ? keys.filter((key) => allowedKeys.has(key)) : keys;
    const rejected = new Set();
    let rejection;

    for (const key of usable) {
      if (signal?.aborted) throw signal.reason;
      if (activeUntil(key, now())) {
        const cooldown = cooldowns.get(key);
        if (checks.has(key) || now() - cooldown.checkedAt >= 60_000) await waitFor(recheck(key, cooldown), signal);
        if (signal?.aborted) throw signal.reason;
        if (activeUntil(key, now())) continue;
      }

      const response = await request(path, key, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal,
      });

      if (response.ok) return response;

      const { raw, json } = await readBounded(response);
      const answer = terminal(response, raw);
      errors.set(answer, json);
      // A key CCode no longer accepts, such as an expired one, must not block the keys after it.
      if (response.status === 401) {
        rejected.add(key);
        rejection = answer;
        onRejected?.(key);
        continue;
      }
      if (path.startsWith('/messages') && response.status !== 429) return answer;
      let limits;
      if (!isQuotaError(response.status, json)) {
        if (response.status !== 429 || ['rate_limit_exceeded', 'concurrency_limit_exceeded'].includes(json?.error?.code)) return answer;
        limits = await waitFor(classifyLimits(key), signal);
        const exhausted = Object.entries(limitWindows(limits)).some(([name, window]) => {
          const remaining = parseRemaining(window?.remaining);
          return LIMIT_KEYS.has(name) && remaining !== null && remaining <= 0;
        });
        if (!exhausted) return answer;
      }

      const at = now();
      const header = headerReset(response.headers, at);
      let until = header.until;
      if (!header.complete) until = Math.max(until, limitsReset(limits ?? await readLimits(key, signal), at));
      if (!until) until = retryAfterReset(response, at);
      if (until > at) cool(key, until, at);
    }

    // Keys that are only out of credits decide the answer, so the client learns how long to wait;
    // the rejection is returned when no other key is left.
    const others = usable.filter((key) => !rejected.has(key));
    return rejection && others.length === 0 ? rejection : unavailable(others, now());
  }

  return {
    complete,
    isLocalError: (response) => localErrors.has(response),
    // The parsed body of an error answer that complete() returned, so callers need not read it again.
    errorOf: (response) => errors.get(response),
  };
}
