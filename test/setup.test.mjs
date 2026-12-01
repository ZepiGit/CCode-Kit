import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { portInUse, prepareBackground, runSetup, waitForBackground, waitForProxy } from '../src/setup.mjs';

const PROXY_KEY = `cckit_${'a1'.repeat(32)}`;
const MODELS = ['ccode-v4.1-flash-free', 'grok-4.7-fast-free', 'glm-5.3-flash-free'].map((id) => ({
  id,
  context_window: 131072,
}));
const OK = { ok: true, modelCount: 3 };
const REJECTED = { ok: false, status: 401, code: 'invalid_api_key' };

const KEY_PROMPT = 'CCode API key (input is hidden): ';
const AUTOSTART_QUESTION = 'Start the proxy automatically in the background at system startup?';
const YES = 'Yes, start it automatically';
const NO = "No thanks, I'll handle that myself.";

const SECRETS = {
  a: 'ccode-secret-AAAA1111',
  b: 'ccode-secret-BBBB2222',
  c: 'ccode-secret-CCCC3333',
};

// The script lists what the user does, in order: { secret }, { select: <label> } or
// { multiselect: [<labels>] }. Choosing by label proves the label exists in the menu.
function fakePrompter(script, { interactive = false } = {}) {
  const steps = [...script];
  const asked = [];
  const next = (kind, question, options) => {
    asked.push({ kind, question, options });
    const step = steps.shift();
    assert.ok(step && kind in step, `unexpected ${kind} prompt: ${question}`);
    return step[kind];
  };
  const pick = (question, options, label) => {
    const option = options.find((candidate) => candidate.label === label);
    assert.ok(option, `no option "${label}" in: ${options.map((candidate) => candidate.label).join(' | ')}`);
    return option;
  };
  return {
    interactive,
    asked,
    remaining: () => steps.length,
    async secret(question) {
      return next('secret', question);
    },
    async select(question, options) {
      return pick(question, options, next('select', question, options)).value;
    },
    async multiselect(question, options) {
      const labels = next('multiselect', question, options);
      for (const label of labels) pick(question, options, label);
      return options.filter((option) => labels.includes(option.label)).map((option) => option.value);
    },
  };
}

function fakeState(initial = {}) {
  const keys = { ...initial };
  const added = [];
  return {
    keys,
    added,
    loadState: async () => ({ version: 1, proxyKey: PROXY_KEY, keys: { ...keys } }),
    listKeys: async () => Object.keys(keys),
    async addKey(label, secret) {
      assert.ok(!Object.hasOwn(keys, label), `label ${label} used twice`);
      keys[label] = secret;
      added.push(label);
    },
  };
}

function fakeProxy({ checks = [], catalog = { models: MODELS, failedKeyCount: 0 }, discoverError } = {}) {
  const queue = [...checks];
  const calls = { check: [], discover: [] };
  return {
    calls,
    async checkKey(key) {
      calls.check.push(key);
      const result = queue.shift();
      assert.ok(result, 'unexpected checkKey call');
      return result;
    },
    async discoverModels(keys) {
      calls.discover.push(keys);
      if (discoverError) throw discoverError;
      return catalog;
    },
  };
}

function fakeAutostart({ supported = true, reason, enabled = false, port, enableError } = {}) {
  const calls = [];
  return {
    calls,
    support: async () => (supported ? { supported: true } : { supported: false, reason }),
    status: async () => ({ enabled, running: enabled, port }),
    async stop() { calls.push('stop'); },
    async enable(options) {
      calls.push(options);
      if (enableError) throw enableError;
    },
    logHint: () => 'Output goes to the journal: journalctl --user -u ccode-kit',
  };
}

const entry = (id, label, flags = {}) => ({
  id,
  label,
  detected: true,
  configured: false,
  path: `/cfg/${id}.json`,
  ...flags,
});

function fakeHarnesses({ entries = [], results = {}, errors = {} } = {}) {
  const calls = [];
  return {
    calls,
    list: async () => entries,
    async add(id, options) {
      calls.push({ id, options });
      if (errors[id]) throw errors[id];
      return results[id] ?? { path: `/cfg/${id}.json`, changed: true };
    },
  };
}

// A run that already has one stored key and answers every question with its first
// choice unless told otherwise.
async function run({
  script,
  keys = {},
  proxy = fakeProxy(),
  autostart = fakeAutostart(),
  harnesses = fakeHarnesses(),
  port = 8467,
  interactive = false,
  env = {},
  ready = async () => true,
  checkPort = async () => false,
}) {
  const lines = [];
  const prompter = fakePrompter(script, { interactive });
  const state = fakeState(keys);
  const code = await runSetup({
    port,
    prompter,
    out: (line) => lines.push(line),
    state,
    proxy,
    autostart,
    harnesses,
    waitForProxy: ready,
    checkPort,
    env,
  });
  return { code, lines, output: lines.join('\n'), prompter, state, proxy, autostart, harnesses };
}

