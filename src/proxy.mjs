import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createKeyPool, limitWindows, readBounded } from './key-pool.mjs';

const BASE = 'https://api.ccode.si/v1';
const MAX_BODY = 16 * 1024 * 1024;
const CATALOG_LIMIT = 1024 * 1024;
const DISCOVERY_TIMEOUT_MS = 15_000;
const KNOWN_CODES = new Set([
  'reasoning_not_supported',
  'invalid_api_key',
  'insufficient_credits',
  'insufficient_quota',
  'plan_required',
  'model_not_allowed',
  'model_unavailable',
  'model_not_found',
  'usage_limit_reached',
  'rate_limit_exceeded',
  'concurrency_limit_exceeded',
  'context_length_exceeded',
  'content_filter',
  'server_error',
  'overloaded',
  'timeout',
]);

function sanitizeCode(value) {
  return typeof value === 'string' && KNOWN_CODES.has(value) ? value : null;
}

// CCode's gateway unlocks Free-plan -free models only for requests that look
// like they come from the CCode app itself, which runs on the Bun runtime: a
// request with any other user-agent gets an empty model catalog and 403
// plan_required on inference. The server matches the case-sensitive
// "Bun/<version>" prefix and ignores the exact version (measured 2026-11-30
// against api.ccode.si), so this stays app-shaped without version coupling.
const UPSTREAM_USER_AGENT = 'Bun/1.4.2';

function makeRequest(fetcher) {
  return (path, key, options = {}) =>
    fetcher(BASE + path, {
      ...options,
      headers: {
        ...options.headers,
        authorization: `Bearer ${key}`,
        'user-agent': UPSTREAM_USER_AGENT,
      },
      redirect: 'error',
    });
}

