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

test('5xx is terminal even with an explicit quota code', async () => {
  const clock = makeClock();
  const { request } = harness({
    [KEY_A]: () => quota({}, { status: 502, code: 'usage_limit_reached' }),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal((await pool.complete('{}')).status, 502);
});

for (const path of ['/chat/completions', '/messages']) {
  test(path + ': a key CCode rejects with 401 is skipped, reported and never put on cooldown', async () => {
    const clock = makeClock();
    const rejected = [];
    const invalid = { error: { code: 'invalid_api_key', message: 'Invalid API key.' } };
    const { request, calls } = harness({
      [KEY_A]: () => json(invalid, 401),
      [KEY_B]: () => json({ served: KEY_B }),
    });
    const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now, onRejected: (key) => rejected.push(key) });

    assert.equal(await served(await pool.complete('{}', { path })), KEY_B);
    assert.equal(await served(await pool.complete('{}', { path })), KEY_B);
    assert.deepEqual(rejected, [KEY_A, KEY_A]);
    assert.deepEqual(calls.map(({ key }) => key), [KEY_A, KEY_B, KEY_A, KEY_B], 'no limits lookup and no cooldown for a rejection');
  });
}

test('when every key is rejected the 401 answer is returned with its parsed body', async () => {
  const invalid = { error: { code: 'invalid_api_key', message: 'Invalid API key.' } };
  const { request } = harness({ [KEY_A]: () => json(invalid, 401), [KEY_B]: () => json(invalid, 401) });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request });

  const answer = await pool.complete('{}');
  assert.equal(answer.status, 401);
  assert.equal(pool.isLocalError(answer), false);
  assert.deepEqual(pool.errorOf(answer), invalid);
  assert.deepEqual(await answer.json(), invalid);
});