const labels = (question) => question.options.map((option) => option.label);
const finishWithoutExtras = [{ select: 'Continue' }, { select: NO }];

test('first run asks for a key straight away, then offers exactly Add another key / Continue', async () => {
  const { code, prompter, state, proxy, output } = await run({
    script: [
      { secret: SECRETS.a },
      { select: 'Add another key' },
      { secret: SECRETS.b },
      { select: 'Continue' },
      { select: NO },
    ],
    proxy: fakeProxy({ checks: [OK, OK] }),
  });

  assert.equal(code, 0);
  assert.equal(prompter.asked[0].kind, 'secret');
  assert.equal(prompter.asked[0].question, KEY_PROMPT);
  assert.deepEqual(labels(prompter.asked[1]), ['Add another key', 'Continue']);
  assert.deepEqual(state.keys, { 'key-1': SECRETS.a, 'key-2': SECRETS.b });
  assert.match(output, /^Step 1 of 3 — CCode API keys$/m);
  assert.match(output, /^Key saved as "key-1"\. 3 free models available\.$/m);
  assert.match(output, /^Key saved as "key-2"\. 3 free models available\.$/m);
  assert.deepEqual(proxy.calls.discover, [[SECRETS.a, SECRETS.b]]);
});

test('stored keys are listed with their labels and the menu comes first', async () => {
  const { code, prompter, output, proxy } = await run({
    keys: { work: SECRETS.a, home: SECRETS.b },
    script: finishWithoutExtras,
  });

  assert.equal(code, 0);
  assert.equal(prompter.asked[0].kind, 'select');
  assert.match(output, /^2 keys already stored: work, home\.$/m);
  assert.deepEqual(proxy.calls.check, []);
});

test('a key CCode rejects is not stored, takes no label, and is never printed', async () => {
  const { code, state, output, prompter } = await run({
    script: [
      { secret: SECRETS.a },
      { select: 'Add another key' },
      { secret: SECRETS.b },
      { select: 'Continue' },
      { select: NO },
    ],
    proxy: fakeProxy({ checks: [REJECTED, OK] }),
  });

  assert.equal(code, 0);
  assert.deepEqual(state.keys, { 'key-1': SECRETS.b });
  assert.match(output, /CCode rejected this key \(HTTP 401, invalid_api_key\)\. It was not stored\./);
  assert.deepEqual(labels(prompter.asked[1]), ['Add another key', 'Continue']);
});

test('an empty entry or a key with an invisible character goes back to the menu without asking CCode', async () => {
  const { code, state, output, proxy } = await run({
    script: [
      { secret: '' },
      { select: 'Add another key' },
      { secret: `${SECRETS.a}\u200b` },
      { select: 'Add another key' },
      { secret: SECRETS.b },
      { select: 'Continue' },
      { select: NO },
    ],
    proxy: fakeProxy({ checks: [OK] }),
  });

  assert.equal(code, 0);
  assert.deepEqual(state.keys, { 'key-1': SECRETS.b });
  assert.deepEqual(proxy.calls.check, [SECRETS.b]);
  assert.match(output, /^API key is empty\. Nothing was stored\.$/m);
  assert.match(output, /^API key must not contain whitespace, control characters or non-ASCII characters\. Nothing was stored\.$/m);
});

test('a key that could not be checked is stored with a warning', async () => {
  const cases = [
    [{ ok: false, code: 'network_error' }, /could not connect/],
    [{ ok: false, code: 'timeout' }, /request timed out/],
    [{ ok: false, status: 503, code: 'server_error' }, /HTTP 503, server_error/],
    [{ ok: false, code: 'invalid_catalog' }, /unusable response/],
    // The proxy treats these two as temporary too, so they are no rejection.
    [{ ok: false, status: 429, code: 'rate_limit_exceeded' }, /HTTP 429, rate_limit_exceeded/],
    [{ ok: false, status: 408 }, /HTTP 408/],
  ];
  for (const [check, reason] of cases) {
    const { code, state, output } = await run({
      script: [{ secret: SECRETS.a }, ...finishWithoutExtras],
      proxy: fakeProxy({ checks: [check] }),
    });
    assert.equal(code, 0);
    assert.deepEqual(state.keys, { 'key-1': SECRETS.a });
    assert.match(output, /Key saved as "key-1"\. Warning: it could not be checked/);
    assert.match(output, reason);
  }
});

test('a key value that is already stored is not stored again', async () => {
  const { code, state, output, proxy } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Add another key' }, { secret: SECRETS.a }, ...finishWithoutExtras],
  });

  assert.equal(code, 0);
  assert.deepEqual(state.keys, { 'key-1': SECRETS.a });
  assert.deepEqual(state.added, []);
  assert.match(output, /That key is already stored as "key-1"\. Nothing was added\./);
  assert.deepEqual(proxy.calls.check, []);
});

