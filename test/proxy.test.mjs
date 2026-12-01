import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { checkKey, discoverModels, keyStatus, startProxy } from '../src/proxy.mjs';

const PROXY_KEY = 'local-proxy-secret';
const KEYS = ['key-one', 'key-two'];
const auth = { authorization: `Bearer ${PROXY_KEY}` };

const row = (id, overrides = {}) => ({
  id,
  object: 'model',
  created: 1791222860,
  owned_by: 'gateway',
  display_name: id,
  description: null,
  ...(id.endsWith('-free') && { free: true }),
  context_window: 131072,
  max_output_tokens: 8192,
  pricing: { unit: 'credits per 1M tokens', input: 0.15, output: 0.5, reasoning: 0.5, cache_read: 0.03, cache_write: null, long_context: null },
  capabilities: { reasoning: null },
  ...overrides,
});

const FREE = [
  row('ccode-v4.1-flash-free'),
  row('grok-4.7-fast-free', { context_window: 262144 }),
  row('deepseek-v4-free'),
  row('qwen3.6-coder-free'),
  row('glm-5.3-flash-free'),
  row('kimi-k2.5-free'),
  row('minimax-m3-free'),
];
const PAID = row('ccode-v4.1-pro');
const CATALOGS = {
  'key-one': { body: { object: 'list', data: [...FREE, PAID] } },
  'key-two': { body: { object: 'list', data: FREE.slice(0, 3) } },
};

function makeFetch(catalogs, chat) {
  const calls = { models: [], chat: [] };
  const fetcher = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const header = init.headers?.authorization ?? '';
    const key = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (pathname === '/v1/models') {
      calls.models.push({ key, init });
      const spec = catalogs[key] ?? { status: 401, body: { error: { code: 'invalid_api_key' } } };
      const { status = 200, body = { data: [] }, headers = {} } = spec;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      });
    }
    if (['/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens'].includes(pathname)) {
      calls.chat.push({ key, init, path: pathname });
      return chat
        ? chat(init)
        : new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected upstream ${pathname}`);
  };
  return { fetcher, calls };
}

async function launch(t, catalogs = CATALOGS, chat, options = {}) {
  const { fetcher, calls } = makeFetch(catalogs, chat);
  const server = await startProxy({ keys: KEYS, proxyKey: PROXY_KEY, port: 0, fetcher, ...options });
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}`, calls };
}

const chatBody = (model, extra = {}) =>
  JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], ...extra });

test('serves the seven discovered free models with upstream metadata intact', async (t) => {
  const { server, base, calls } = await launch(t);
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal(server.modelCount, 7);
  assert.equal(server.failedKeyCount, 0);

  const response = await fetch(`${base}/v1/models`, { headers: auth });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const body = await response.json();
  assert.equal(body.object, 'list');
  assert.deepEqual(body.data.map((model) => model.id), FREE.map((model) => model.id));
  assert.deepEqual(body.data[0], FREE[0]);
  assert.deepEqual(body.data[1], FREE[1]);
  assert.equal(calls.models.length, 2);
  assert.equal(calls.models[0].init.headers['user-agent'], 'Bun/1.4.2');
  assert.equal(calls.models[0].init.redirect, 'error');
  assert.equal(calls.models[0].init.headers.authorization, 'Bearer key-one');

  const detail = await fetch(`${base}/v1/models/${encodeURIComponent(FREE[1].id)}`, { headers: auth });
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), FREE[1]);
});

test('restart swaps the snapshot: removed model gone, new model served', async (t) => {
  const first = await launch(t);
  const added = row('nexus-2-free', { context_window: 200000 });
  const secondCatalogs = {
    'key-one': { body: { object: 'list', data: [...FREE.slice(1), added, PAID] } },
    'key-two': { body: { object: 'list', data: FREE.slice(1, 4) } },
  };
  const second = await launch(t, secondCatalogs);

  const list = await (await fetch(`${second.base}/v1/models`, { headers: auth })).json();
  assert.equal(list.data.length, 7);
  assert.equal(second.server.modelCount, 7);
  assert.ok(!list.data.some((model) => model.id === FREE[0].id));
  assert.deepEqual(list.data.find((model) => model.id === added.id), added);

  const removed = await fetch(`${second.base}/v1/models/${encodeURIComponent(FREE[0].id)}`, { headers: auth });
  assert.equal(removed.status, 404);
  assert.equal((await removed.json()).error.code, 'model_not_found');

  const kept = await (await fetch(`${first.base}/v1/models`, { headers: auth })).json();
  assert.equal(kept.data.length, 7);
});

test('rejects requests without the local bearer and calls no upstream', async (t) => {
  const { base, calls } = await launch(t);
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'Basic abc' }]) {
    const response = await fetch(`${base}/v1/models`, { headers });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.type, 'authentication_error');
    assert.equal(body.error.code, 'invalid_api_key');
  }
  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    body: chatBody(FREE[0].id),
  });
  assert.equal(chat.status, 401);
  assert.equal(calls.chat.length, 0);
});

test('gates chat on the exact model snapshot before upstream', async (t) => {
  const { base, calls } = await launch(t);
  const cases = [
    ['not json', 'nope', 400, 'invalid_json'],
    ['missing model', JSON.stringify({ messages: [] }), 400, 'invalid_request'],
    ['non-string model', JSON.stringify({ model: 5 }), 400, 'invalid_request'],
    ['paid model', chatBody(PAID.id), 404, 'model_not_found'],
    ['unknown free id', chatBody('unknown-free'), 404, 'model_not_found'],
  ];
  for (const [label, body, status, code] of cases) {
    const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body });
    assert.equal(response.status, status, label);
    assert.equal((await response.json()).error.code, code, label);
  }
  const reflected = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: auth,
    body: chatBody('unknown-free'),
  });
  assert.equal(reflected.status, 404);
  assert.ok(!(await reflected.json()).error.message.includes('unknown-free'));
  const malformed = await fetch(`${base}/v1/models/%E0%A4%A`, { headers: auth });
  assert.equal(malformed.status, 400);
  const wrongMethod = await fetch(`${base}/v1/models`, { method: 'DELETE', headers: auth });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  const unknownRoute = await fetch(`${base}/v1/embeddings`, { headers: auth });
  assert.equal(unknownRoute.status, 404);
  assert.equal(calls.chat.length, 0);
});

test('passes a chat JSON response byte-for-byte and the allowed key', async (t) => {
  const payload =
    '{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"héllo 世界"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2}}';
  const { base, calls } = await launch(
    t,
    CATALOGS,
    () => new Response(payload, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }),
  );
  const sent = JSON.stringify({ model: FREE[5].id, messages: [{ role: 'user', content: 'hi' }], stream: false });
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: sent,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await response.text(), payload);
  assert.equal(calls.chat.length, 1);
  assert.equal(calls.chat[0].init.body, sent);
  assert.equal(calls.chat[0].key, 'key-one');
});

test('streams SSE bytes unchanged with status and content-type', async (t) => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const { base } = await launch(
    t,
    CATALOGS,
    () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(new TextEncoder().encode(chunk));
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody(FREE[3].id, { stream: true }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), chunks.join(''));
});