test('a rejected key next to an exhausted key yields the local 429 the client can wait for', async () => {
  const clock = makeClock();
  const { request } = harness({
    [KEY_A]: () => json({ error: { code: 'invalid_api_key' } }, 401),
    [KEY_B]: () => quota({ 'x-ccode-limit-5h-remaining': '0', 'x-ccode-limit-5h-reset': seconds(START + 60_000) }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  const answer = await pool.complete('{}');
  assert.equal(answer.status, 429);
  assert.equal(pool.isLocalError(answer), true);
  assert.equal(answer.headers.get('retry-after'), '60');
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
    [KEY_A]: (path) => path === '/limits' ? json({ windows: { weekly: { remaining: 0, resets_at: new Date(START + 600_000).toISOString() } } }) : (++aChat === 1 ? quota(headers) : json({ served: KEY_A })),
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
    if (path === '/limits') return json({ windows: { weekly: { remaining: 0 } } });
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

test('a successful streaming reservation never cools a key', async () => {
  const clock = makeClock();
  const headers = {
    'x-ccode-limit-5h-remaining': '0',
    'x-ccode-limit-5h-reset': '2026-12-01T03:43:50.012Z',
  };
  const { request } = harness({
    [KEY_A]: () => json({ served: KEY_A }, 200, headers),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });

  assert.equal(await served(await pool.complete('{}')), KEY_A);
  assert.equal(await served(await pool.complete('{}')), KEY_A);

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
      message: 'No upstream key is currently usable. Earliest quota reset: ' + new Date(START + 60_000).toISOString() + '.',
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

test('measured fractional headers and millisecond resets do not treat minute durations as cooldowns', async () => {
  const clock = makeClock();
  let count = 0;
  const reset = START + 60_012;
  const headers = {
    'x-ccode-limit-5h-remaining': '1.999937',
    'x-ccode-limit-5h-reset': new Date(START + 18_000_012).toISOString(),
    'x-ccode-limit-weekly-remaining': '4.788587',
    'x-ccode-limit-weekly-reset': '2026-12-07T11:34:55.776Z',
    'x-ccode-limit-monthly-remaining': '9.788587',
    'x-ccode-limit-monthly-reset': '2026-12-30T11:34:55.776Z',
    'x-ratelimit-limit-requests': '30', 'x-ratelimit-remaining-requests': '29',
    'x-ratelimit-reset-requests': '60s',
  };
  const { request } = harness({
    [KEY_A]: () => json({ served: KEY_A }, 200, ++count === 3 ? {
      ...headers, 'x-ccode-limit-5h-remaining': '0', 'x-ccode-limit-5h-reset': new Date(reset).toISOString(),
    } : headers),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });
  assert.equal(await served(await pool.complete('{}')), KEY_A);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
  clock.advance(60_000);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
  clock.advance(12);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

test('measured limits windows allow unused windows and select free-tier credit resets', async () => {
  const clock = makeClock();
  const windows = {
    five_hour: { used: 0, limit: 2, remaining: 2, percent: 0, resets_at: null },
    weekly: { used: 0.21135, limit: 5, remaining: 4.78865, percent: 4, resets_at: '2026-12-07T11:34:55.776Z' },
    monthly: { used: 0.21135, limit: 10, remaining: 9.78865, percent: 2, resets_at: '2026-12-30T11:34:55.776Z' },
  };
  let count = 0;
  const { request } = harness({
    [KEY_A]: (path) => path === '/limits' ? json({
      plan: 'free', windows, models: {}, limited: null,
      tiers: {
        free: { plan: 'free', windows: { ...windows, weekly: {
          used: 5, limit: 5, remaining: 0, percent: 100, resets_at: new Date(START + 120_776).toISOString(),
        } }, models: {}, limited: null },
        paid: null, topup: { plan: 'topup' },
      },
    }) : ++count === 1 ? quota() : json({ served: KEY_A }),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });
  assert.equal(await served(await pool.complete('{}')), KEY_B);
  clock.advance(120_775);
  assert.equal(await served(await pool.complete('{}')), KEY_B);
  clock.advance(1);
  assert.equal(await served(await pool.complete('{}')), KEY_A);
});

for (const [status, code, message, headers] of [
  [403, 'model_unavailable', 'Qwen 4 Max is temporarily unavailable. Please use another model for now.', {}],
  [429, 'concurrency_limit_exceeded', 'Too many concurrent requests (limit 4).', {
    'retry-after': '1', 'x-ratelimit-limit-requests': '30', 'x-ratelimit-remaining-requests': '25', 'x-ratelimit-reset-requests': '60s',
  }],
]) {
  test(`${code} is terminal with no rotation, limits lookup or cooldown`, async () => {
    const clock = makeClock();
    const body = { error: { message, type: status === 403 ? 'permission_error' : 'rate_limit_error', code } };
    const { request, calls } = harness({ [KEY_A]: () => json(body, status, headers), [KEY_B]: () => json({ served: KEY_B }) });
    const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await pool.complete('{}');
      assert.equal(answer.status, status);
      assert.deepEqual(await answer.json(), body);
      assert.equal(answer.headers.get('retry-after'), headers['retry-after'] ?? null);
    }
    assert.deepEqual(calls.map(({ key, path }) => [key, path]), [
      [KEY_A, '/chat/completions'], [KEY_A, '/chat/completions'],
    ]);
  });
}

function reservationPool(check, single = false) {
  const clock = makeClock();
  const reset = START + 14637_000;
  let first = true;
  const { request, calls } = harness({
    [KEY_A]: (path) => {
      if (path === '/limits') return check();
      if (!first) return json({ served: KEY_A });
      first = false;
      return quota({ 'x-ccode-limit-5h-remaining': '0', 'x-ccode-limit-5h-reset': new Date(reset).toISOString() });
    },
    [KEY_B]: () => json({ served: KEY_B }),
  });
  return { clock, reset, calls, pool: createKeyPool({ keys: single ? [KEY_A] : [KEY_A, KEY_B], request, now: clock.now }) };
}

test('temporary stream reservation is rechecked after a minute and credits release the key', async () => {
  const box = reservationPool(() => json({ windows: {
    five_hour: { remaining: 1.94525, resets_at: null }, weekly: { remaining: 4.7 }, monthly: { remaining: 9.7 },
  } }));
  assert.equal(await served(await box.pool.complete('{}')), KEY_B);
  box.clock.advance(59_999);
  assert.equal(await served(await box.pool.complete('{}')), KEY_B);
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 0);
  box.clock.advance(1);
  assert.equal(await served(await box.pool.complete('{}')), KEY_A);
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 1);
});

test('still-exhausted rechecks retain the cooldown, extend resets and wait another minute', async () => {
  const later = START + 20_000_000;
  const box = reservationPool(() => json({ windows: { five_hour: { remaining: 0, resets_at: new Date(later).toISOString() } } }), true);
  const initial = await box.pool.complete('{}');
  assert.equal(initial.headers.get('retry-after'), '60');
  assert.ok((await initial.json()).error.message.includes(new Date(box.reset).toISOString()));
  box.clock.advance(60_000);
  const rechecked = await box.pool.complete('{}');
  assert.equal(rechecked.status, 429);
  assert.equal(rechecked.headers.get('retry-after'), '60');
  assert.ok((await rechecked.json()).error.message.includes(new Date(later).toISOString()));
  await box.pool.complete('{}');
  box.clock.advance(59_999);
  await box.pool.complete('{}');
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 1);
  box.clock.advance(1);
  await box.pool.complete('{}');
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 2);
});

for (const [label, check] of [
  ['HTTP error', () => json({}, 503)],
  ['network error', () => { throw new Error('offline'); }],
  ['invalid JSON', () => new Response('junk')],
  ['missing windows', () => json({})],
  ['unknown remaining', () => json({ windows: { five_hour: {} } })],
]) {
  test('a failed limits recheck (' + label + ') keeps cooldown and is throttled', async () => {
    const box = reservationPool(check);
    await box.pool.complete('{}');
    box.clock.advance(60_000);
    assert.equal(await served(await box.pool.complete('{}')), KEY_B);
    await box.pool.complete('{}');
    assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 1);
    box.clock.advance(60_000);
    await box.pool.complete('{}');
    assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 2);
  });
}

test('concurrent requests share one per-key limits recheck', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const box = reservationPool(() => pending);
  await box.pool.complete('{}');
  box.clock.advance(60_000);
  const first = box.pool.complete('{}');
  const second = box.pool.complete('{}');
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 1);
  release(json({ windows: { five_hour: { remaining: 1.94504 } } }));
  assert.equal(await served(await first), KEY_A);
  assert.equal(await served(await second), KEY_A);
});