test('new keys take the first free key-N label', async () => {
  const { state } = await run({
    keys: { 'key-1': SECRETS.a, 'key-3': SECRETS.b },
    script: [{ select: 'Add another key' }, { secret: SECRETS.c }, ...finishWithoutExtras],
    proxy: fakeProxy({ checks: [OK] }),
  });
  assert.deepEqual(Object.keys(state.keys), ['key-1', 'key-3', 'key-2']);
});

test('Continue with no stored key stops with exit code 1 and asks nothing more', async () => {
  const { code, output, prompter, proxy, autostart, harnesses } = await run({
    script: [{ secret: SECRETS.a }, { select: 'Continue' }],
    proxy: fakeProxy({ checks: [REJECTED] }),
  });

  assert.equal(code, 1);
  assert.match(output, /^Setup stopped: no API key stored\. Run "cckit setup" again when you have one\.$/m);
  assert.equal(prompter.remaining(), 0);
  assert.deepEqual(proxy.calls.discover, []);
  assert.deepEqual(autostart.calls, []);
  assert.deepEqual(harnesses.calls, []);
  assert.doesNotMatch(output, /Step 2 of 3/);
});

test('a total discovery failure prints the error and exits 1 before steps 2 and 3', async () => {
  const error = new Error('model discovery failed for all 1 key(s): HTTP 401 (invalid_api_key)');
  const { code, output, autostart, harnesses } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }],
    proxy: fakeProxy({ discoverError: error }),
  });

  assert.equal(code, 1);
  assert.match(output, /model discovery failed for all 1 key\(s\): HTTP 401 \(invalid_api_key\)/);
  assert.doesNotMatch(output, /Step 2 of 3/);
  assert.deepEqual(autostart.calls, []);
  assert.deepEqual(harnesses.calls, []);
});

test('step 2 offers exactly the two options and enables autostart on yes', async () => {
  const { code, prompter, autostart, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: YES }],
  });

  const question = prompter.asked.at(-1);
  assert.equal(question.question, AUTOSTART_QUESTION);
  assert.deepEqual(labels(question), [YES, NO]);
  assert.equal(question.options[0].hint, 'it starts when you log in');

  assert.equal(code, 0);
  assert.deepEqual(autostart.calls, [{ port: 8467 }]);
  assert.match(output, /^Step 2 of 3 — Start automatically$/m);
  assert.match(output, /Autostart is on: the proxy is running and starts when you log in\./);
  assert.match(output, /^ {2}Proxy {6}running in the background, starts automatically$/m);
});

test('answering no leaves autostart alone and says how to start the proxy', async () => {
  const { code, autostart, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: finishWithoutExtras,
  });

  assert.equal(code, 0);
  assert.deepEqual(autostart.calls, []);
  assert.match(output, /^Start the proxy yourself with: cckit start$/m);
  assert.match(output, /^ {2}Proxy {6}not running — start it with: cckit start$/m);
  assert.match(output, /^ {2}cckit start {22}Start the proxy in the foreground$/m);
});

test('without autostart support the reason is printed and no question is asked', async () => {
  const reason = 'systemd is not running in this WSL distribution.';
  const { code, autostart, output, prompter } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }],
    autostart: fakeAutostart({ supported: false, reason }),
  });

  assert.equal(code, 0);
  assert.equal(prompter.remaining(), 0);
  assert.ok(prompter.asked.every((question) => question.question !== AUTOSTART_QUESTION));
  assert.deepEqual(autostart.calls, []);
  assert.match(output, new RegExp(`^${reason.replaceAll('.', '\\.')}\\nStart the proxy yourself with: cckit start$`, 'm'));
});

test('an already enabled autostart is re-enabled without a question', async () => {
  const { code, autostart, output, prompter } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }],
    autostart: fakeAutostart({ enabled: true, port: 8467 }),
  });

  assert.equal(code, 0);
  assert.equal(prompter.remaining(), 0);
  assert.deepEqual(autostart.calls, ['stop', { port: 8467 }]);
  assert.match(output, /Autostart is already enabled\. Restarting the proxy to pick up your keys\./);
  assert.doesNotMatch(output, /moves from port/);
});

test('re-enabling on another port says so', async () => {
  const { autostart, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }],
    autostart: fakeAutostart({ enabled: true, port: 9000 }),
  });

  assert.deepEqual(autostart.calls, ['stop', { port: 8467 }]);
  assert.match(output, /The background proxy moves from port 9000 to port 8467\./);
});