test('preserves plan_required and scrubs provider text, secrets and headers', async (t) => {
  const secret = 'sk-live-SECRET-12345';
  const upstreamBody = JSON.stringify({
    error: { message: `plan required for ${secret}; stack trace follows`, type: 'provider_internal', code: 'plan_required' },
  });
  const { base } = await launch(
    t,
    CATALOGS,
    () =>
      new Response(upstreamBody, {
        status: 403,
        headers: { 'content-type': 'application/json', 'retry-after': '42', 'x-provider-secret': secret },
      }),
  );
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody(FREE[0].id),
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('retry-after'), '42');
  assert.equal(response.headers.get('x-provider-secret'), null);
  const body = await response.json();
  assert.equal(body.error.code, 'plan_required');
  assert.equal(body.error.type, 'permission_error');
  assert.match(body.error.message, /authorized plan/i);
  const text = JSON.stringify(body);
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes('stack trace'));
});

test('omits a non-numeric Retry-After from upstream errors', async (t) => {
  const { base } = await launch(
    t,
    CATALOGS,
    () =>
      new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' },
      }),
  );
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody(FREE[0].id),
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), null);
  assert.equal((await response.json()).error.code, 'rate_limit_exceeded');
});

test('marks an upstream key rejection distinctly and keeps its status', async (t) => {
  const { base } = await launch(
    t,
    CATALOGS,
    () =>
      new Response(JSON.stringify({ error: { message: 'nope', code: 'invalid_api_key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
  );
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody(FREE[0].id),
  });
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.error.code, 'upstream_invalid_api_key');
  assert.equal(body.error.type, 'authentication_error');
  assert.match(body.error.message, /upstream provider rejected/i);
});

test('drops provider codes outside the known set', async (t) => {
  const secret = 'sk_live_abcdef';
  const { base } = await launch(
    t,
    CATALOGS,
    () =>
      new Response(JSON.stringify({ error: { message: 'denied', code: secret } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
  );
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody(FREE[0].id),
  });
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.error.code, null);
  assert.ok(!JSON.stringify(body).includes(secret));
  assert.match(body.error.message, /HTTP 403/);
});

test('starts with an empty catalog and explains the restriction', async (t) => {
  const empty = {
    'key-one': { body: { object: 'list', data: [] } },
    'key-two': { body: { object: 'list', data: [] } },
  };
  const { server, base, calls } = await launch(t, empty);
  assert.equal(server.modelCount, 0);
  const list = await (await fetch(`${base}/v1/models`, { headers: auth })).json();
  assert.deepEqual(list.data, []);
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody('anything-free'),
  });
  assert.equal(response.status, 404);
  const missing = await response.json();
  assert.equal(missing.error.code, 'no_authorized_models');
  assert.match(missing.error.message, /no authorized models/i);
  assert.match(missing.error.message, /plan/i);
  assert.equal(calls.chat.length, 0);
});

test('fails startup when every key discovery fails, without leaking details', async () => {
  const secret = 'cck-SECRET-VALUE';
  const catalogs = {
    'key-one': { status: 401, body: { error: { message: `bad ${secret}`, code: 'invalid_api_key' } } },
    'key-two': { body: `not json ${secret}` },
  };
  const { fetcher } = makeFetch(catalogs);
  await assert.rejects(startProxy({ keys: KEYS, proxyKey: PROXY_KEY, port: 0, fetcher }), (error) => {
    assert.match(error.message, /model discovery failed for all 2 key/);
    assert.match(error.message, /HTTP 401/);
    assert.match(error.message, /invalid_api_key/);
    assert.match(error.message, /invalid_catalog/);
    assert.ok(!error.message.includes('network_error'));
    assert.ok(!error.message.includes(secret));
    return true;
  });
});

test('serves only rows from the key whose discovery succeeded', async (t) => {
  const catalogs = {
    'key-one': { status: 401, body: { error: { code: 'invalid_api_key' } } },
    'key-two': { body: { object: 'list', data: [...FREE.slice(0, 2), PAID] } },
  };
  const { server, base, calls } = await launch(t, catalogs);
  assert.equal(server.modelCount, 2);
  assert.equal(server.failedKeyCount, 1);
  const list = await (await fetch(`${base}/v1/models`, { headers: auth })).json();
  assert.deepEqual(list.data.map((model) => model.id), FREE.slice(0, 2).map((model) => model.id));
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody(FREE[1].id),
  });
  assert.equal(response.status, 200);
  assert.equal(calls.chat[0].key, 'key-two');
});

test('rejects an oversized payload with 413 and closes the connection', async (t) => {
  const { base, calls } = await launch(t);
  const url = new URL(`${base}/v1/chat/completions`);
  const result = await new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          ...auth,
          'content-type': 'application/json',
          'content-length': String(16 * 1024 * 1024 + 1),
        },
      },
      (response) => {
        let data = '';
        response.on('data', (chunk) => (data += chunk));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: data }));
      },
    );
    request.on('error', reject);
    request.end();
  });
  assert.equal(result.status, 413);
  assert.equal(result.headers.connection, 'close');
  assert.equal(JSON.parse(result.body).error.code, 'request_too_large');
  assert.equal(calls.chat.length, 0);
});