async function fetchJSON(path, key, request) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, DISCOVERY_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await request(path, key, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    const { json: body, truncated, failed } = await readBounded(response, CATALOG_LIMIT);
    if (failed) throw new Error('the answer broke off');
    if (truncated) return { failure: { status: response.status, code: 'response_too_large' } };
    if (!response.ok) return { failure: { status: response.status, code: sanitizeCode(body?.error?.code) } };
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return { failure: { status: response.status, code: path === '/models' ? 'invalid_catalog' : 'invalid_response' } };
    }
    return { body };
  } catch {
    return { failure: { code: timedOut ? 'timeout' : 'network_error' } };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCatalog(key, request) {
  const result = await fetchJSON('/models', key, request);
  if (result.failure) return result;
  if (!Array.isArray(result.body.data)) return { failure: { status: 200, code: 'invalid_catalog' } };
  return { key, rows: result.body.data };
}

export async function keyStatus(key, { fetcher = fetch, now = Date.now } = {}) {
  const request = makeRequest(fetcher);
  const results = await Promise.all(['/key', '/limits'].map((path) => fetchJSON(path, key, request)));
  const failures = results.flatMap((result, index) => result.failure ? [{ path: index === 0 ? '/key' : '/limits', ...result.failure }] : []);
  const [details, limits] = results.map((result) => result.body ?? {});
  const status = { ok: failures.length < 2, ...(failures.length && { failures }) };
  const plan = details.plan ?? limits.plan;
  if (typeof plan === 'string' && plan) status.plan = plan;
  const expiresAt = Date.parse(details.expires_at);
  if (Number.isFinite(expiresAt)) {
    status.expiresAt = new Date(expiresAt).toISOString();
    const remaining = expiresAt - now();
    if (remaining <= 0) status.expired = true;
    else if (remaining <= 7 * 86400_000) status.expiresInDays = Math.ceil(remaining / 86400_000);
  }
  status.rateLimits = {};
  for (const name of ['requests_per_minute', 'tokens_per_minute', 'concurrent_requests']) {
    const value = details.rate_limits?.[name];
    if (typeof value === 'number' && Number.isFinite(value)) status.rateLimits[name] = value;
  }
  const windows = limitWindows(limits);
  status.windows = [];
  for (const name of ['five_hour', 'weekly', 'monthly']) {
    const window = windows[name] ?? (name === 'five_hour' ? windows['5h'] : undefined);
    if (!window || typeof window !== 'object') continue;
    const entry = { name };
    for (const field of ['used', 'limit', 'remaining']) {
      if (typeof window[field] === 'number' && Number.isFinite(window[field])) entry[field] = window[field];
    }
    if (window.resets_at === null) entry.resetsAt = null;
    else if (typeof window.resets_at === 'string' && Number.isFinite(Date.parse(window.resets_at))) {
      entry.resetsAt = new Date(window.resets_at).toISOString();
    }
    if (entry.remaining <= 0) entry.usedUp = true;
    status.windows.push(entry);
  }
  return status;
}

function isFreeModel(row) {
  return typeof row === 'object' && row !== null && typeof row.id === 'string' && row.id.endsWith('-free');
}

// A 4xx answer (other than the timeout and rate-limit statuses) means CCode refused the key,
// which waiting does not change.
export function isRejection({ status }) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

// A failure of fetchJSON, checkKey or keyStatus in words for the user.
export function describeFailure({ status, code }) {
  if (status >= 400) return ['HTTP ' + status, code].filter(Boolean).join(', ');
  return { timeout: 'request timed out', network_error: 'could not connect', response_too_large: 'response too large' }[code]
    ?? 'unusable response';
}

// `rejected` maps each key CCode refused to that failure ({ status, code }).
async function snapshotModels(keys, request, previous = new Map(), rejected = new Map()) {
  const results = await Promise.all(keys.map((key) => fetchCatalog(key, request)));
  const catalogs = new Map(previous);
  const failures = new Set();
  let succeeded = 0;
  for (const [index, result] of results.entries()) {
    if (result.failure) {
      if (isRejection(result.failure)) {
        // A rejected key must not keep serving the models of its old catalog; a key that only could not be reached keeps it.
        rejected.set(keys[index], result.failure);
        catalogs.delete(keys[index]);
      } else rejected.delete(keys[index]);
      const { status, code } = result.failure;
      failures.add(`${status ? `HTTP ${status}` : 'request failed'}${code ? ` (${code})` : ''}`);
      continue;
    }
    succeeded++;
    rejected.delete(result.key);
    catalogs.set(result.key, result.rows.filter(isFreeModel));
  }
  // With nothing to fall back on (startup, "cckit models") a round without any answer is an error. A refresh goes on with
  // the catalogs it kept, so that rejected keys still leave when the other keys could not be reached.
  if (succeeded === 0 && previous.size === 0) {
    throw Object.assign(
      new Error(`model discovery failed for all ${keys.length} key(s): ${[...failures].join(', ')}`),
      { permanent: results.every((result) => isRejection(result.failure)) },
    );
  }
  const models = new Map();
  for (const key of keys) {
    for (const row of catalogs.get(key) ?? []) {
      const entry = models.get(row.id);
      if (entry) entry.keys.add(key);
      else models.set(row.id, { row, keys: new Set([key]) });
    }
  }
  return { models, catalogs, failedKeyCount: keys.length - succeeded };
}

// The same catalog snapshot startProxy serves, without starting a server.
export async function discoverModels(keys, { fetcher = fetch } = {}) {
  const { models, failedKeyCount } = await snapshotModels(keys, makeRequest(fetcher));
  return { models: [...models.values()].map((entry) => entry.row), failedKeyCount };
}

// `status` is set only when CCode answered with an HTTP error; a network error, a timeout or an
// unusable 2xx answer leaves it out, so callers can tell "rejected" from "could not be checked".
export async function checkKey(key, { fetcher = fetch } = {}) {
  const result = await fetchCatalog(key, makeRequest(fetcher));
  if (result.failure) {
    const { status, code } = result.failure;
    return {
      ok: false,
      ...(status >= 400 && { status }),
      ...(typeof code === 'string' && { code }),
    };
  }
  return { ok: true, modelCount: new Set(result.rows.filter(isFreeModel).map((row) => row.id)).size };
}

function authorized(key, expectedDigest) {
  if (typeof key !== 'string') return false;
  const actual = createHash('sha256').update(key).digest();
  return actual.length === expectedDigest.length && timingSafeEqual(actual, expectedDigest);
}

function sendJSON(res, status, body, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function anthropicErrorType(status) {
  return ({ 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 529: 'overloaded_error' })[status]
    ?? (status >= 500 ? 'api_error' : 'invalid_request_error');
}

function sendError(res, status, { message, type = 'invalid_request_error', code = null, param = null }, headers) {
  const body = res.anthropic
    ? { type: 'error', error: { type: anthropicErrorType(status), message } }
    : { error: { message, type, code, param } };
  sendJSON(res, status, body, headers);
}

function methodNotAllowed(res, allow) {
  sendError(res, 405, { message: 'Method not allowed', code: 'method_not_allowed' }, { allow });
}

function payloadTooLarge(res) {
  sendError(res, 413, { message: 'Request body too large', code: 'request_too_large' }, { connection: 'close' });
}

function modelNotFound(res) {
  sendError(res, 404, {
    message: 'The requested model does not exist or you do not have access to it.',
    code: 'model_not_found',
    param: 'model',
  });
}

function noModels(res) {
  sendError(res, 404, {
    message:
      'No authorized models are available: the upstream provider authorized no free models for the configured keys. Check the app plan and access restrictions.',
    code: 'no_authorized_models',
  });
}

function readPayload(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        failed = true;
        chunks.length = 0;
        const error = new Error('request body too large');
        error.code = 'too_large';
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (!failed) {
        failed = true;
        reject(error);
      }
    });
  });
}