test('a throwing support or status check never stops the wizard', async () => {
  const broken = fakeAutostart();
  broken.support = async () => {
    throw new Error('systemctl is not installed');
  };
  const unsupported = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }],
    autostart: broken,
  });
  assert.equal(unsupported.code, 0);
  assert.match(unsupported.output, /^systemctl is not installed\nStart the proxy yourself with: cckit start$/m);

  const unreadable = fakeAutostart();
  unreadable.status = async () => {
    throw new Error('cannot read the unit');
  };
  const asked = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: YES }],
    autostart: unreadable,
  });
  assert.equal(asked.code, 0);
  assert.deepEqual(unreadable.calls, [{ port: 8467 }]);
});

test('busy ports prevent wizard registration and still finish the remaining steps', async () => {
  for (const enabled of [false, true]) {
    const checked = [];
    const { code, output, autostart } = await run({
      keys: { 'key-1': SECRETS.a },
      script: enabled ? [{ select: 'Continue' }] : [{ select: 'Continue' }, { select: YES }],
      autostart: fakeAutostart({ enabled }),
      checkPort: async (port) => { checked.push(port); return true; },
      ready: async () => { throw new Error('must not probe'); },
    });
    assert.equal(code, 0);
    assert.deepEqual(checked, [8467]);
    assert.deepEqual(autostart.calls, enabled ? ['stop'] : []);
    assert.match(output, /Port 8467 is already in use by another program/);
    assert.match(output, /Ctrl-C/);
    assert.match(output, /Step 3 of 3 — Coding assistants/);
    assert.match(output, /Setup complete/);
    assert.match(output, /Proxy {6}not running/);
    if (enabled) assert.match(output, /Autostart stays enabled.*cckit restart/);
    else assert.match(output, /Nothing was written or registered/);
  }
});

test('port checks distinguish accepted TCP connections from refused connections', async (t) => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await portInUse(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await portInUse(port), false);
});

test('bind checks return busy only for EADDRINUSE and close successful binds', async () => {
  for (const code of ['EADDRINUSE', 'EACCES', null]) {
    let errorHandler;
    let closed = false;
    const pending = portInUse(9100, { createServer: () => ({
      once(event, handler) { assert.equal(event, 'error'); errorHandler = handler; },
      listen(port, host, listening) {
        assert.equal(port, 9100);
        assert.equal(host, '127.0.0.1');
        if (code) errorHandler(Object.assign(new Error('bind refused'), { code }));
        else listening();
      },
      close(done) { closed = true; done(); },
    }) });
    if (code === 'EACCES') await assert.rejects(pending, /bind refused/);
    else assert.equal(await pending, code === 'EADDRINUSE');
    assert.equal(closed, code === null);
  }
});

test('busy new ports preserve the old proxy and wizard skips assistant entries', async () => {
  const autostart = fakeAutostart({ enabled: true, port: 9000 });
  const harnesses = fakeHarnesses({ entries: [entry('opencode', 'OpenCode', { configured: true })] });
  const result = await run({ keys: { main: SECRETS.a }, script: [{ select: 'Continue' }], autostart, harnesses, checkPort: async () => true });
  assert.deepEqual(autostart.calls, []);
  assert.deepEqual(harnesses.calls, []);
  assert.match(result.output, /Nothing changed.*still running on port 9000/);
  assert.match(result.output, /Base URL {3}http:\/\/127\.0\.0\.1:9000\/v1/);
  assert.match(result.output, /requested port 8467 was not applied/);
  assert.match(result.output, /No coding assistant was changed/);
});