test('client disconnect aborts the upstream request', async (t) => {
  let upstreamSignal;
  let upstreamClosed = false;
  const { base } = await launch(t, CATALOGS, (init) => {
    upstreamSignal = init.signal;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
        init.signal.addEventListener('abort', () => {
          upstreamClosed = true;
          try {
            controller.close();
          } catch {}
        });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  const controller = new AbortController();
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: chatBody(FREE[0].id, { stream: true }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  await reader.read();
  controller.abort();
  await reader.cancel().catch(() => {});
  for (let attempt = 0; attempt < 100 && !upstreamSignal?.aborted; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(upstreamSignal.aborted, true);
  assert.equal(upstreamClosed, true);
});

test('discoverModels returns the -free rows once each, in catalog order, without the paid ones', async () => {
  const { fetcher, calls } = makeFetch(CATALOGS);
  const result = await discoverModels(KEYS, { fetcher });

  assert.deepEqual(result, { models: FREE, failedKeyCount: 0 });
  assert.equal(calls.models.length, 2);
  assert.equal(calls.models[0].init.headers['user-agent'], 'Bun/1.4.2');
  assert.deepEqual(calls.models.map((call) => call.key), KEYS);
});

test('discoverModels deduplicates across keys, keeps the first row, and skips malformed rows', async () => {
  const first = row('shared-free', { context_window: 1000 });
  const second = row('shared-free', { context_window: 2000 });
  const catalogs = {
    'key-one': { body: { data: [null, 'text', {}, { id: 5 }, row('only-paid'), first, row('one-free')] } },
    'key-two': { body: { data: [row('two-free'), second, row('shared-free-extra')] } },
  };
  const { fetcher } = makeFetch(catalogs);
  const { models } = await discoverModels(KEYS, { fetcher });

  assert.deepEqual(models.map((model) => model.id), ['shared-free', 'one-free', 'two-free']);
  assert.deepEqual(models[0], first);
});

test('discoverModels counts keys that failed but still serves the others', async () => {
  const catalogs = {
    'key-one': { status: 401, body: { error: { code: 'invalid_api_key' } } },
    'key-two': { body: { data: [...FREE.slice(0, 2), PAID] } },
  };
  const { fetcher } = makeFetch(catalogs);
  const result = await discoverModels(KEYS, { fetcher });

  assert.deepEqual(result.models, FREE.slice(0, 2));
  assert.equal(result.failedKeyCount, 1);
});

test('discoverModels fails when every key fails, naming status and code but never a key', async () => {
  const catalogs = {
    'key-one': { status: 401, body: { error: { message: 'bad key-one', code: 'invalid_api_key' } } },
  };
  const { fetcher } = makeFetch(catalogs);
  await assert.rejects(discoverModels(['key-one', 'key-two'], { fetcher }), (error) => {
    assert.match(error.message, /^model discovery failed for all 2 key\(s\): HTTP 401 \(invalid_api_key\)$/);
    assert.ok(!error.message.includes('key-one') && !error.message.includes('key-two'));
    return true;
  });

  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(discoverModels(KEYS, { fetcher: offline }), /all 2 key\(s\): request failed \(network_error\)/);
});

test('checkKey accepts a key and counts only its -free models', async () => {
  const { fetcher, calls } = makeFetch(CATALOGS);
  assert.deepEqual(await checkKey('key-one', { fetcher }), { ok: true, modelCount: 7 });
  assert.deepEqual(await checkKey('key-two', { fetcher }), { ok: true, modelCount: 3 });
  assert.equal(calls.models[0].init.headers.authorization, 'Bearer key-one');
  assert.equal(calls.models[0].init.headers['user-agent'], 'Bun/1.4.2');

  const duplicated = makeFetch({ 'key-one': { body: { data: [FREE[0], FREE[0], PAID] } } });
  assert.deepEqual(await checkKey('key-one', { fetcher: duplicated.fetcher }), { ok: true, modelCount: 1 });
  const empty = makeFetch({ 'key-one': { body: { data: [] } } });
  assert.deepEqual(await checkKey('key-one', { fetcher: empty.fetcher }), { ok: true, modelCount: 0 });
});

test('checkKey reports the status and code when CCode answers with an error', async () => {
  const { fetcher } = makeFetch({
    ...CATALOGS,
    'rejected': { status: 401, body: { error: { code: 'invalid_api_key' } } },
    'blocked': { status: 403, body: { error: { code: 'sk_live_not_a_known_code' } } },
    'down': { status: 503, body: { error: { code: 'server_error' } } },
  });

  assert.deepEqual(await checkKey('rejected', { fetcher }), { ok: false, status: 401, code: 'invalid_api_key' });
  assert.deepEqual(await checkKey('blocked', { fetcher }), { ok: false, status: 403 });
  assert.deepEqual(await checkKey('down', { fetcher }), { ok: false, status: 503, code: 'server_error' });
  assert.deepEqual(await checkKey('unknown-key', { fetcher }), { ok: false, status: 401, code: 'invalid_api_key' });
});

test('checkKey leaves the status out when CCode gave no usable HTTP answer', async () => {
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  const refused = await checkKey('key-one', { fetcher: offline });
  assert.deepEqual(refused, { ok: false, code: 'network_error' });
  assert.ok(!('status' in refused));

  const junk = makeFetch({ 'key-one': { body: 'not json' } });
  assert.deepEqual(await checkKey('key-one', { fetcher: junk.fetcher }), { ok: false, code: 'invalid_catalog' });
  const shape = makeFetch({ 'key-one': { body: { models: [] } } });
  assert.deepEqual(await checkKey('key-one', { fetcher: shape.fetcher }), { ok: false, code: 'invalid_catalog' });
});

test('checkKey gives up on a request that never answers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hanging = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const pending = checkKey('key-one', { fetcher: hanging });
  t.mock.timers.tick(15_000);
  assert.deepEqual(await pending, { ok: false, code: 'timeout' });
});

test('flags a failed discovery as permanent only when every key was refused with a 4xx that waiting cannot fix', async () => {
  const refused = (status, code) => ({ status, body: { error: { code } } });
  const both = (spec) => ({ 'key-one': spec, 'key-two': spec });
  const cases = [
    ['401 on every key', both(refused(401, 'invalid_api_key')), true],
    ['401 and 403', { 'key-one': refused(401, 'invalid_api_key'), 'key-two': refused(403, 'plan_required') }, true],
    ['404', both(refused(404, 'model_not_found')), true],
    ['408', both(refused(408, 'timeout')), false],
    ['429', both(refused(429, 'rate_limit_exceeded')), false],
    ['500', both(refused(500, 'server_error')), false],
    ['503', both(refused(503, 'overloaded')), false],
    ['401 and 429', { 'key-one': refused(401, 'invalid_api_key'), 'key-two': refused(429, 'rate_limit_exceeded') }, false],
    ['401 and 503', { 'key-one': refused(401, 'invalid_api_key'), 'key-two': refused(503, 'server_error') }, false],
    ['an unusable catalog', both({ body: 'not json' }), false],
  ];
  for (const [label, catalogs, permanent] of cases) {
    const { fetcher } = makeFetch(catalogs);
    await assert.rejects(discoverModels(KEYS, { fetcher }), (error) => {
      assert.match(error.message, /^model discovery failed for all 2 key\(s\): /, label);
      assert.equal(error.permanent, permanent, label);
      return true;
    });
    await assert.rejects(startProxy({ keys: KEYS, proxyKey: PROXY_KEY, port: 0, fetcher }), (error) => {
      assert.equal(error.permanent, permanent, label);
      return true;
    });
  }

  const { fetcher: inner } = makeFetch({ 'key-one': { status: 401, body: { error: { code: 'invalid_api_key' } } } });
  const unreachable = async (url, init) => {
    if (init.headers.authorization === 'Bearer key-two') throw new TypeError('fetch failed');
    return inner(url, init);
  };
  await assert.rejects(discoverModels(KEYS, { fetcher: unreachable }), (error) => error.permanent === false);
  await assert.rejects(
    discoverModels(KEYS, { fetcher: async () => Promise.reject(new TypeError('fetch failed')) }),
    (error) => error.permanent === false,
  );
});

const KEY_DETAILS = {
  id: 'key-id', prefix: 'sk-lg-redacted', plan: 'free',
  credits: { limit: 0, used: 0, remaining: 0 }, topup_credits: { remaining: 0 },
  rate_limits: { requests_per_minute: 30, tokens_per_minute: null, concurrent_requests: 4 },
  expires_at: '2026-12-30T14:08:32.176Z',
};
const CREDIT_WINDOWS = {
  five_hour: { used: 0, limit: 2, remaining: 2, percent: 0, resets_at: null },
  weekly: { used: 0.21135, limit: 5, remaining: 4.78865, percent: 4, resets_at: '2026-12-07T11:34:55.776Z' },
  monthly: { used: 0.21135, limit: 10, remaining: 9.78865, percent: 2, resets_at: '2026-12-30T11:34:55.776Z' },
};
const LIMIT_DETAILS = {
  plan: 'free', windows: CREDIT_WINDOWS, models: {}, limited: null,
  tiers: { free: { plan: 'free', windows: CREDIT_WINDOWS, models: {}, limited: null }, paid: null, topup: { plan: 'topup' } },
};

function statusFetch(details = KEY_DETAILS, limits = LIMIT_DETAILS) {
  const calls = [];
  return {
    calls,
    fetcher: async (url, init) => {
      calls.push({ url, init });
      return Response.json(url.endsWith('/key') ? details : limits);
    },
  };
}

test('keyStatus normalizes the measured key and limits without exposing key metadata', async () => {
  const { fetcher, calls } = statusFetch();
  const status = await keyStatus('private-key', { fetcher, now: () => Date.parse('2026-11-30T00:00:00Z') });
  assert.deepEqual(status, {
    ok: true, plan: 'free', expiresAt: KEY_DETAILS.expires_at,
    rateLimits: { requests_per_minute: 30, concurrent_requests: 4 },
    windows: [
      { name: 'five_hour', used: 0, limit: 2, remaining: 2, resetsAt: null },
      { name: 'weekly', used: 0.21135, limit: 5, remaining: 4.78865, resetsAt: CREDIT_WINDOWS.weekly.resets_at },
      { name: 'monthly', used: 0.21135, limit: 10, remaining: 9.78865, resetsAt: CREDIT_WINDOWS.monthly.resets_at },
    ],
  });
  assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), ['/v1/key', '/v1/limits']);
  for (const { init } of calls) {
    assert.equal(init.headers.authorization, 'Bearer private-key');
    assert.equal(init.headers['user-agent'], 'Bun/1.4.2');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test('keyStatus prefers free windows, marks used-up and expired or expiring keys, and omits missing fields', async () => {
  const limits = {
    ...LIMIT_DETAILS,
    windows: { five_hour: { used: 900, limit: 1000, remaining: 100 } },
    tiers: { free: { windows: { five_hour: { used: 2, limit: 2, remaining: 0, resets_at: null } } } },
  };
  const { fetcher } = statusFetch(KEY_DETAILS, limits);
  const expired = await keyStatus('key', { fetcher, now: () => Date.parse('2026-12-31T00:00:00Z') });
  assert.equal(expired.expired, true);
  assert.equal(expired.expiresInDays, undefined);
  assert.deepEqual(expired.windows, [{ name: 'five_hour', used: 2, limit: 2, remaining: 0, resetsAt: null, usedUp: true }]);
  const expiring = await keyStatus('key', { fetcher, now: () => Date.parse('2026-12-24T14:08:32.177Z') });
  assert.equal(expiring.expiresInDays, 6);
  assert.equal(expiring.expired, undefined);
  const missing = statusFetch({}, { windows: { weekly: { used: 1 } } });
  assert.deepEqual(await keyStatus('key', { fetcher: missing.fetcher }), {
    ok: true, rateLimits: {}, windows: [{ name: 'weekly', used: 1 }],
  });
});

test('keyStatus safely reports failed, invalid, oversized and timed-out responses', async (t) => {
  const rejected = async () => Response.json({ error: { code: 'invalid_api_key', message: 'secret' } }, { status: 401 });
  const failures = (failure) => ['/key', '/limits'].map((path) => ({ path, ...failure }));
  assert.deepEqual(await keyStatus('key', { fetcher: rejected }), {
    ok: false, failures: failures({ status: 401, code: 'invalid_api_key' }), rateLimits: {}, windows: [],
  });
  const offline = async () => { throw new Error('secret'); };
  assert.deepEqual(await keyStatus('key', { fetcher: offline }), {
    ok: false, failures: failures({ code: 'network_error' }), rateLimits: {}, windows: [],
  });
  const partial = async (url) => url.endsWith('/key') ? Response.json(KEY_DETAILS) : new Response('junk');
  assert.deepEqual(await keyStatus('key', { fetcher: partial, now: () => 0 }), {
    ok: true, plan: 'free', expiresAt: KEY_DETAILS.expires_at,
    rateLimits: { requests_per_minute: 30, concurrent_requests: 4 }, windows: [],
    failures: [{ path: '/limits', status: 200, code: 'invalid_response' }],
  });
  const onlyLimits = async (url) => url.endsWith('/key') ? rejected() : Response.json(LIMIT_DETAILS);
  const available = await keyStatus('key', { fetcher: onlyLimits });
  assert.equal(available.ok, true);
  assert.equal(available.plan, 'free');
  assert.equal(available.windows.length, 3);
  assert.deepEqual(available.failures, [{ path: '/key', status: 401, code: 'invalid_api_key' }]);
  assert.deepEqual(await keyStatus('key', { fetcher: async () => new Response('x'.repeat(1024 * 1024 + 1)) }), {
    ok: false, failures: failures({ status: 200, code: 'response_too_large' }), rateLimits: {}, windows: [],
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = keyStatus('key', { fetcher: (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }) });
  t.mock.timers.tick(15_000);
  assert.deepEqual(await pending, { ok: false, failures: failures({ code: 'timeout' }), rateLimits: {}, windows: [] });
});

// Every key answers, but not with a catalog: a failure that says nothing about the keys themselves.
const UNREACHABLE = Object.fromEntries(KEYS.map((key) => [key, { status: 503, body: { error: { code: 'server_error' } } }]));

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function refreshingProxy(t, initial = CATALOGS, options = {}) {
  let at = 0;
  let catalogs = initial;
  let gate;
  let started;
  const inner = makeFetch(initial);
  const models = [];
  const fetcher = async (url, init) => {
    if (!url.endsWith('/models')) return inner.fetcher(url, init);
    models.push(init.headers.authorization);
    started?.resolve();
    if (gate) await gate.promise;
    return makeFetch(catalogs).fetcher(url, init);
  };
  const proxy = await launch(t, initial, undefined, { fetcher, now: () => at, ...options });
  return {
    ...proxy, models, chats: inner.calls.chat,
    advance: (ms) => { at += ms; },
    update: (next) => { catalogs = next; },
    hold() { gate = deferred(); started = deferred(); return started.promise; },
    release() { gate.resolve(); gate = undefined; },
    chat: (model) => fetch(`${proxy.base}/v1/chat/completions`, { method: 'POST', headers: auth, body: chatBody(model) }),
    list: () => fetch(`${proxy.base}/v1/models`, { headers: auth }),
  };
}

test('an unknown model awaits a single refresh and retries at most once per minute', async (t) => {
  const proxy = await refreshingProxy(t);
  const added = row('new-free', { context_window: 999 });
  proxy.update({ 'key-one': { body: { data: [added] } }, 'key-two': { body: { data: [] } } });
  proxy.advance(60_000);
  assert.equal((await proxy.chat(added.id)).status, 404);
  assert.equal(proxy.models.length, 2);
  proxy.advance(1);
  const started = proxy.hold();
  const first = proxy.chat(added.id);
  await started;
  const second = proxy.chat(added.id);
  // The list remains responsive while the awaited chat refresh is held.
  const during = await (await proxy.list()).json();
  assert.deepEqual(during.data, FREE);
  proxy.release();
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal(proxy.models.length, 4);
  assert.deepEqual(proxy.chats.map(({ key }) => key), ['key-one', 'key-one']);
  assert.deepEqual((await (await proxy.list()).json()).data, [added]);
  assert.equal(proxy.server.modelCount, 7);
  assert.equal(proxy.server.failedKeyCount, 0);
  assert.equal((await proxy.chat(FREE[0].id)).status, 404);
  proxy.advance(60_000);
  assert.equal((await proxy.chat('missing-free')).status, 404);
  assert.equal(proxy.models.length, 4);
  proxy.advance(1);
  assert.equal((await proxy.chat('missing-free')).status, 404);
  assert.equal(proxy.models.length, 6);
});

test('an in-flight chat keeps its allowed keys when refresh removes the model', async (t) => {
  let at = 0;
  const catalogs = {
    'key-one': { body: { data: [FREE[0]] } },
    'key-two': { body: { data: [FREE[0]] } },
  };
  const began = deferred();
  const finish = deferred();
  const { base, calls } = await launch(t, catalogs, async () => {
    began.resolve();
    await finish.promise;
    return Response.json({ content: 'original response' });
  }, { now: () => at });
  const pending = fetch(base + '/v1/chat/completions', { method: 'POST', headers: auth, body: chatBody(FREE[0].id) });
  await began.promise;
  at = 60_001;
  catalogs['key-one'] = { body: { data: [row('replacement-free')] } };
  catalogs['key-two'] = { body: { data: [] } };
  const missing = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: auth, body: chatBody('missing-free') });
  assert.equal(missing.status, 404);
  const list = await (await fetch(base + '/v1/models', { headers: auth })).json();
  assert.deepEqual(list.data.map(({ id }) => id), ['replacement-free']);
  finish.resolve();
  const answer = await pending;
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { content: 'original response' });
  assert.deepEqual(calls.chat.map(({ key }) => key), ['key-one']);
});

test('a refresh in which every key is rejected empties the catalog, answers 401 and recovers when the keys work again', async (t) => {
  const lines = [];
  const proxy = await refreshingProxy(t, CATALOGS, { log: (line) => lines.push(line) });
  // Every key is rejected: the makeFetch default for a missing catalog is HTTP 401.
  proxy.update({});
  proxy.advance(60_001);
  // The unknown model waits for the refresh, in which both keys are rejected.
  const refused = await proxy.chat('missing-free');
  assert.equal(refused.status, 401, 'an empty catalog after rejections is not "no models for this plan"');
  assert.equal((await refused.json()).error.code, 'upstream_invalid_api_key');
  assert.deepEqual((await (await proxy.list()).json()).data, []);

  const later = await proxy.chat(FREE[0].id);
  assert.equal(later.status, 401);
  assert.equal((await later.json()).error.code, 'upstream_invalid_api_key');
  assert.equal(proxy.chats.length, 0, 'no rejected key is asked');
  assert.match(lines.at(-1), /\/chat\/completions: CCode refused every stored key; first refusal: HTTP 401 \(invalid_api_key\)$/);

  proxy.update(CATALOGS);
  proxy.advance(60_001);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.deepEqual((await (await proxy.list()).json()).data, FREE);
});

test('a refresh in which CCode refuses every key for the plan answers 403 plan_required, not an invalid key', async (t) => {
  const proxy = await refreshingProxy(t);
  const noPlan = { status: 403, body: { error: { code: 'plan_required' } } };
  proxy.update({ 'key-one': noPlan, 'key-two': noPlan });
  proxy.advance(60_001);
  const refused = await proxy.chat('missing-free');
  assert.equal(refused.status, 403);
  const { error } = await refused.json();
  assert.equal(error.code, 'plan_required');
  assert.equal(error.type, 'permission_error');
  assert.equal(proxy.chats.length, 0);
});

test('a refresh that reaches no key still takes a rejected key out and keeps the unreachable one', async (t) => {
  const proxy = await refreshingProxy(t);
  proxy.update({ 'key-two': { status: 503, body: { error: { code: 'server_error' } } } });
  proxy.advance(60_001);
  assert.equal((await proxy.chat('missing-free')).status, 404);
  assert.deepEqual((await (await proxy.list()).json()).data, FREE.slice(0, 3), 'only the models of the unreachable key are left');
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.deepEqual(proxy.chats.map(({ key }) => key), ['key-two']);
});

test('a refresh that only could not reach the keys changes nothing and is still throttled', async (t) => {
  const proxy = await refreshingProxy(t);
  proxy.update(UNREACHABLE);
  proxy.advance(60_001);
  assert.equal((await proxy.chat('missing-free')).status, 404);
  assert.deepEqual((await (await proxy.list()).json()).data, FREE);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.equal((await proxy.chat('other-free')).status, 404);
  assert.equal(proxy.models.length, 4);
});

test('refresh preserves unreachable keys, updates metadata and allows a startup-failed key to join', async (t) => {
  const initial = { 'key-one': { body: { data: [FREE[0]] } } };
  const proxy = await refreshingProxy(t, initial);
  const added = row('second-key-free');
  proxy.update({ 'key-one': { status: 503, body: { error: { code: 'server_error' } } }, 'key-two': { body: { data: [added] } } });
  proxy.advance(60_001);
  assert.equal((await proxy.chat(added.id)).status, 200);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.deepEqual(proxy.chats.map(({ key }) => key), ['key-two', 'key-one']);
  assert.deepEqual((await (await proxy.list()).json()).data, [FREE[0], added]);
  assert.equal(proxy.server.modelCount, 1);
  assert.equal(proxy.server.failedKeyCount, 1);
  const updated = row(added.id, { display_name: 'Updated model' });
  proxy.update({ 'key-one': { body: { data: [] } }, 'key-two': { body: { data: [updated] } } });
  proxy.advance(60_001);
  assert.equal((await proxy.chat('missing-free')).status, 404);
  assert.deepEqual((await (await proxy.list()).json()).data, [updated]);
});

test('a key CCode rejects at refresh loses its catalog, so its models leave and shared models use the other key', async (t) => {
  const proxy = await refreshingProxy(t);
  // key-one is no longer accepted: the makeFetch default for a missing catalog is HTTP 401.
  proxy.update({ 'key-two': CATALOGS['key-two'] });
  proxy.advance(60_001);
  assert.equal((await proxy.chat('missing-free')).status, 404);
  assert.deepEqual((await (await proxy.list()).json()).data, FREE.slice(0, 3));
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.equal((await proxy.chat(FREE[5].id)).status, 404, 'only the rejected key offered this model');
  assert.deepEqual(proxy.chats.map(({ key }) => key), ['key-two']);
});

test('a key that expires while the proxy runs is skipped at once and leaves the catalog after the next refresh', async (t) => {
  let at = 0;
  let expired = false;
  const chats = [];
  const lines = [];
  const fetcher = async (url, init) => {
    const key = init.headers.authorization.slice('Bearer '.length);
    const { pathname } = new URL(url);
    if (pathname !== '/v1/models') chats.push(key);
    if (key === 'key-one' && expired) return Response.json({ error: { code: 'invalid_api_key', message: 'Key key-one expired.' } }, { status: 401 });
    if (pathname === '/v1/models') return Response.json(CATALOGS[key].body);
    return Response.json({ served: key });
  };
  const server = await startProxy({ keys: KEYS, proxyKey: PROXY_KEY, port: 0, fetcher, now: () => at, log: (line) => lines.push(line) });
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const chat = (model) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body: chatBody(model) });

  assert.deepEqual(await (await chat(FREE[0].id)).json(), { served: 'key-one' });
  expired = true;
  at += 60_001;
  assert.deepEqual(await (await chat(FREE[0].id)).json(), { served: 'key-two' }, 'the working key answers the same request');
  // The rejection started a refresh in the background; once it is done the dead key is out of the catalog.
  for (let i = 0; i < 50 && (await (await fetch(`${base}/v1/models`, { headers: auth })).json()).data.length !== 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual((await (await fetch(`${base}/v1/models`, { headers: auth })).json()).data, FREE.slice(0, 3));
  assert.deepEqual(await (await chat(FREE[1].id)).json(), { served: 'key-two' });
  assert.deepEqual(chats, ['key-one', 'key-one', 'key-two', 'key-two'], 'after the refresh the dead key is not asked again');
  assert.deepEqual(lines, [], 'a request the other key served is not a failure');
});

test('failed requests leave one log line each, without stored keys, control characters or the local key', async (t) => {
  const lines = [];
  let mode = 'refused';
  const chat = () => {
    if (mode === 'offline') throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) });
    if (mode === 'header') throw new TypeError('Headers.append: "Bearer key-one" is an invalid header value.');
    return Response.json(
      { error: { code: 'context_length_exceeded', type: 'invalid_request_error', message: 'Too long for key-one.\nUse key-two instead.' } },
      { status: 400 },
    );
  };
  const { base } = await launch(t, CATALOGS, chat, { log: (line) => lines.push(line), now: () => Date.UTC(2026, 11, 1) });
  const send = () => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body: chatBody(FREE[0].id) });

  assert.equal((await send()).status, 400);
  mode = 'offline';
  assert.equal((await send()).status, 502);
  mode = 'header';
  assert.equal((await send()).status, 502);
  // Mistakes of the client itself are not failures of the proxy or of CCode.
  assert.equal((await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body: chatBody('missing-free') })).status, 404);
  assert.equal((await fetch(`${base}/v1/models`)).status, 401);

  assert.deepEqual(lines, [
    '2026-12-01T00:00:00.000Z /chat/completions: HTTP 400 from CCode (context_length_exceeded | invalid_request_error | Too long for [key]. Use [key] instead.)',
    '2026-12-01T00:00:00.000Z /chat/completions: HTTP 502 from the proxy, the request to CCode failed (TypeError ENOTFOUND)',
    '2026-12-01T00:00:00.000Z /chat/completions: HTTP 502 from the proxy, the request to CCode failed (TypeError)',
  ]);
});