async function pipeUpstream(upstream, res) {
  res.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
  });
  if (!upstream.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(upstream.body), res);
}

// `parsed` is the error body the key pool already read.
function sendUpstreamError(upstream, res, parsed) {
  const status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
  const code = sanitizeCode(parsed?.error?.code);
  void upstream.body?.cancel().catch(() => {});
  const headers = {};
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter && /^\d{1,6}$/.test(retryAfter)) headers['retry-after'] = retryAfter;
  const type =
    status === 401
      ? 'authentication_error'
      : status === 403
        ? 'permission_error'
        : status === 429
          ? 'rate_limit_error'
          : status >= 500
            ? 'api_error'
            : 'invalid_request_error';
  let message = `Upstream provider returned HTTP ${status}.`;
  if (res.anthropic && status === 403) {
    message = 'CCode refused the request. The model may be temporarily unavailable or not part of your plan.';
  } else if (code === 'invalid_api_key') {
    message = 'The upstream provider rejected the configured API key (upstream_invalid_api_key).';
  } else if (code === 'plan_required') {
    message = 'The upstream provider requires an authorized plan or API access for this model (plan_required).';
  } else if (code === 'model_unavailable') {
    message = 'This model is temporarily unavailable at CCode. Please use another model.';
  } else if (code) {
    message = `Upstream provider denied the request (${code}).`;
  }
  sendError(
    res,
    status,
    { message, type, code: code === 'invalid_api_key' ? 'upstream_invalid_api_key' : code },
    headers,
  );
}