test('denied new ports preserve wizard connections and skip all assistant changes', async () => {
  const autostart = fakeAutostart({ enabled: true, port: 9000 });
  const harnesses = fakeHarnesses({ entries: [entry('opencode', 'OpenCode', { configured: true })] });
  const result = await run({
    keys: { main: SECRETS.a }, script: [{ select: 'Continue' }], autostart, harnesses,
    checkPort: async () => { throw Object.assign(new Error('listen EACCES: permission denied 127.0.0.1:8467'), { code: 'EACCES' }); },
    ready: async () => { throw new Error('must not probe'); },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(autostart.calls, []);
  assert.deepEqual(harnesses.calls, []);
  assert.match(result.output, /Port 8467 could not be used: listen EACCES: permission denied/);
  assert.match(result.output, /Nothing changed; the background proxy is still running on port 9000/);
  assert.match(result.output, /Base URL {3}http:\/\/127\.0\.0\.1:9000\/v1/);
  assert.match(result.output, /Anthropic {2}http:\/\/127\.0\.0\.1:9000/);
  assert.match(result.output, /requested port 8467 was not applied/);
  assert.match(result.output, /No coding assistant was changed/);
});

test('same-port bind errors say to resolve the error rather than free the port', async () => {
  const calls = [];
  await assert.rejects(prepareBackground({
    autostart: { stop: async () => calls.push('stop') },
    status: { enabled: true, running: true, port: 9000 }, port: 9000,
    checkPort: async () => { throw new Error('EACCES: permission denied'); },
  }), (error) => {
    assert.match(error.message, /Port 9000 could not be used: EACCES: permission denied/);
    assert.match(error.message, /cckit restart after resolving the port error/);
    assert.doesNotMatch(error.message, /freeing the port/);
    return true;
  });
  assert.deepEqual(calls, ['stop']);
});

test('free new ports are checked before stopping the old proxy', async () => {
  const calls = [];
  await prepareBackground({ autostart: { stop: async () => calls.push('stop') }, status: { enabled: false, running: true, port: 9000 }, port: 9100, checkPort: async () => { calls.push('bind'); return false; } });
  assert.deepEqual(calls, ['bind', 'stop']);
});

test('preparing background startup stops the running service before checking its port', async () => {
  const calls = [];
  await prepareBackground({
    autostart: { status: async () => ({ enabled: true, running: true }), stop: async () => { calls.push('stop'); } },
    port: 9000,
    checkPort: async (port) => { calls.push(port); return false; },
  });
  assert.deepEqual(calls, ['stop', 9000]);
});

test('a failing enable prints the message, goes on, and counts autostart as off', async () => {
  const { code, output, prompter } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: YES }],
    autostart: fakeAutostart({ enableError: new Error('systemctl --user enable failed: Access denied') }),
    harnesses: fakeHarnesses({ entries: [] }),
  });

  assert.equal(code, 0);
  assert.equal(prompter.remaining(), 0);
  assert.match(output, /Could not enable autostart: systemctl --user enable failed: Access denied/);
  assert.match(output, /Step 3 of 3 — Coding assistants/);
  assert.match(output, /Proxy {6}not running — start it with: cckit start/);
  assert.match(output, /^ {2}cckit start {15}/m);
});

test('an enabled proxy that never answers is reported with the log hint', async () => {
  const { code, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: YES }],
    ready: async () => false,
  });

  assert.equal(code, 0);
  assert.match(output, /Autostart is enabled, but the proxy is not answering yet\./);
  assert.match(output, /journalctl --user -u ccode-kit/);
  assert.match(output, /Proxy {6}starts automatically, but is not answering yet — Output goes to the journal/);
  assert.doesNotMatch(output, /^ {2}cckit start /m);
});

test('the readiness probe gets the port and the local proxy key', async () => {
  const probes = [];
  await run({
    keys: { 'key-1': SECRETS.a },
    port: 9100,
    script: [{ select: 'Continue' }, { select: YES }],
    ready: async (options) => {
      probes.push(options);
      return true;
    },
  });
  assert.deepEqual(probes, [{ port: 9100, proxyKey: PROXY_KEY }]);
});

test('a custom port shows up in the base URL, autostart and the printed commands', async () => {
  const { autostart, output, harnesses } = await run({
    keys: { 'key-1': SECRETS.a },
    port: 9100,
    script: [{ select: 'Continue' }, { select: YES }, { select: 'Add OpenCode' }],
    harnesses: fakeHarnesses({ entries: [entry('opencode', 'OpenCode')] }),
  });

  assert.deepEqual(autostart.calls, [{ port: 9100 }]);
  assert.equal(harnesses.calls[0].options.baseUrl, 'http://127.0.0.1:9100/v1');
  assert.match(output, /Base URL {3}http:\/\/127\.0\.0\.1:9100\/v1/);
  assert.match(output, /Anthropic {2}http:\/\/127\.0\.0\.1:9100\n/);
  assert.match(output, /cckit connection --port 9100 /);
  assert.match(output, /cckit setup --port 9100 /);

  const manual = await run({
    keys: { 'key-1': SECRETS.a },
    port: 9100,
    script: finishWithoutExtras,
  });
  assert.match(manual.output, /Start the proxy yourself with: cckit start --port 9100$/m);
});

test('step 3 with no detected assistant says so and asks nothing', async () => {
  const { code, output, prompter, harnesses } = await run({
    keys: { 'key-1': SECRETS.a },
    script: finishWithoutExtras,
    harnesses: fakeHarnesses({ entries: [entry('opencode', 'OpenCode', { detected: false })] }),
  });

  assert.equal(code, 0);
  assert.equal(prompter.remaining(), 0);
  assert.match(output, /^Step 3 of 3 — Coding assistants$/m);
  assert.match(output, /^No supported coding assistant detected\.$/m);
  assert.deepEqual(harnesses.calls, []);
});

test('one detected assistant: Add <Label> or Finish setup', async () => {
  const harnesses = fakeHarnesses({
    entries: [entry('opencode', 'OpenCode'), entry('pi', 'Pi', { detected: false })],
    results: { opencode: { path: '/cfg/opencode.json', backup: '/cfg/opencode.json.bak', changed: true } },
  });
  const { prompter, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: NO }, { select: 'Add OpenCode' }],
    harnesses,
  });

  assert.deepEqual(labels(prompter.asked.at(-1)), ['Add OpenCode', 'Finish setup']);
  assert.deepEqual(harnesses.calls, [
    { id: 'opencode', options: { baseUrl: 'http://127.0.0.1:8467/v1', apiKey: PROXY_KEY, models: MODELS } },
  ]);
  assert.match(output, /Added OpenCode: \/cfg\/opencode\.json/);
  assert.match(output, /Backup of your original file: \/cfg\/opencode\.json\.bak/);
});