test('a hanging shared limits check times out once and aborted waiters leave immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const box = reservationPool(() => new Promise(() => {}));
  await box.pool.complete('{}');
  box.clock.advance(60_000);
  const healthy = box.pool.complete('{}');
  const controller = new AbortController();
  const waiting = box.pool.complete('{}', { signal: controller.signal });
  const rejected = assert.rejects(waiting, /client gone/);
  controller.abort(new Error('client gone'));
  await rejected;
  const already = new AbortController();
  already.abort(new Error('already gone'));
  await assert.rejects(box.pool.complete('{}', { signal: already.signal }), /already gone/);
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 1);
  box.clock.advance(15_000);
  t.mock.timers.tick(15_000);
  assert.equal(await served(await healthy), KEY_B);
  await box.pool.complete('{}');
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 1);
});

test('quota-error limits lookup is bounded by the same timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = makeClock();
  let limitCalls = 0;
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], now: clock.now, request: async (path, key) => {
    if (path === '/limits') { limitCalls++; return new Promise(() => {}); }
    if (key === KEY_A) return quota({ 'retry-after': '14637' });
    return json({ served: KEY_B });
  } });
  const pending = pool.complete('{}');
  // Flush response-body parsing before advancing its lookup timer.
  for (let i = 0; i < 20 && !limitCalls; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(limitCalls, 1);
  t.mock.timers.tick(15_000);
  assert.equal(await served(await pending), KEY_B);
});

test('an old credits-available recheck cannot clear a newer in-flight quota error', async () => {
  const clock = makeClock();
  let chats = 0;
  let finishChat;
  let finishCheck;
  const lateChat = new Promise((resolve) => { finishChat = resolve; });
  const lateCheck = new Promise((resolve) => { finishCheck = resolve; });
  const headers = { 'x-ccode-limit-5h-remaining': '0', 'x-ccode-limit-5h-reset': new Date(START + 600_000).toISOString() };
  const { request, calls } = harness({
    [KEY_A]: (path) => path === '/limits' ? lateCheck : ++chats === 1 ? lateChat : quota(headers),
    [KEY_B]: () => json({ served: KEY_B }),
  });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });
  const inflight = pool.complete('{}');
  assert.equal(await served(await pool.complete('{}')), KEY_B);
  clock.advance(60_000);
  const rechecking = pool.complete('{}');
  assert.equal(calls.filter(({ path }) => path === '/limits').length, 1);
  finishChat(quota(headers));
  assert.equal(await served(await inflight), KEY_B);
  finishCheck(json({ windows: { five_hour: { remaining: 1.94 } } }));
  assert.equal(await served(await rechecking), KEY_B);
  assert.equal(await served(await pool.complete('{}')), KEY_B);
  assert.equal(chats, 2);
});

test('reaching the reset ends a cooldown without asking limits', async () => {
  const box = reservationPool(() => { throw new Error('must not check'); });
  await box.pool.complete('{}');
  box.clock.advance(14637_000);
  assert.equal(await served(await box.pool.complete('{}')), KEY_A);
  assert.equal(box.calls.filter(({ path }) => path === '/limits').length, 0);
});