test('the log takes out every credential before it cuts the text, and keeps each failure on one line', async (t) => {
  const lines = [];
  const keys = ['short-secret', 'short-secret-with-long-suffix'];
  let message = '';
  let exhausted = false;
  const fetcher = async (url) => {
    if (url.endsWith('/models')) return Response.json({ data: [FREE[0]] });
    if (url.endsWith('/limits')) return Response.json({ windows: { five_hour: { remaining: 0, resets_at: '2026-12-01T05:00:00Z' } } });
    if (exhausted) return Response.json({ error: { code: 'usage_limit_reached' } }, { status: 429 });
    return Response.json({ error: { message } }, { status: 400 });
  };
  const server = await startProxy({ keys, proxyKey: PROXY_KEY, port: 0, fetcher, log: (line) => lines.push(line), now: () => Date.UTC(2026, 11, 1) });
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const send = () => fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: 'POST', headers: auth, body: chatBody(FREE[0].id) });
  const said = (line) => line.slice(line.indexOf('(') + 1, -1);

  // The longer key holds the shorter one, the local key is echoed too, and Unicode line breaks try to start a new line.
  message = `echo ${keys[1]} and ${keys[0]} and ${PROXY_KEY}\u0085next\u2028line\u2029end`;
  assert.equal((await send()).status, 400);
  assert.equal(said(lines.at(-1)), 'echo [key] and [key] and [key] next line end');

  // A key that starts just before the 400-character cut must not leave its beginning behind.
  message = `${'x'.repeat(390)} ${keys[1]} ${'y'.repeat(50)}`;
  assert.equal((await send()).status, 400);
  assert.equal(said(lines.at(-1)).length, 400);
  assert.ok(!lines.at(-1).includes('short'), lines.at(-1));

  exhausted = true;
  assert.equal((await send()).status, 429);
  assert.equal(lines.at(-1), '2026-12-01T00:00:00.000Z /chat/completions: HTTP 429 from the proxy (No upstream key is currently usable. Earliest quota reset: 2026-12-01T05:00:00.000Z.)');
  assert.equal(lines.length, 3);
});

