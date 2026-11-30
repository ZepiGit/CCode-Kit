import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeyPool } from '../src/key-pool.mjs';

const START = 1_700_000_000_000;
const KEY_A = 'sk-private-alpha';
const KEY_B = 'sk-private-beta';

function makeClock() {
  let value = START;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
    },
  };
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const seconds = (at) => String(Math.floor(at / 1000));
const served = async (response) => (await response.json()).served;

function quota(headers = {}, { status = 429, code = 'usage_limit_reached', message = 'Usage limit reached.' } = {}) {
  return json({ error: { code, type: code, message } }, status, headers);
}

function harness(handlers) {
  const calls = [];
  const request = async (path, key, options) => {
    calls.push({ path, key, options });
    assert.ok(handlers[key], `unexpected key ${key}`);
    return handlers[key](path, options);
  };
  return { request, calls };
}

test('plan restriction is returned intact and never rotates', async () => {
  const clock = makeClock();
  const body = {
    error: {
      code: 'plan_required',
      type: 'invalid_request_error',
      message: 'Your plan quota is not available; upgrade your plan.',
    },
  };
  const { request } = harness({ [KEY_A]: () => json(body, 403, { 'retry-after': '30' }) });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  const first = await pool.complete('{"model":"m"}');
  assert.equal(first.status, 403);
  assert.equal(first.headers.get('retry-after'), '30');
  assert.deepEqual(await first.json(), body);

  assert.equal((await pool.complete('{"model":"m"}')).status, 403);
});