test('Finish setup adds nothing and points at the harness command', async () => {
  const harnesses = fakeHarnesses({ entries: [entry('opencode', 'OpenCode')] });
  const { code, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: NO }, { select: 'Finish setup' }],
    harnesses,
  });

  assert.equal(code, 0);
  assert.deepEqual(harnesses.calls, []);
  assert.match(output, /Add one later with: cckit harness add <id>/);
  assert.match(output, /^Setup complete\.$/m);
});

test('several detected assistants: Add all, Choose individually, Finish setup', async () => {
  const entries = [entry('opencode', 'OpenCode'), entry('omp', 'oh-my-pi'), entry('pi', 'Pi')];
  const all = fakeHarnesses({ entries });
  const first = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: NO }, { select: 'Add all 3: OpenCode, oh-my-pi, Pi' }],
    harnesses: all,
  });
  assert.deepEqual(labels(first.prompter.asked.at(-1)), [
    'Add all 3: OpenCode, oh-my-pi, Pi',
    'Choose individually',
    'Finish setup',
  ]);
  assert.deepEqual(all.calls.map((call) => call.id), ['opencode', 'omp', 'pi']);

  const individually = fakeHarnesses({ entries });
  const second = await run({
    keys: { 'key-1': SECRETS.a },
    script: [
      { select: 'Continue' },
      { select: NO },
      { select: 'Choose individually' },
      { multiselect: ['OpenCode', 'Pi'] },
    ],
    harnesses: individually,
  });
  const multi = second.prompter.asked.at(-1);
  assert.equal(multi.kind, 'multiselect');
  assert.deepEqual(multi.options.map((option) => [option.label, option.checked]), [
    ['OpenCode', true],
    ['oh-my-pi', true],
    ['Pi', true],
  ]);
  assert.deepEqual(individually.calls.map((call) => call.id), ['opencode', 'pi']);

  const none = fakeHarnesses({ entries });
  await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: NO }, { select: 'Finish setup' }],
    harnesses: none,
  });
  assert.deepEqual(none.calls, []);
});

test('assistants this kit already configured are refreshed without a question', async () => {
  const harnesses = fakeHarnesses({
    entries: [entry('opencode', 'OpenCode', { configured: true }), entry('pi', 'Pi', { detected: false, configured: true })],
    results: { pi: { path: '/cfg/pi.json', changed: false } },
  });
  const { code, output, prompter } = await run({
    keys: { 'key-1': SECRETS.a },
    script: finishWithoutExtras,
    harnesses,
  });

  assert.equal(code, 0);
  assert.equal(prompter.remaining(), 0);
  assert.deepEqual(harnesses.calls.map((call) => call.id), ['opencode', 'pi']);
  assert.match(output, /Updated OpenCode: \/cfg\/opencode\.json/);
  assert.match(output, /Pi is already up to date: \/cfg\/pi\.json/);
  assert.doesNotMatch(output, /No supported coding assistant detected/);
  assert.match(output, /No other supported coding assistant detected\./);
});

test('a refreshed assistant is not offered again next to a new candidate', async () => {
  const harnesses = fakeHarnesses({
    entries: [entry('opencode', 'OpenCode', { configured: true }), entry('pi', 'Pi')],
  });
  const { prompter } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: NO }, { select: 'Add Pi' }],
    harnesses,
  });
  assert.deepEqual(labels(prompter.asked.at(-1)), ['Add Pi', 'Finish setup']);
  assert.deepEqual(harnesses.calls.map((call) => call.id), ['opencode', 'pi']);
});

test('one failing assistant is reported and the others are still added', async () => {
  const harnesses = fakeHarnesses({
    entries: [entry('opencode', 'OpenCode'), entry('omp', 'oh-my-pi'), entry('pi', 'Pi')],
    errors: { omp: new Error('omp already has its own ccode-kit provider') },
  });
  const { code, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: NO }, { select: 'Add all 3: OpenCode, oh-my-pi, Pi' }],
    harnesses,
  });

  assert.equal(code, 0);
  assert.deepEqual(harnesses.calls.map((call) => call.id), ['opencode', 'omp', 'pi']);
  assert.match(output, /Could not add oh-my-pi: omp already has its own ccode-kit provider/);
  assert.match(output, /Added OpenCode:/);
  assert.match(output, /Added Pi:/);
  assert.match(output, /^Setup complete\.$/m);
});