test('stale list and detail requests answer immediately and share a background refresh', async (t) => {
  const proxy = await refreshingProxy(t);
  proxy.advance(3600_000);
  await proxy.list();
  assert.equal(proxy.models.length, 2);
  proxy.advance(1);
  const added = row('background-free');
  proxy.update({ 'key-one': { body: { data: [added] } }, 'key-two': { body: { data: [] } } });
  const started = proxy.hold();
  const listed = await proxy.list();
  await started;
  assert.deepEqual((await listed.json()).data, FREE);
  const detail = await fetch(`${proxy.base}/v1/models/${FREE[0].id}`, { headers: auth });
  assert.deepEqual(await detail.json(), FREE[0]);
  assert.equal(proxy.models.length, 4);
  const waiting = proxy.chat(added.id);
  proxy.release();
  assert.equal((await waiting).status, 200);
  assert.deepEqual((await (await proxy.list()).json()).data, [added]);
  assert.equal(proxy.models.length, 4);
});

test('a stale detail triggers refresh and background failure leaves the catalog usable', async (t) => {
  const proxy = await refreshingProxy(t);
  proxy.advance(3600_001);
  proxy.update(UNREACHABLE);
  const started = proxy.hold();
  const detail = await fetch(`${proxy.base}/v1/models/${FREE[0].id}`, { headers: auth });
  await started;
  assert.deepEqual(await detail.json(), FREE[0]);
  const waiting = proxy.chat('missing-free');
  proxy.release();
  assert.equal((await waiting).status, 404);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
});