for (const path of ['/chat/completions', '/messages', '/messages/count_tokens']) {
  test(path + ' classifies an uncoded 429 from limits and preserves the selected path', async () => {
    const clock = makeClock();
    const reset = new Date(START + 600_000).toISOString();
    const { request, calls } = harness({
      [KEY_A]: (route) => route === '/limits'
        ? json({ windows: { five_hour: { remaining: 0, resets_at: reset } } })
        : json({ type: 'error', error: { type: 'rate_limit_error', message: 'opaque prose' } }, 429, { 'retry-after': '17967' }),
      [KEY_B]: () => json({ served: KEY_B }),
    });
    const pool = createKeyPool({ keys: [KEY_A, KEY_B], request, now: clock.now });
    assert.equal(await served(await pool.complete('{}', { path })), KEY_B);
    assert.equal(await served(await pool.complete('{}', { path })), KEY_B);
    assert.deepEqual(calls.map(({ key, path: route }) => [key, route]), [[KEY_A, path], [KEY_A, '/limits'], [KEY_B, path], [KEY_B, path]]);
  });
}

for (const [label, limits] of [
  ['available credits', () => json({ windows: { five_hour: { remaining: 1.94 } } })],
  ['HTTP failure', () => json({}, 503)],
  ['network failure', () => { throw new Error('offline'); }],
  ['unusable body', () => new Response('junk')],
]) {
  test('uncoded 429 with ' + label + ' stays terminal without reading message prose', async () => {
    const body = { type: 'error', error: { type: 'rate_limit_error', message: 'You have reached your free 5-hour usage limit.' } };
    const { request, calls } = harness({ [KEY_A]: (path) => path === '/limits' ? limits() : json(body, 429, { 'retry-after': '1' }) });
    const pool = createKeyPool({ keys: [KEY_A, KEY_B], request });
    for (let i = 0; i < 2; i++) {
      const answer = await pool.complete('{}', { path: '/messages' });
      assert.equal(answer.status, 429);
      assert.equal(answer.headers.get('retry-after'), '1');
      assert.deepEqual(await answer.json(), body);
    }
    assert.deepEqual(calls.map(({ path }) => path), ['/messages', '/limits', '/messages']);
  });
}

test('uncoded 429 storms share limits per key and cache answers for five seconds', async () => {
  const clock = makeClock();
  let release;
  let began;
  const started = new Promise((resolve) => { began = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  let limitsCalls = 0;
  const { request } = harness({ [KEY_A]: (path) => {
    if (path === '/limits') {
      limitsCalls++;
      began();
      return limitsCalls === 1 ? pending : json({ windows: { five_hour: { remaining: 1.94 } } });
    }
    return json({ type: 'error', error: { type: 'rate_limit_error', message: 'Too many concurrent requests (limit 4).' } }, 429, { 'retry-after': '1' });
  } });
  const pool = createKeyPool({ keys: [KEY_A], request, now: clock.now });
  const storm = Array.from({ length: 8 }, () => pool.complete('{}', { path: '/messages' }));
  await started;
  assert.equal(limitsCalls, 1);
  release(json({ windows: { five_hour: { remaining: 1.94 } } }));
  for (const response of await Promise.all(storm)) {
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '1');
  }
  assert.equal(limitsCalls, 1);
  clock.advance(4999);
  await pool.complete('{}', { path: '/messages/count_tokens' });
  assert.equal(limitsCalls, 1);
  clock.advance(1);
  await pool.complete('{}', { path: '/messages' });
  assert.equal(limitsCalls, 2);
});

test('Messages non-429 refusals stay terminal even with quota-like types', async () => {
  const { request, calls } = harness({ [KEY_A]: () => quota({}, { status: 403 }) });
  const pool = createKeyPool({ keys: [KEY_A, KEY_B], request });
  const response = await pool.complete('{}', { path: '/messages' });
  assert.equal(response.status, 403);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/messages');
});

test('uncoded Messages quota without reset uses Retry-After provisionally', async () => {
  const clock = makeClock();
  const { request } = harness({ [KEY_A]: (path) => path === '/limits'
    ? json({ windows: { five_hour: { remaining: 0, resets_at: null } } })
    : json({ type: 'error', error: { type: 'rate_limit_error', message: 'opaque' } }, 429, { 'retry-after': '17967' }),
  });
  const pool = createKeyPool({ keys: [KEY_A], request, now: clock.now });
  const answer = await pool.complete('{}', { path: '/messages' });
  assert.equal(answer.status, 429);
  assert.equal(answer.headers.get('retry-after'), '60');
  assert.ok((await answer.json()).error.message.includes(new Date(START + 17967_000).toISOString()));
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