test('a failing assistant listing is reported and setup still completes', async () => {
  const { code, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: finishWithoutExtras,
    harnesses: { list: async () => Promise.reject(new Error('cannot read the home directory')) },
  });
  assert.equal(code, 0);
  assert.match(output, /Could not look for coding assistants: cannot read the home directory/);
  assert.match(output, /^Setup complete\.$/m);
});

test('no models means no assistant is touched', async () => {
  const harnesses = fakeHarnesses({ entries: [entry('opencode', 'OpenCode', { configured: true })] });
  const { code, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: finishWithoutExtras,
    harnesses,
    proxy: fakeProxy({ catalog: { models: [], failedKeyCount: 0 } }),
  });

  assert.equal(code, 0);
  assert.deepEqual(harnesses.calls, []);
  assert.match(output, /CCode lists no -free models for these keys/);
  assert.match(output, /No models are available, so no coding assistant was changed\./);
});

test('the summary lists the models, the connection details and the commands', async () => {
  const { code, lines, output } = await run({
    keys: { 'key-1': SECRETS.a },
    script: finishWithoutExtras,
  });

  assert.equal(code, 0);
  const summary = lines.slice(lines.indexOf('Setup complete.'));
  assert.deepEqual(summary, [
    'Setup complete.',
    '',
    'Models (3)',
    '  ccode-v4.1-flash-free',
    '  grok-4.7-fast-free',
    '  glm-5.3-flash-free',
    '',
    'Connection',
    '  Base URL   http://127.0.0.1:8467/v1',
    '  Anthropic  http://127.0.0.1:8467',
    `  API key    ${PROXY_KEY}`,
    '  Proxy      not running — start it with: cckit start',
    '',
    'Commands',
    '  cckit start                      Start the proxy in the foreground',
    '  cckit restart                    Restart the background proxy',
    '  cckit stop                       Stop the background proxy',
    '  cckit connection                 Show base URLs and API key again',
    '  cckit models                     List the current models',
    '  cckit limits                     Show plan, limits and resets for each key',
    '  cckit keys add/remove <label>    Add or remove a CCode API key',
    '  cckit autostart status           Background start: enable | disable | status',
    '  cckit harness list               Coding assistants: list | add <id> | remove <id>',
    '  cckit setup                      Run this setup again',
  ]);
  assert.ok(output.includes(PROXY_KEY));
});

test('with autostart on, the summary leaves cckit start out', async () => {
  const { lines } = await run({
    keys: { 'key-1': SECRETS.a },
    script: [{ select: 'Continue' }, { select: YES }],
  });
  const commands = lines.slice(lines.indexOf('Commands') + 1);
  assert.deepEqual(commands, [
    '  cckit restart                    Restart the background proxy',
    '  cckit stop                       Stop the background proxy',
    '  cckit connection                 Show base URLs and API key again',
    '  cckit models                     List the current models',
    '  cckit limits                     Show plan, limits and resets for each key',
    '  cckit keys add/remove <label>    Add or remove a CCode API key',
    '  cckit autostart status           Background start: enable | disable | status',
    '  cckit harness list               Coding assistants: list | add <id> | remove <id>',
    '  cckit setup                      Run this setup again',
  ]);
});

test('a partial catalog is called out in one line', async () => {
  const { output } = await run({
    keys: { 'key-1': SECRETS.a, 'key-2': SECRETS.b },
    script: finishWithoutExtras,
    proxy: fakeProxy({ catalog: { models: MODELS, failedKeyCount: 1 } }),
  });
  assert.match(output, /^ {2}Note: 1 of 2 stored keys could not be queried, so this list may be incomplete\.$/m);

  const complete = await run({ keys: { 'key-1': SECRETS.a }, script: finishWithoutExtras });
  assert.doesNotMatch(complete.output, /could not be queried/);
});

test('no CCode API key ever appears in anything the wizard prints or asks', async () => {
  const proxy = fakeProxy({
    checks: [REJECTED, { ok: false, code: 'network_error' }, OK],
  });
  const { code, output, prompter } = await run({
    script: [
      { secret: SECRETS.a },
      { select: 'Add another key' },
      { secret: SECRETS.b },
      { select: 'Add another key' },
      { secret: SECRETS.b },
      { select: 'Add another key' },
      { secret: SECRETS.c },
      { select: 'Continue' },
      { select: YES },
      { select: 'Choose individually' },
      { multiselect: ['OpenCode'] },
    ],
    proxy,
    harnesses: fakeHarnesses({
      entries: [entry('opencode', 'OpenCode'), entry('pi', 'Pi')],
      errors: { opencode: new Error('could not write /cfg/opencode.json') },
    }),
  });

  assert.equal(code, 0);
  const transcript = [output, JSON.stringify(prompter.asked)].join('\n');
  for (const secret of Object.values(SECRETS)) assert.ok(!transcript.includes(secret), secret);
  assert.ok(output.includes(PROXY_KEY));
});