test('failed background refreshes are throttled and later unknown chats inside the gate do not wait', async (t) => {
  const proxy = await refreshingProxy(t);
  proxy.advance(3600_001);
  proxy.update(UNREACHABLE);
  const started = proxy.hold();
  await proxy.list();
  await started;
  const waiting = proxy.chat('missing-free');
  assert.equal(proxy.models.length, 4);
  proxy.release();
  assert.equal((await waiting).status, 404);
  assert.equal((await proxy.chat('still-missing-free')).status, 404);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  await proxy.list();
  await proxy.list();
  assert.equal(proxy.models.length, 4);
});

test('disconnecting while waiting for discovery never sends an upstream chat', async (t) => {
  const proxy = await refreshingProxy(t);
  proxy.advance(60_001);
  const added = row('after-disconnect-free');
  proxy.update({ 'key-one': { body: { data: [added] } }, 'key-two': { body: { data: [] } } });
  const started = proxy.hold();
  const serverClosed = new Promise((resolve) => proxy.server.once('request', (req, res) => res.once('close', resolve)));
  const request = http.request(proxy.base + '/v1/chat/completions', { method: 'POST', headers: auth });
  request.on('error', () => {});
  request.end(chatBody(added.id));
  await started;
  request.destroy();
  await serverClosed;
  proxy.advance(60_001);
  const waiting = proxy.chat('missing-free');
  proxy.release();
  assert.equal((await waiting).status, 404);
  assert.equal(proxy.chats.length, 0);
});