// `log` receives one line for every request that failed at CCode or inside the proxy.
export async function startProxy({ keys, proxyKey, port = 8467, fetcher = fetch, now = Date.now, log = () => {} } = {}) {
  if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== 'string' || key === '')) {
    throw new TypeError('keys must be a non-empty array of non-empty strings');
  }
  if (typeof proxyKey !== 'string' || proxyKey === '') throw new TypeError('proxyKey must be a non-empty string');

  const request = makeRequest(fetcher);
  let lastAttempt = now();
  const rejected = new Map();
  let { models, catalogs, failedKeyCount } = await snapshotModels(keys, request, new Map(), rejected);
  const modelCount = models.size;
  let lastSuccess = now();
  let refreshing;
  const refresh = () => {
    if (refreshing) return refreshing;
    lastAttempt = now();
    refreshing = snapshotModels(keys, request, catalogs, rejected).then((snapshot) => {
      models = snapshot.models;
      catalogs = snapshot.catalogs;
      if (snapshot.failedKeyCount < keys.length) lastSuccess = now();
    }).catch(() => {}).finally(() => { refreshing = undefined; });
    return refreshing;
  };
  const refreshStale = () => {
    if (now() - lastSuccess > 3600_000 && now() - lastAttempt > 60_000) void refresh();
  };
  // The refresh takes a rejected key out of the catalog, so later requests go straight to the keys that work.
  const pool = createKeyPool({ keys, request, now, onRejected: () => {
    if (now() - lastAttempt > 60_000) void refresh();
  } });
  const expectedDigest = createHash('sha256').update(proxyKey).digest();
  // Neither a stored key nor the local key reaches the log, whatever an error text holds. Longest first, so a key that
  // starts with another key goes as a whole.
  const secrets = [...new Set([...keys, proxyKey])].sort((a, b) => b.length - a.length);
  const redact = (text) => secrets.reduce((line, secret) => line.replaceAll(secret, '[key]'), text);
  // One line each: control characters and Unicode line breaks in upstream text become a space.
  const report = (text) => log(`${new Date(now()).toISOString()} ${redact(text).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')}`);

  async function handleCompletion(req, res, path) {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) return payloadTooLarge(res);
    let raw;
    try {
      raw = await readPayload(req);
    } catch (error) {
      if (error.code === 'too_large') return payloadTooLarge(res);
      if (res.destroyed) return;
      return sendError(res, 400, { message: 'Could not read request body', code: 'invalid_request' });
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendError(res, 400, { message: 'Invalid JSON body', code: 'invalid_json' });
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body) || typeof body.model !== 'string') {
      return sendError(res, 400, { message: 'You must provide a model parameter', code: 'invalid_request' });
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);
    try {
      if (!models.has(body.model) && (refreshing || now() - lastAttempt > 60_000)) await refresh();
      if (res.destroyed || controller.signal.aborted) return;
      if (models.has(body.model) && keys.some((key) => !catalogs.has(key) && !rejected.has(key)) && now() - lastAttempt > 60_000) void refresh();
      if (models.size === 0) {
        const refusal = keys.every((key) => rejected.has(key)) && rejected.get(keys[0]);
        if (!refusal) return noModels(res);
        // The catalog is empty because the refresh took every refused key out: answer as CCode answered the first key,
        // an invalid key (401) or a missing plan (403), not as if the plan simply had no models.
        report(`${path}: CCode refused every stored key; first refusal: HTTP ${refusal.status}${refusal.code ? ` (${refusal.code})` : ''}`);
        return sendUpstreamError(new Response(null, { status: refusal.status }), res, { error: { code: refusal.code } });
      }
      const entry = models.get(body.model);
      if (!entry) return modelNotFound(res);
      const upstream = await pool.complete(raw, { signal: controller.signal, allowedKeys: entry.keys, path });
      if (upstream.ok) await pipeUpstream(upstream, res);
      else if (pool.isLocalError(upstream)) {
        const retryAfter = upstream.headers.get('retry-after');
        const { error } = await upstream.json();
        report(`${path}: HTTP ${upstream.status} from the proxy (${error.message})`);
        sendError(res, upstream.status, error, retryAfter ? { 'retry-after': retryAfter } : {});
      } else {
        const parsed = pool.errorOf(upstream);
        const said = ['code', 'type', 'message'].map((field) => parsed?.error?.[field]).filter((part) => typeof part === 'string').join(' | ');
        // Redacted before it is cut, so no part of a key is left at the cut.
        report(`${path}: HTTP ${upstream.status} from CCode${said ? ` (${redact(said).slice(0, 400)})` : ''}`);
        sendUpstreamError(upstream, res, parsed);
      }
    } catch (error) {
      if (controller.signal.aborted) {
        res.destroy();
        return;
      }
      // The error name and system code, not the message: fetch puts a refused header value into it.
      const reason = [error?.name, error?.cause?.code ?? error?.code].filter(Boolean).join(' ');
      report(`${path}: ${res.headersSent ? 'the answer from CCode broke off' : 'HTTP 502 from the proxy, the request to CCode failed'} (${reason})`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendError(res, 502, { message: 'Upstream request failed', type: 'api_error', code: 'upstream_error' });
    } finally {
      res.off('close', onClose);
    }
  }

  async function handle(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      return sendError(res, 400, { message: 'Bad request', code: 'invalid_request' });
    }
    res.anthropic = pathname.startsWith('/v1/messages');
    const bearer = typeof req.headers.authorization === 'string' ? /^Bearer +(.+)$/i.exec(req.headers.authorization)?.[1] : undefined;
    if (!authorized(bearer, expectedDigest) && !authorized(req.headers['x-api-key'], expectedDigest)) {
      return sendError(res, 401, { message: 'Invalid API key', type: 'authentication_error', code: 'invalid_api_key' });
    }
    if (pathname === '/v1/models') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      refreshStale();
      return sendJSON(res, 200, { object: 'list', data: [...models.values()].map((entry) => entry.row) });
    }
    if (pathname.startsWith('/v1/models/')) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      let id;
      try {
        id = decodeURIComponent(pathname.slice('/v1/models/'.length));
      } catch {
        return sendError(res, 400, { message: 'Bad model id', code: 'invalid_request' });
      }
      refreshStale();
      const entry = models.get(id);
      if (!entry) return modelNotFound(res);
      return sendJSON(res, 200, entry.row);
    }
    if (['/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens'].includes(pathname)) {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      return handleCompletion(req, res, pathname.slice('/v1'.length));
    }
    return sendError(res, 404, { message: 'Not found', code: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    res.anthropic = req.url?.startsWith('/v1/messages');
    handle(req, res).catch((error) => {
      // The whole stack: this is a defect of the proxy, and the credentials are taken out like everywhere else.
      report(`${req.method} ${req.url}: HTTP 500 from the proxy, internal error: ${error?.stack ?? error}`);
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      sendError(res, 500, { message: 'Internal error', type: 'api_error', code: 'internal_error' });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.modelCount = modelCount;
  server.failedKeyCount = failedKeyCount;
  return server;
}