test('color is used only on an interactive terminal without NO_COLOR', async () => {
  const keys = { 'key-1': SECRETS.a };
  const script = () => [{ select: 'Continue' }, { select: YES }, { select: 'Add OpenCode' }];
  const harnesses = () => fakeHarnesses({ entries: [entry('opencode', 'OpenCode')] });

  const colored = await run({ keys, script: script(), harnesses: harnesses(), interactive: true });
  assert.ok(colored.lines.includes('\x1b[1mStep 1 of 3 — CCode API keys\x1b[22m'));
  assert.ok(colored.lines.some((line) => line.startsWith('\x1b[32m✓\x1b[39m Added OpenCode')));

  const noColor = await run({ keys, script: script(), harnesses: harnesses(), interactive: true, env: { NO_COLOR: '1' } });
  assert.doesNotMatch(noColor.output, /\x1b/);
  assert.match(noColor.output, /^✓ Added OpenCode/m);

  const piped = await run({ keys, script: script(), harnesses: harnesses(), interactive: false });
  assert.doesNotMatch(piped.output, /\x1b/);
});

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('waitForProxy polls until the proxy serves its model list with the local key', async (t) => {
  const seen = [];
  const server = await listen((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    const ready = seen.length >= 3;
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
    res.end(ready ? '{"object":"list","data":[]}' : '{}');
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const answered = await waitForProxy({
    port: server.address().port,
    proxyKey: PROXY_KEY,
    timeoutMs: 5000,
    intervalMs: 5,
  });

  assert.equal(answered, true);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0], { url: '/v1/models', authorization: `Bearer ${PROXY_KEY}` });
});

test('waitForProxy gives up at the deadline when nothing answers', async () => {
  const server = await listen(() => {});
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));

  const started = Date.now();
  const answered = await waitForProxy({ port, proxyKey: PROXY_KEY, timeoutMs: 150, intervalMs: 20 });
  assert.equal(answered, false);
  assert.ok(Date.now() - started < 3000);
});

test('waitForProxy does not accept an answer that rejects the local key', async (t) => {
  const server = await listen((req, res) => {
    res.writeHead(401);
    res.end('{}');
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const answered = await waitForProxy({
    port: server.address().port,
    proxyKey: PROXY_KEY,
    timeoutMs: 100,
    intervalMs: 10,
  });
  assert.equal(answered, false);
});

function fakeClock() {
  let time = 0;
  const sleeps = [];
  return {
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

const status = (running) => ({ status: async () => ({ enabled: true, running }) });

test('waitForBackground succeeds as soon as the proxy answers and the service is running', async () => {
  const clock = fakeClock();
  const probes = [];
  const probe = async (options) => {
    probes.push(options);
    return probes.length >= 3;
  };
  const answered = await waitForBackground({ autostart: status(true), port: 9100, proxyKey: PROXY_KEY, probe, ...clock });

  assert.equal(answered, true);
  assert.equal(probes.length, 3);
  assert.equal(probes[0].port, 9100);
  assert.equal(probes[0].proxyKey, PROXY_KEY);
  assert.equal(clock.now(), 1000);
});

test('waitForBackground does not take a foreign proxy on the port for the background one', async () => {
  const clock = fakeClock();
  const answered = await waitForBackground({
    autostart: status(false),
    port: 8467,
    proxyKey: PROXY_KEY,
    probe: async () => true,
    ...clock,
  });
  assert.equal(answered, false);
  assert.ok(clock.now() < 5000, `gave up after ${clock.now()} ms`);
});

test('waitForBackground gives up after the grace period when the service died, not after the full timeout', async () => {
  const clock = fakeClock();
  const answered = await waitForBackground({
    autostart: status(false),
    port: 8467,
    proxyKey: PROXY_KEY,
    probe: async () => false,
    ...clock,
  });
  assert.equal(answered, false);
  assert.ok(clock.now() >= 3000 && clock.now() < 5000, `gave up after ${clock.now()} ms`);
});

test('waitForBackground waits the full timeout for a running service that does not answer', async () => {
  const clock = fakeClock();
  const answered = await waitForBackground({
    autostart: status(true),
    port: 8467,
    proxyKey: PROXY_KEY,
    probe: async () => false,
    ...clock,
  });
  assert.equal(answered, false);
  assert.ok(clock.now() >= 20_000 && clock.now() < 21_000, `gave up after ${clock.now()} ms`);
});

test('waitForBackground treats an unreadable service status as not running', async () => {
  const clock = fakeClock();
  const broken = { status: async () => Promise.reject(new Error('no user manager')) };
  const answered = await waitForBackground({
    autostart: broken,
    port: 8467,
    proxyKey: PROXY_KEY,
    probe: async () => true,
    ...clock,
  });
  assert.equal(answered, false);
});