test('known model chats recover keys whose startup catalog failed without waiting', async (t) => {
  const proxy = await refreshingProxy(t, { 'key-one': { body: { data: [FREE[0]] } }, 'key-two': { status: 503 } });
  proxy.advance(60_001);
  proxy.update({ 'key-one': { body: { data: [] } }, 'key-two': { body: { data: [FREE[0]] } } });
  const started = proxy.hold();
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  await started;
  assert.equal(proxy.chats[0].key, 'key-one');
  proxy.advance(60_001);
  const joined = new Promise((resolve) => proxy.server.once('request', (req) => req.once('end', () => setImmediate(resolve))));
  const waiting = proxy.chat('missing-free');
  await joined;
  proxy.release();
  assert.equal((await waiting).status, 404);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.equal(proxy.chats.at(-1).key, 'key-two');
  assert.equal(proxy.models.length, 4);
});

test('rejected catalog keys do not trigger recovery on known chats but unknown models retry them', async (t) => {
  const proxy = await refreshingProxy(t, { 'key-one': { body: { data: [FREE[0]] } } });
  proxy.advance(60_001);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  proxy.advance(60_001);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.equal(proxy.models.length, 2);
  assert.equal((await proxy.chat('missing-free')).status, 404);
  assert.equal(proxy.models.length, 4);
  proxy.advance(60_001);
  assert.equal((await proxy.chat(FREE[0].id)).status, 200);
  assert.equal(proxy.models.length, 4);
});

test('a hanging shared discovery times out and later unknown requests inside the gate return immediately', async (t) => {
  let at = 0;
  let hanging = false;
  let calls = 0;
  const { fetcher: inner } = makeFetch(CATALOGS);
  const started = deferred();
  const fetcher = async (url, init) => {
    if (!hanging || !url.endsWith('/models')) return inner(url, init);
    calls++;
    if (calls === 2) started.resolve();
    return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  };
  const { base, server } = await launch(t, CATALOGS, undefined, { fetcher, now: () => at });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  at = 60_001;
  hanging = true;
  const chat = () => fetch(base + '/v1/chat/completions', { method: 'POST', headers: auth, body: chatBody('missing-free') });
  const first = chat();
  await started.promise;
  const joined = new Promise((resolve) => server.once('request', (req) => req.once('end', () => setImmediate(resolve))));
  const second = chat();
  await joined;
  t.mock.timers.tick(15_000);
  assert.equal((await first).status, 404);
  assert.equal((await second).status, 404);
  assert.equal((await chat()).status, 404);
  assert.equal(calls, 2);
});

test('synthetic quota errors expose the recheck delay and real reset to clients', async (t) => {
  const reset = '2026-12-01T03:43:50.012Z';
  const { base } = await launch(t, CATALOGS, () => Response.json({ error: { code: 'usage_limit_reached' } }, {
    status: 429, headers: { 'x-ccode-limit-5h-remaining': '0', 'x-ccode-limit-5h-reset': reset },
  }), { now: () => Date.parse('2026-11-30T00:00:00Z') });
  const response = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: auth, body: chatBody(FREE[0].id) });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  const { error } = await response.json();
  assert.equal(error.code, 'insufficient_quota');
  assert.ok(error.message.includes(reset));
});

test('model_unavailable reaches the client without rotating keys', async (t) => {
  const { base, calls } = await launch(t, CATALOGS, () => Response.json({
    error: { type: 'permission_error', code: 'model_unavailable', message: 'secret provider text' },
  }, { status: 403 }));
  const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body: chatBody(FREE[0].id) });
  assert.equal(response.status, 403);
  const { error } = await response.json();
  assert.equal(error.code, 'model_unavailable');
  assert.match(error.message, /temporarily unavailable at CCode.*another model/);
  assert.equal(calls.chat.length, 1);
  assert.equal(calls.chat[0].key, 'key-one');
});

test('measured concurrency errors retain Retry-After and do not rotate', async (t) => {
  const { base, calls } = await launch(t, CATALOGS, () => Response.json({
    error: { message: 'Too many concurrent requests (limit 4).', type: 'rate_limit_error', code: 'concurrency_limit_exceeded' },
  }, { status: 429, headers: { 'retry-after': '1', 'x-ratelimit-reset-requests': '60s' } }));
  const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body: chatBody(FREE[0].id) });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '1');
  assert.equal((await response.json()).error.code, 'concurrency_limit_exceeded');
  assert.equal(calls.chat.length, 1);
});

const messageReply = '{"id":"msg_req_test","type":"message","role":"assistant","model":"glm-5.3-flash-free","content":[{"type":"thinking","thinking":"reason","signature":""},{"type":"text","text":"ok"}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":331,"output_tokens":33,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"cost":0.000067}}';
const messagesAuth = { 'x-api-key': PROXY_KEY };

function assertAnthropic(body, type) {
  assert.deepEqual(Object.keys(body).sort(), ['error', 'type']);
  assert.equal(body.type, 'error');
  assert.deepEqual(Object.keys(body.error).sort(), ['message', 'type']);
  assert.equal(body.error.type, type);
  assert.equal(typeof body.error.message, 'string');
}

