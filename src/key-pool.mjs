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

function limitsReset(data, at) {
  if (!data || typeof data !== 'object') return 0;
  const tierWindows = data.tiers && typeof data.tiers === 'object' ? data.tiers.free?.windows : undefined;
  const windows = tierWindows && Object.keys(tierWindows).length ? tierWindows : data.windows;
  if (!windows || typeof windows !== 'object') return 0;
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

// Consume one body once. Overflow is bounded and cancelled without waiting on the stream,
// so a body that never closes cannot hold the request.
async function readBounded(response) {
  const stream = response.body;
  if (!stream) return { raw: null, json: null, truncated: false };
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  try {
    while (size <= MAX_ERROR_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_BODY - size;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          size = MAX_ERROR_BODY;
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
  return { raw: size ? raw : null, json, truncated };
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

export function createKeyPool({ keys, request, now = Date.now }) {
  const cooldowns = new Map();

  const activeUntil = (key, at) => {
    const until = cooldowns.get(key);
    if (!until) return 0;
    if (until <= at) {
      cooldowns.delete(key);
      return 0;
    }
    return until;
  };

  const cool = (key, until, at) => {
    if (until > at) cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, until));
  };

  const limitsResetFor = async (key, signal, at) => {
    try {
      const response = await request('/limits', key, { method: 'GET', signal });
      const { json } = await readBounded(response);
      return response.ok ? limitsReset(json, at) : 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      return 0;
    }
  };

  const unavailable = (usable, at) => {
    let nearest = 0;
    let allCooled = usable.length > 0;
    for (const key of usable) {
      const until = activeUntil(key, at);
      if (!until) {
        allCooled = false;
        continue;
      }
      if (!nearest || until < nearest) nearest = until;
    }
    if (!allCooled) nearest = 0;
    const headers = { 'content-type': 'application/json' };
    if (nearest) headers['retry-after'] = String(Math.max(1, Math.ceil((nearest - at) / 1000)));
    return new Response(
      JSON.stringify({
        error: {
          message: 'No upstream key is currently usable.',
          type: 'insufficient_quota',
          code: 'insufficient_quota',
        },
      }),
      { status: 429, headers },
    );
  };

  async function complete(body, options = {}) {
    const { signal, allowedKeys } = options;
    const usable = allowedKeys ? keys.filter((key) => allowedKeys.has(key)) : keys;

    for (const key of usable) {
      if (activeUntil(key, now())) continue;

      const response = await request('/chat/completions', key, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal,
      });

      if (response.ok) {
        const at = now();
        const { until } = headerReset(response.headers, at);
        if (until) cool(key, until, at);
        return response;
      }

      const { raw, json } = await readBounded(response);
      const answer = terminal(response, raw);
      if (!isQuotaError(response.status, json)) return answer;

      const at = now();
      const header = headerReset(response.headers, at);
      let until = header.until;
      if (!header.complete) until = Math.max(until, await limitsResetFor(key, signal, at));
      if (!until) until = retryAfterReset(response, at);
      if (until > at) cool(key, until, at);
    }

    return unavailable(usable, now());
  }

  return { complete };
}