test('generic rate limit is terminal even with quota headers', async () => {
  const clock = makeClock();
  const headers = {
    'retry-after': '10',
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': seconds(START + 60_000),
  };
  const { request } = harness({
    [KEY_A]: () =>
      json({ error: { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: 'Too many requests.' } }, 429, headers),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal((await pool.complete('{}')).status, 429);
  assert.equal((await pool.complete('{}')).status, 429);
});

test('401 and 5xx are terminal even with an explicit quota code', async () => {
  const clock = makeClock();
  const responses = [
    quota({}, { status: 401, code: 'usage_limit_reached' }),
    quota({}, { status: 502, code: 'usage_limit_reached' }),
  ];
  let index = 0;
  const { request } = harness({
    [KEY_A]: () => responses[index++],
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal((await pool.complete('{}')).status, 401);
  assert.equal((await pool.complete('{}')).status, 502);
});

test('403 honors only usage_limit_reached', async () => {
  const clock = makeClock();
  const headers = {
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': seconds(START + 60_000),
  };
  let aChat = 0;
  const { request } = harness({
    [KEY_A]: (path) =>
      path === '/limits'
        ? json({ plan: 'free', windows: {} })
        : ++aChat === 1
          ? quota(headers, { status: 403, code: 'insufficient_quota' })
          : quota(headers, { status: 403, code: 'usage_limit_reached' }),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  const rejected = await pool.complete('{}');
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error.code, 'insufficient_quota');

  assert.equal(await served(await pool.complete('{}')), KEY_B);
});

test('quota exhaustion falls through and the cooldown expires at reset', async () => {
  const clock = makeClock();
  const headers = {
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': seconds(START + 60_000),
  };
  let aChat = 0;
  const { request } = harness({
    [KEY_A]: () => (++aChat === 1 ? quota(headers) : json({ served: KEY_A })),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_B);
  assert.equal(await served(await pool.complete('{}')), KEY_B);

  clock.advance(60_001);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('cooldown uses the latest reset across exhausted windows', async () => {
  const clock = makeClock();
  const headers = {
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': seconds(START + 60_000),
    'x-ccode-limit-weekly-remaining': '-1',
    'x-ccode-limit-weekly-reset': seconds(START + 600_000),
  };
  let aChat = 0;
  const { request } = harness({
    [KEY_A]: () => (++aChat === 1 ? quota(headers) : json({ served: KEY_A })),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_B);

  clock.advance(60_001);
  assert.equal(await served(await pool.complete('{}')), KEY_B);

  clock.advance(540_000);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('concurrent responses cannot shorten an active cooldown', async () => {
  const clock = makeClock();
  let aCalls = 0;
  let resolveLate;
  const late = new Promise((resolve) => {
    resolveLate = resolve;
  });
  const request = async (path, key) => {
    if (key === KEY_B) return json({ served: KEY_B });
    aCalls += 1;
    if (aCalls === 1) {
      return quota({
        'x-ccode-limit-weekly-remaining': '0',
        'x-ccode-limit-weekly-reset': seconds(START + 600_000),
      });
    }
    if (aCalls === 2) return late;
    return json({ served: KEY_A });
  };
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  const first = pool.complete('{}');
  const second = pool.complete('{}');
  await first;
  resolveLate(
    quota({
      'x-ccode-limit-weekly-remaining': '0',
      'x-ccode-limit-weekly-reset': seconds(START + 60_000),
    }),
  );
  await second;

  clock.advance(60_001);
  assert.equal(await served(await pool.complete('{}')), KEY_B);

  clock.advance(540_000);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('success headers carry a cooldown until reset', async () => {
  const clock = makeClock();
  const headers = {
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': seconds(START + 30_000),
  };
  const { request } = harness({
    [KEY_A]: () => json({ served: KEY_A }, 200, headers),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_A);
  assert.equal(await served(await pool.complete('{}')), KEY_B);

  clock.advance(30_001);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('insufficient credits without reset skips only this request', async () => {
  const clock = makeClock();
  let aChat = 0;
  const { request } = harness({
    [KEY_A]: (path) =>
      path === '/limits'
        ? json({ plan: 'free', windows: { five_hour: { remaining: 0, resets_at: null } } })
        : ++aChat === 1
          ? json({ error: { code: 'insufficient_credits', message: 'Insufficient credits' } }, 402)
          : json({ served: KEY_A }),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_B);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('quota error without complete headers uses /limits and prefers tiers.free', async () => {
  const clock = makeClock();
  let aChat = 0;
  const { request, calls } = harness({
    [KEY_A]: (path) => {
      if (path === '/limits') {
        return json({
          plan: 'paid',
          windows: { five_hour: { remaining: 0, resets_at: new Date(START + 30_000).toISOString() } },
          tiers: {
            free: {
              windows: {
                five_hour: { remaining: 0, resets_at: new Date(START + 120_000).toISOString() },
                weekly: { remaining: 9, resets_at: new Date(START + 900_000).toISOString() },
              },
            },
            topup: { windows: { five_hour: { remaining: 0, resets_at: new Date(START + 999_000).toISOString() } } },
          },
        });
      }
      return ++aChat === 1 ? quota() : json({ served: KEY_A });
    },
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_B);
  const limitCall = calls.find((call) => call.path === '/limits');
  assert.equal(limitCall.key, KEY_A);
  assert.equal(limitCall.options.method, 'GET');

  clock.advance(31_000);
  assert.equal(await served(await pool.complete('{}')), KEY_B);

  clock.advance(90_000);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('quota error with no reset data falls back to Retry-After', async () => {
  const clock = makeClock();
  let aChat = 0;
  const { request } = harness({
    [KEY_A]: (path) =>
      path === '/limits' ? json({ plan: 'free', windows: {} }) : ++aChat === 1 ? quota({ 'retry-after': '45' }) : json({ served: KEY_A }),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_B);
  clock.advance(44_000);
  assert.equal(await served(await pool.complete('{}')), KEY_B);

  clock.advance(2_000);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('a past reset never creates a cooldown', async () => {
  const clock = makeClock();
  const headers = {
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': seconds(START - 10_000),
  };
  let aChat = 0;
  const { request } = harness({
    [KEY_A]: (path) =>
      path === '/limits'
        ? json({
            plan: 'free',
            windows: { five_hour: { remaining: 0, resets_at: new Date(START - 5_000).toISOString() } },
          })
        : ++aChat === 1
          ? quota(headers)
          : json({ served: KEY_A }),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_B);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('all exhausted keys yield a local 429 with nearest Retry-After and no key leak', async () => {
  const clock = makeClock();
  const { request } = harness({
    [KEY_A]: () =>
      quota({
        'x-ccode-limit-5h-remaining': '0',
        'x-ccode-limit-5h-reset': seconds(START + 60_000),
      }),
    [KEY_B]: () =>
      quota({
        'x-ccode-limit-weekly-remaining': '0',
        'x-ccode-limit-weekly-reset': seconds(START + 120_000),
      }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  const result = await pool.complete('{}');
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('retry-after'), '60');
  const text = await result.text();
  assert.ok(!text.includes(KEY_A));
  assert.ok(!text.includes(KEY_B));
  assert.deepEqual(JSON.parse(text), {
    error: {
      message: 'No upstream key is currently usable.',
      type: 'insufficient_quota',
      code: 'insufficient_quota',
    },
  });
});

test('no Retry-After when any candidate was only skipped for this request', async () => {
  const clock = makeClock();
  const skipped = (path) =>
    path === '/limits'
      ? json({ plan: 'free', windows: {} })
      : json({ error: { code: 'insufficient_credits', message: 'Insufficient credits' } }, 402);
  const { request } = harness({ [KEY_A]: skipped, [KEY_B]: skipped });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  const result = await pool.complete('{}');
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('retry-after'), null);
});

test('402 with an explicit non-quota code is returned unchanged', async () => {
  const clock = makeClock();
  const headers = {
    'retry-after': '30',
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': seconds(START + 60_000),
  };
  const body = { error: { code: 'payment_required', message: 'Payment required' } };
  const { request } = harness({
    [KEY_A]: () => json(body, 402, headers),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  const result = await pool.complete('{}');
  assert.equal(result.status, 402);
  assert.deepEqual(await result.json(), body);
  assert.equal((await pool.complete('{}')).status, 402);
});

test('message prose alone never classifies as quota', async () => {
  const clock = makeClock();
  const { request } = harness({
    [KEY_A]: () => json({ error: { message: 'Insufficient credits' } }, 402),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal((await pool.complete('{}')).status, 402);
});

test('allowedKeys restricts candidates without touching other keys', async () => {
  const clock = makeClock();
  const { request } = harness({
    [KEY_A]: () => json({ served: KEY_A }),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}', { allowedKeys: new Set([KEY_B]) })), KEY_B);
  const none = await pool.complete('{}', { allowedKeys: new Set() });
  assert.equal(none.status, 429);
  assert.equal(none.headers.get('retry-after'), null);
});

test('passes the exact signal and body, and returns the success object untouched', async () => {
  const clock = makeClock();
  const controller = new AbortController();
  const upstream = json({ served: KEY_A });
  const { request, calls } = harness({ [KEY_A]: () => upstream });
  const pool = createKeyPool({ keys: [KEY_A], request, now: clock.now });
  const body = '{"model":"x","messages":[]}';

  const result = await pool.complete(body, { signal: controller.signal });
  assert.equal(result, upstream);
  assert.equal(calls[0].path, '/chat/completions');
  assert.equal(calls[0].key, KEY_A);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body, body);
  assert.equal(calls[0].options.headers['content-type'], 'application/json');
});

test('an oversized never-closing error body is bounded and does not hang', async () => {
  const clock = makeClock();
  const chunk = new Uint8Array(8192).fill(120);
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(chunk);
    },
    cancel() {},
  });
  const response = new Response(stream, {
    status: 429,
    headers: { 'content-type': 'application/json' },
  });
  const { request } = harness({ [KEY_A]: () => response });
  const pool = createKeyPool({ keys: [KEY_A], request, now: clock.now });

  const result = await pool.complete('{}');
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('content-type'), 'application/json');
});