test('Messages and token estimates forward exact bodies and only the gateway headers', async (t) => {
  for (const [route, payload] of [['messages', messageReply], ['messages/count_tokens', '{"input_tokens":16,"estimated":true}']]) {
    const { base, calls } = await launch(t, CATALOGS, () => new Response(payload, { headers: { 'content-type': 'application/json' } }));
    const raw = '{ "model": "' + FREE[0].id + '", "max_tokens": 2000, "messages": [{"role":"user","content":"héllo 世界"}], "tools":[], "thinking":{"type":"enabled","budget_tokens":1024} }';
    const response = await fetch(base + '/v1/' + route + '?beta=true', {
      method: 'POST', headers: { ...messagesAuth, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'client-beta', 'content-type': 'application/json' }, body: raw,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(await response.text(), payload);
    assert.equal(calls.chat.length, 1);
    assert.equal(calls.chat[0].path, '/v1/' + route);
    assert.equal(calls.chat[0].init.body, raw);
    assert.equal(calls.chat[0].key, 'key-one');
    assert.deepEqual(calls.chat[0].init.headers, {
      'content-type': 'application/json', authorization: 'Bearer key-one', 'user-agent': 'Bun/1.4.2',
    });
  }
});

test('Messages SSE events are passed through byte-identically', async (t) => {
  const events = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","type":"message"}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  const { base, calls } = await launch(t, CATALOGS, () => new Response(events, { status: 201, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }));
  const response = await fetch(base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody(FREE[0].id, { stream: true, max_tokens: 2000 }) });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(await response.text(), events);
  assert.equal(calls.chat[0].path, '/v1/messages');
});

test('both local credentials authenticate every route and invalid credentials use the route error shape', async (t) => {
  const { base } = await launch(t);
  for (const route of ['/v1/models', '/v1/models/' + FREE[0].id, '/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens']) {
    const options = route.includes('models') ? {} : { method: 'POST', body: chatBody(FREE[0].id) };
    for (const headers of [auth, messagesAuth]) {
      assert.equal((await fetch(base + route, { ...options, headers })).status, 200, route);
    }
    const response = await fetch(base + route, { ...options, headers: { 'x-api-key': 'wrong' } });
    assert.equal(response.status, 401);
    const body = await response.json();
    if (route.startsWith('/v1/messages')) assertAnthropic(body, 'authentication_error');
    else assert.equal(body.error.code, 'invalid_api_key');
  }
});

test('Messages local validation errors all have Anthropic shape', async (t) => {
  const { base, calls } = await launch(t);
  for (const route of ['/v1/messages', '/v1/messages/count_tokens']) {
    for (const body of ['junk', '[]', '{}', '{"model":5}']) {
      const response = await fetch(base + route, { method: 'POST', headers: messagesAuth, body });
      assert.equal(response.status, 400);
      assertAnthropic(await response.json(), 'invalid_request_error');
    }
    const method = await fetch(base + route, { headers: messagesAuth });
    assert.equal(method.status, 405);
    assert.equal(method.headers.get('allow'), 'POST');
    assertAnthropic(await method.json(), 'invalid_request_error');
    const unknown = await fetch(base + route, { method: 'POST', headers: messagesAuth, body: chatBody('missing-free') });
    assert.equal(unknown.status, 404);
    assertAnthropic(await unknown.json(), 'not_found_error');
  }
  const notFound = await fetch(base + '/v1/messages/no-such-route', { headers: messagesAuth });
  assertAnthropic(await notFound.json(), 'not_found_error');
  assert.equal(calls.chat.length, 0);
  const large = await new Promise((resolve, reject) => {
    const request = http.request(base + '/v1/messages', { method: 'POST', headers: { ...messagesAuth, 'content-length': 16 * 1024 * 1024 + 1 } }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(large.status, 413);
  assertAnthropic(large.body, 'request_too_large');
  const empty = await launch(t, { 'key-one': { body: { data: [] } }, 'key-two': { body: { data: [] } } });
  const noModels = await fetch(empty.base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody('missing-free') });
  assert.equal(noModels.status, 404);
  assertAnthropic(await noModels.json(), 'not_found_error');
});

test('Messages unknown models use the same awaited catalog refresh', async (t) => {
  let at = 0;
  const catalogs = structuredClone(CATALOGS);
  const { base, calls } = await launch(t, catalogs, undefined, { now: () => at });
  const added = row('messages-added-free');
  catalogs['key-one'] = { body: { data: [added] } };
  at = 60_001;
  const response = await fetch(base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody(added.id) });
  assert.equal(response.status, 200);
  assert.equal(calls.models.length, 4);
  assert.equal(calls.chat[0].path, '/v1/messages');
  const missing = await fetch(base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody('missing-free') });
  assert.equal(missing.status, 404);
  assertAnthropic(await missing.json(), 'not_found_error');
  assert.equal(calls.models.length, 4);
});

test('Messages upstream refusals are sanitized into Anthropic status types', async (t) => {
  for (const [status, type] of [[401, 'authentication_error'], [403, 'permission_error'], [404, 'not_found_error'], [500, 'api_error'], [529, 'overloaded_error']]) {
    const { base, calls } = await launch(t, CATALOGS, () => Response.json({ type: 'error', error: { type, message: 'secret provider prose' } }, { status }));
    const response = await fetch(base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody(FREE[0].id) });
    assert.equal(response.status, status);
    const body = await response.json();
    assertAnthropic(body, type);
    assert.ok(!JSON.stringify(body).includes('secret provider prose'));
    if (status === 403) assert.match(body.error.message, /CCode refused.*temporarily unavailable.*plan/);
    // A rejected key (401) hands the request to the next key; every other refusal is final.
    assert.equal(calls.chat.length, status === 401 ? 2 : 1);
  }
});

test('Messages network failures use sanitized Anthropic API errors', async (t) => {
  const { base } = await launch(t, CATALOGS, () => { throw new Error('provider secret'); });
  const response = await fetch(base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody(FREE[0].id) });
  assert.equal(response.status, 502);
  const body = await response.json();
  assertAnthropic(body, 'api_error');
  assert.equal(body.error.message, 'Upstream request failed');
});

test('Messages uncoded quota errors rotate and shared cooldowns produce Anthropic local 429s', async (t) => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const reset = '2026-12-01T05:06:43.461Z';
  const calls = [];
  let exhaustBoth = false;
  const { fetcher: catalogs } = makeFetch(CATALOGS);
  const fetcher = async (url, init) => {
    if (url.endsWith('/models')) return catalogs(url, init);
    const key = init.headers.authorization.slice(7);
    calls.push({ path: new URL(url).pathname, key });
    if (url.endsWith('/limits')) return Response.json({ windows: { five_hour: { used: 2, limit: 2, remaining: 0, resets_at: reset } } });
    if (key === 'key-two' && !exhaustBoth) return new Response(messageReply);
    return Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'You have reached your free 5-hour usage limit.' } }, { status: 429, headers: { 'retry-after': '17967' } });
  };
  const { base } = await launch(t, CATALOGS, undefined, { fetcher, now: () => now });
  const send = () => fetch(base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody(FREE[0].id) });
  assert.equal((await send()).status, 200);
  assert.deepEqual(calls.map(({ key, path }) => [key, path]), [['key-one', '/v1/messages'], ['key-one', '/v1/limits'], ['key-two', '/v1/messages']]);
  calls.length = 0;
  exhaustBoth = true;
  const response = await send();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  const body = await response.json();
  assertAnthropic(body, 'rate_limit_error');
  assert.ok(body.error.message.includes(reset));
  assert.ok(!body.error.message.includes('You have reached'));
  assert.deepEqual(calls.map(({ key, path }) => [key, path]), [['key-two', '/v1/messages'], ['key-two', '/v1/limits']]);
});

test('Messages concurrency errors with available credits stay terminal and retain Retry-After', async (t) => {
  const calls = [];
  const { fetcher: catalogs } = makeFetch(CATALOGS);
  const { base } = await launch(t, CATALOGS, undefined, { fetcher: async (url, init) => {
    if (url.endsWith('/models')) return catalogs(url, init);
    calls.push({ path: new URL(url).pathname, key: init.headers.authorization.slice(7) });
    if (url.endsWith('/limits')) return Response.json({ windows: { five_hour: { remaining: 1.94, resets_at: null } } });
    return Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'Too many concurrent requests (limit 4).' } }, { status: 429, headers: { 'retry-after': '1' } });
  } });
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + '/v1/messages/count_tokens', { method: 'POST', headers: messagesAuth, body: chatBody(FREE[0].id) });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '1');
    assertAnthropic(await response.json(), 'rate_limit_error');
  }
  assert.deepEqual(calls.map(({ key, path }) => [key, path]), [
    ['key-one', '/v1/messages/count_tokens'], ['key-one', '/v1/limits'], ['key-one', '/v1/messages/count_tokens'],
  ]);
});

test('disconnecting a Messages stream cancels its upstream request', async (t) => {
  const aborted = deferred();
  let signal;
  const { base } = await launch(t, CATALOGS, (init) => {
    signal = init.signal;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('event: message_start\ndata: {}\n\n'));
      signal.addEventListener('abort', () => { controller.close(); aborted.resolve(); }, { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const controller = new AbortController();
  const response = await fetch(base + '/v1/messages', { method: 'POST', headers: messagesAuth, body: chatBody(FREE[0].id, { stream: true }), signal: controller.signal });
  await response.body.getReader().read();
  controller.abort();
  await aborted.promise;
  assert.equal(signal.aborted, true);
});

test('startProxy reports a port that is already in use as EADDRINUSE', async (t) => {
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));

  const { fetcher } = makeFetch(CATALOGS);
  await assert.rejects(
    startProxy({ keys: KEYS, proxyKey: PROXY_KEY, port: blocker.address().port, fetcher }),
    { code: 'EADDRINUSE' },
  );
});
