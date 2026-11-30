import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startProxy } from '../src/proxy.mjs';

const PROXY_KEY = 'local-proxy-secret';
const KEYS = ['key-one', 'key-two'];
const auth = { authorization: `Bearer ${PROXY_KEY}` };

const row = (id, overrides = {}) => ({
  id,
  object: 'model',
  owned_by: 'ccode',
  context_window: 131072,
  max_output_tokens: 8192,
  pricing: { input: 0, output: 0, unit: 'per_1m_tokens', currency: 'USD' },
  capabilities: { streaming: true, tools: true, vision: false, structured_output: { json: true } },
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
const PAID = row('ccode-v4.1-pro', {
  pricing: { input: 1.5, output: 4, unit: 'per_1m_tokens', currency: 'USD' },
  capabilities: { streaming: true, tools: false },
});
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
    if (pathname === '/v1/chat/completions') {
      calls.chat.push({ key, init });
      return chat
        ? chat(init)
        : new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected upstream ${pathname}`);
  };
  return { fetcher, calls };
}

async function launch(t, catalogs = CATALOGS, chat) {
  const { fetcher, calls } = makeFetch(catalogs, chat);
  const server = await startProxy({ keys: KEYS, proxyKey: PROXY_KEY, port: 0, fetcher });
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
