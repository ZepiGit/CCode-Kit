import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'src', 'cli.mjs');
const packageFile = path.join(root, 'package.json');
// Windows has no POSIX permission bits to compare.
const POSIX = process.platform !== 'win32';

async function tempConfig(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, { config, input = '', env = {}, entry = cli } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      // HOME too: without --port the CLI reads the background proxy's saved port, which must not come from this machine.
      env: { ...process.env, XDG_CONFIG_HOME: config, ...(config && { HOME: config, USERPROFILE: config }), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function readState(config) {
  return JSON.parse(await readFile(path.join(config, 'ccode-kit', 'state.json'), 'utf8'));
}

test('package exposes both bin aliases on an executable entrypoint', async () => {
  const pkg = JSON.parse(await readFile(packageFile, 'utf8'));
  assert.equal(pkg.name, 'ccode-kit');
  assert.equal(pkg.bin.cckit, 'src/cli.mjs');
  assert.equal(pkg.bin['ccode-kit'], 'src/cli.mjs');
  assert.equal(pkg.engines.node, '>=24');
  if (POSIX) assert.ok((await stat(cli)).mode & 0o111, 'src/cli.mjs is executable');
});

test('bare start without keys fails before touching the proxy or a provider', async (t) => {
  const config = await tempConfig(t);
  for (const args of [[], ['start']]) {
    const result = await run(args, { config });
    assert.equal(result.code, 78, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /No CCode API keys stored/);
    assert.match(result.stderr, /cckit setup/);
    assert.match(result.stderr, /cckit keys add <label>/);
  }
});

test('arbitrary labels persist and keys with whitespace are rejected', async (t) => {
  const config = await tempConfig(t);
  const secret = 'sk-cli-test-0000000000000000000000000007';

  const added = await run(['keys', 'add', '__proto__', '--stdin'], { config, input: `${secret}\n` });
  assert.equal(added.code, 0, added.stderr);
  const state = await readState(config);
  assert.ok(Object.hasOwn(state.keys, '__proto__'));
  assert.equal(state.keys['__proto__'], secret);

  const listed = await run(['keys', 'list'], { config });
  assert.equal(listed.stdout.trim(), '__proto__');

  const bad = await run(['keys', 'add', 'bad', '--stdin'], { config, input: 'sk bad key\n' });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /whitespace/);
  assert.ok(!bad.stdout.includes('sk bad key'));
  assert.ok(!bad.stderr.includes('sk bad key'));
  assert.ok(!Object.hasOwn((await readState(config)).keys, 'bad'));

  // A zero-width space copied along from a web page cannot travel in an HTTP header.
  const invisible = await run(['keys', 'add', 'bad', '--stdin'], { config, input: 'sk-cli-test-00000000\u200b\n' });
  assert.notEqual(invisible.code, 0);
  assert.match(invisible.stderr, /non-ASCII/);
  assert.ok(!Object.hasOwn((await readState(config)).keys, 'bad'));
});

test('keys add --stdin persists privately, lists labels, and never prints the secret', async (t) => {
  const config = await tempConfig(t);
  const secret = 'sk-cli-test-0000000000000000000000000001';

  const added = await run(['keys', 'add', 'demo', '--stdin'], { config, input: `${secret}\n` });
  assert.equal(added.code, 0, added.stderr);
  assert.ok(!added.stdout.includes(secret));
  assert.ok(!added.stderr.includes(secret));

  const listed = await run(['keys', 'list'], { config });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout.trim(), 'demo');
  assert.ok(!listed.stdout.includes(secret));
  assert.ok(!listed.stderr.includes(secret));

  const statePath = path.join(config, 'ccode-kit', 'state.json');
  const state = await readState(config);
  assert.ok(!listed.stdout.includes(state.proxyKey));
  assert.deepEqual(Object.keys(state).sort(), ['keys', 'proxyKey', 'version']);
  assert.equal(state.version, 1);
  assert.equal(state.keys.demo, secret);
  assert.match(state.proxyKey, /^cckit_[0-9a-f]{64}$/);
  assert.notEqual(state.proxyKey, secret);
  if (POSIX) {
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(config, 'ccode-kit'))).mode & 0o777, 0o700);
  }

  const removed = await run(['keys', 'remove', 'demo'], { config });
  assert.equal(removed.code, 0, removed.stderr);
  assert.ok(!removed.stdout.includes(secret));
  assert.ok(!removed.stderr.includes(secret));
  assert.deepEqual(Object.keys((await readState(config)).keys), []);
});

test('proxy key is stable, high-entropy, and separate from stored upstream keys', async (t) => {
  const config = await tempConfig(t);
  const secret = 'sk-cli-test-0000000000000000000000000002';

  const first = await run(['connection'], { config });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout.trim().split('\n').length, 3);
  assert.equal(first.stdout.trim().split('\n')[2], 'Anthropic Messages base URL: http://127.0.0.1:8467');
  assert.match(first.stdout, /Chat Completions base URL: http:\/\/127\.0\.0\.1:8467\/v1/);
  const keyLine = first.stdout.split('\n').find((line) => line.startsWith('Local API key: '));
  assert.ok(keyLine, first.stdout);
  const proxyKey = keyLine.slice('Local API key: '.length).trim();
  assert.match(proxyKey, /^cckit_[0-9a-f]{64}$/);
  assert.ok(!first.stdout.includes(secret));

  await run(['keys', 'add', 'upstream', '--stdin'], { config, input: `${secret}\n` });

  const second = await run(['connection', '--port', '9123'], { config });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /Anthropic Messages base URL: http:\/\/127\.0\.0\.1:9123\n/);
  assert.match(second.stdout, /http:\/\/127\.0\.0\.1:9123\/v1/);
  assert.match(second.stdout, new RegExp(`Local API key: ${proxyKey}`));
  assert.ok(!second.stdout.includes(secret));
  assert.ok(!second.stderr.includes(secret));

  const state = await readState(config);
  assert.equal(state.proxyKey, proxyKey);
  assert.equal(state.keys.upstream, secret);
});

test('serialized updates keep every concurrent key and never lose writes', async (t) => {
  const config = await tempConfig(t);
  const labels = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  const secrets = labels.map((label) => `sk-cli-concurrent-${label}-000000000000000000`);

  const results = await Promise.all(
    labels.map((label, index) =>
      run(['keys', 'add', label, '--stdin'], { config, input: `${secrets[index]}\n` }),
    ),
  );
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    for (const secret of secrets) assert.ok(!result.stdout.includes(secret));
  }

  const state = await readState(config);
  assert.equal(Object.keys(state.keys).length, labels.length);
  assert.deepEqual(
    labels.map((label) => state.keys[label]),
    secrets,
  );

  const listed = await run(['keys', 'list'], { config });
  assert.equal(listed.code, 0, listed.stderr);
  for (const label of labels) assert.match(listed.stdout, new RegExp(`^${label}$`, 'm'));
});

test('a duplicate label fails without overwriting or echoing either secret', async (t) => {
  const config = await tempConfig(t);
  const first = 'sk-cli-test-0000000000000000000000000003';
  const second = 'sk-cli-test-0000000000000000000000000004';

  await run(['keys', 'add', 'same', '--stdin'], { config, input: `${first}\n` });
  const duplicate = await run(['keys', 'add', 'same', '--stdin'], { config, input: `${second}\n` });

  assert.notEqual(duplicate.code, 0);
  assert.match(duplicate.stderr, /already exists/);
  assert.ok(!duplicate.stdout.includes(first));
  assert.ok(!duplicate.stdout.includes(second));
  assert.ok(!duplicate.stderr.includes(first));
  assert.ok(!duplicate.stderr.includes(second));
  assert.equal((await readState(config)).keys.same, first);
});

test('invalid ports are rejected before the proxy or a provider is touched', async (t) => {
  const config = await tempConfig(t);
  for (const bad of ['0', '65536', 'abc', '-1']) {
    const result = await run(['start', '--port', bad], { config });
    assert.equal(result.code, 2, `${bad}: ${result.stderr}`);
    assert.match(result.stderr, /Invalid port/);
    assert.equal(result.stdout, '');
  }

  const missing = await run(['connection', '--port'], { config });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--port requires a value/);
});

test('corrupt state is reported and left untouched', async (t) => {
  const config = await tempConfig(t);
  const dir = path.join(config, 'ccode-kit');
  const statePath = path.join(dir, 'state.json');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const corrupt = '{ "version": 1, "proxyKey": ';
  await writeFile(statePath, corrupt, { mode: 0o600 });

  const secret = 'sk-cli-test-0000000000000000000000000005';
  const result = await run(['keys', 'add', 'x', '--stdin'], { config, input: `${secret}\n` });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /refusing to overwrite/);
  assert.ok(!result.stdout.includes(secret));
  assert.ok(!result.stderr.includes(secret));
  assert.equal(await readFile(statePath, 'utf8'), corrupt);
});

test('state falls back to ~/.config when XDG_CONFIG_HOME is empty', async (t) => {
  const home = await tempConfig(t);
  const secret = 'sk-cli-test-0000000000000000000000000006';

  const result = await run(['keys', 'add', 'home', '--stdin'], {
    config: '',
    env: { HOME: home, USERPROFILE: home },
    input: `${secret}\n`,
  });
  assert.equal(result.code, 0, result.stderr);

  const state = JSON.parse(
    await readFile(path.join(home, '.config', 'ccode-kit', 'state.json'), 'utf8'),
  );
  assert.equal(state.keys.home, secret);
});

// The CLI loads ./autostart.mjs, ./harnesses.mjs and ./proxy.mjs on demand. These tests run a
// copy of src/ whose collaborators are replaced by fakes that follow the module contracts and
// log every call, so no network, service manager or editor config is ever touched.
const FAKE_PREAMBLE = `import { appendFileSync } from 'node:fs';
const log = (entry) => appendFileSync(process.env.FAKE_LOG, \`\${JSON.stringify(entry)}\\n\`);
`;

const FAKE_MODULES = {
  proxy: `${FAKE_PREAMBLE}
export async function discoverModels(keys) {
  log({ call: 'discoverModels', keys });
  if (process.env.FAKE_DISCOVERY_FAILS) {
    throw new Error('model discovery failed for all 1 key(s): HTTP 401 (invalid_api_key)');
  }
  return {
    models: JSON.parse(process.env.FAKE_MODELS ?? '[]'),
    failedKeyCount: Number(process.env.FAKE_FAILED_KEYS ?? 0),
  };
}
export async function checkKey() {
  throw new Error('unused');
}
export function isRejection() {
  throw new Error('unused');
}
export function describeFailure() {
  throw new Error('unused');
}
export async function startProxy() {
  return { modelCount: 2, failedKeyCount: 0 };
}
`,
  harnesses: `${FAKE_PREAMBLE}
export const HARNESSES = [
  { id: 'alpha', label: 'Alpha Assistant' },
  { id: 'beta', label: 'Beta' },
];
export function createHarnesses() {
  return {
    async list() {
      return [
        { id: 'alpha', label: 'Alpha Assistant', detected: true, configured: false, path: '/x/alpha' },
        { id: 'beta', label: 'Beta', detected: false, configured: true, path: '/x/beta' },
      ];
    },
    async add(id, options) {
      log({ call: 'add', id, options });
      if (id === 'beta' && process.env.FAKE_BETA_FAILS) throw new Error('beta already has its own entry');
      return { path: '/x/' + id, backup: id === 'alpha' ? '/x/alpha.bak' : undefined, changed: id === 'alpha' };
    },
    async remove(id) {
      log({ call: 'remove', id });
      return { path: '/x/' + id, removed: id === 'alpha' };
    },
  };
}
`,
  autostart: `${FAKE_PREAMBLE}
export function createAutostart() {
  return {
    async support() {
      return process.env.FAKE_UNSUPPORTED ? { supported: false, reason: 'No user service manager here.' } : { supported: true };
    },
    async status() {
      return JSON.parse(process.env.FAKE_STATUS ?? '{"enabled":false,"running":false}');
    },
    async enable(options) {
      log({ call: 'enable', options });
    },
    async disable() {
      log({ call: 'disable' });
    },
    async stop() {
      log({ call: 'stop' });
    },
    async restart() {
      log({ call: 'restart' });
      if (process.env.FAKE_NOT_ENABLED) throw new Error('Autostart is not enabled. Run: cckit autostart enable');
    },
    logHint() {
      return 'Output goes to the fake log.';
    },
  };
}
`,
};

async function sandbox(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-sandbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(path.join(root, 'src'), path.join(dir, 'src'), { recursive: true });
  for (const [name, source] of Object.entries(FAKE_MODULES)) {
    await writeFile(path.join(dir, 'src', `${name}.mjs`), source);
  }
  const setupPath = path.join(dir, 'src', 'setup.mjs');
  await cp(setupPath, path.join(dir, 'src', 'real-setup.mjs'));
  await writeFile(setupPath, `export * from './real-setup.mjs';
import { prepareBackground as prepare } from './real-setup.mjs';
export const prepareBackground = (options) => prepare({ ...options, checkPort: async () => { if (process.env.FAKE_PORT_ERROR) throw new Error(process.env.FAKE_PORT_ERROR); return process.env.FAKE_PORT_BUSY === '1'; } });
`);
  const log = path.join(dir, 'calls.jsonl');
  return {
    run: (args, options = {}) =>
      run(args, {
        ...options,
        entry: path.join(dir, 'src', 'cli.mjs'),
        env: { FAKE_LOG: log, ...options.env },
      }),
    async calls() {
      const text = await readFile(log, 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

const MODELS = [{ id: 'glm-5.3-flash-free', context_window: 131072 }, { id: 'deepseek-v4-free' }];
const modelsEnv = { FAKE_MODELS: JSON.stringify(MODELS) };

async function storeKey(box, config, label = 'demo', secret = 'sk-cli-test-0000000000000000000000000010') {
  const added = await box.run(['keys', 'add', label, '--stdin'], { config, input: `${secret}\n` });
  assert.equal(added.code, 0, added.stderr);
  return secret;
}

test('--help documents every command and no longer says nothing is installed', async (t) => {
  const config = await tempConfig(t);
  const result = await run(['--help'], { config });
  assert.equal(result.code, 0, result.stderr);
  for (const usage of [
    'cckit setup [--port <port>]',
    'cckit models',
    'cckit limits',
    'cckit keys add <label> [--stdin]',
    'cckit autostart enable [--port <port>]',
    'cckit autostart disable',
    'cckit autostart status',
    'cckit restart',
    'cckit stop',
    'cckit autostart restart',
    'cckit autostart stop',
    'cckit harness list',
    'cckit harness add <id>... [--port <port>]',
    'cckit harness remove <id>...',
  ]) {
    assert.ok(result.stdout.includes(usage), usage);
  }
  assert.match(result.stdout, /OpenAI Chat Completions and Anthropic Messages/);
  assert.match(result.stdout, /OpenAI Responses API is not offered/);
  assert.match(result.stdout, /Print the loopback base URLs and local API key/);
  assert.match(result.stdout, /or requests need a key whose catalog/);
  assert.match(result.stdout, /Keys of one account\nshare an allowance/);
  assert.match(result.stdout, /once a minute when a request needs it/);
  assert.match(result.stdout, /Section 5 lists key revocation and account closure/);
  assert.match(result.stdout, /"cckit start" exits with code 78 when it cannot work until you change something/);
  assert.doesNotMatch(result.stdout, /does not\s+install a service/);
  assert.match(result.stdout, /only when you say yes in\s+"cckit setup"/);
});

test('start names both client base URLs', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const result = await box.run(['start', '--port', '9123'], { config });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Chat Completions base URL: http:\/\/127\.0\.0\.1:9123\/v1\n/);
  assert.match(result.stdout, /Anthropic Messages base URL: http:\/\/127\.0\.0\.1:9123\n/);
});

test('keys add and remove point background-proxy users at autostart restart', async (t) => {
  const config = await tempConfig(t);
  const added = await run(['keys', 'add', 'demo', '--stdin'], {
    config,
    input: 'sk-cli-test-0000000000000000000000000011\n',
  });
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /cckit restart/);

  const removed = await run(['keys', 'remove', 'demo'], { config });
  assert.equal(removed.code, 0, removed.stderr);
  assert.match(removed.stdout, /cckit restart/);
});

test('keys add without --stdin refuses a piped stdin and says what to do', async (t) => {
  const config = await tempConfig(t);
  const result = await run(['keys', 'add', 'demo'], { config, input: 'sk-cli-test-0000000000000000000000000012\n' });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /stdin is not a terminal; pass --stdin to read the key from a pipe\./);
  assert.ok(!result.stderr.includes('sk-cli-test-0000000000000000000000000012'));
  await assert.rejects(stat(path.join(config, 'ccode-kit')), { code: 'ENOENT' });
});

test('setup without an interactive terminal exits 1 and touches nothing', async (t) => {
  const config = await tempConfig(t);
  const result = await run(['setup'], { config });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr.trim(),
    'cckit setup needs an interactive terminal. Without one use: cckit keys add <label> --stdin, cckit autostart enable, cckit harness add <id>.',
  );
  await assert.rejects(stat(path.join(config, 'ccode-kit')), { code: 'ENOENT' });

  const badPort = await run(['setup', '--port', 'nope'], { config });
  assert.equal(badPort.code, 2);
  assert.match(badPort.stderr, /Invalid port/);
});

test('models without stored keys fails and says how to add one', async (t) => {
  const config = await tempConfig(t);
  const result = await run(['models'], { config });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /No CCode API keys stored/);
  assert.match(result.stderr, /cckit setup/);
  assert.match(result.stderr, /cckit keys add <label>/);

  const extra = await run(['models', 'now'], { config });
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /Usage: cckit models/);
});

test('models prints one model ID per line for the stored keys', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const secret = await storeKey(box, config);

  const result = await box.run(['models'], { config, env: modelsEnv });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'glm-5.3-flash-free\ndeepseek-v4-free\n');
  assert.equal(result.stderr, '');
  assert.deepEqual(await box.calls(), [{ call: 'discoverModels', keys: [secret] }]);

  const partial = await box.run(['models'], { config, env: { ...modelsEnv, FAKE_FAILED_KEYS: '1' } });
  assert.equal(partial.code, 0);
  assert.equal(partial.stdout, 'glm-5.3-flash-free\ndeepseek-v4-free\n');
  assert.match(partial.stderr, /catalog is partial/);

  const empty = await box.run(['models'], { config, env: { FAKE_MODELS: '[]' } });
  assert.equal(empty.code, 0);
  assert.equal(empty.stdout, '');
  assert.match(empty.stderr, /No -free models are available/);
});

test('models reports a total discovery failure without leaking the key', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const secret = await storeKey(box, config);

  const result = await box.run(['models'], { config, env: { FAKE_DISCOVERY_FAILS: '1' } });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Could not list the models: model discovery failed for all 1 key\(s\)/);
  assert.ok(!result.stderr.includes(secret));
});

test('harness list shows id, label, detected and added', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const result = await box.run(['harness', 'list'], { config });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    result.stdout,
    [
      'ID     Assistant        Detected  Added',
      'alpha  Alpha Assistant  yes       no',
      'beta   Beta             no        yes',
      '',
    ].join('\n'),
  );
});

test('harness add and remove reject unknown ids with exit 2 and name the valid ones', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);

  for (const args of [['harness', 'add', 'nope'], ['harness', 'remove', 'alpha', 'nope']]) {
    const result = await box.run(args, { config });
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Unknown coding assistant "nope"\. Valid ids: alpha, beta\./);
  }
  assert.deepEqual(await box.calls(), []);
});

test('harness commands validate their arguments before doing anything', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const cases = [
    [['harness'], /Usage: cckit harness <list\|add\|remove>/],
    [['harness', 'enable'], /Usage: cckit harness <list\|add\|remove>/],
    [['harness', 'list', 'alpha'], /Usage: cckit harness list/],
    [['harness', 'add'], /Usage: cckit harness add <id>\.\.\. \[--port <port>\]/],
    [['harness', 'remove'], /Usage: cckit harness remove <id>\.\.\./],
    [['harness', 'add', 'alpha', '--force'], /Unknown option "--force"/],
    [['harness', 'remove', 'alpha', '--port', '9000'], /Unknown option "--port"/],
    [['harness', 'add', 'alpha', '--port', '70000'], /Invalid port/],
    [['harness', 'add', 'alpha', '--port'], /--port requires a value/],
  ];
  for (const [args, message] of cases) {
    const result = await box.run(args, { config });
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, message);
  }
  assert.deepEqual(await box.calls(), []);
});

test('harness add without stored keys fails after the ids are validated', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const result = await box.run(['harness', 'add', 'alpha'], { config });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No CCode API keys stored/);
  assert.deepEqual(await box.calls(), []);
});

test('harness add registers the proxy with the discovered models and the local key', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const secret = await storeKey(box, config);
  const { proxyKey } = await readState(config);

  const result = await box.run(['harness', 'add', 'alpha', 'beta', 'alpha', '--port', '9123'], {
    config,
    env: modelsEnv,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    result.stdout,
    'Added Alpha Assistant: /x/alpha\nBackup of your original file: /x/alpha.bak\nBeta is already up to date: /x/beta\n',
  );
  assert.deepEqual(await box.calls(), [
    { call: 'discoverModels', keys: [secret] },
    { call: 'add', id: 'alpha', options: { baseUrl: 'http://127.0.0.1:9123/v1', apiKey: proxyKey, models: MODELS } },
    { call: 'add', id: 'beta', options: { baseUrl: 'http://127.0.0.1:9123/v1', apiKey: proxyKey, models: MODELS } },
  ]);
  assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret));

  const defaults = await box.run(['harness', 'add', 'alpha'], { config, env: modelsEnv });
  assert.equal(defaults.code, 0, defaults.stderr);
  assert.equal((await box.calls()).at(-1).options.baseUrl, 'http://127.0.0.1:8467/v1');
});

test('without --port, commands follow the port saved for the background proxy', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const saved = { FAKE_STATUS: JSON.stringify({ enabled: true, running: true, port: 9000 }) };

  const added = await box.run(['harness', 'add', 'alpha'], { config, env: { ...modelsEnv, ...saved } });
  assert.equal(added.code, 0, added.stderr);
  assert.equal((await box.calls()).at(-1).options.baseUrl, 'http://127.0.0.1:9000/v1');

  const shown = await box.run(['connection'], { config, env: saved });
  assert.match(shown.stdout, /Chat Completions base URL: http:\/\/127\.0\.0\.1:9000\/v1\n/);
  assert.match(shown.stdout, /Anthropic Messages base URL: http:\/\/127\.0\.0\.1:9000\n/);

  // Re-enabling keeps the port; the proxy is not answering here, which is not what this checks.
  await box.run(['autostart', 'enable'], { config, env: { ...(await fastClock(t)), ...saved } });
  assert.deepEqual((await box.calls()).at(-1), { call: 'enable', options: { port: 9000 } });

  const explicit = await box.run(['connection', '--port', '9123'], { config, env: saved });
  assert.match(explicit.stdout, /http:\/\/127\.0\.0\.1:9123\/v1/);
});

test('harness add keeps going after one assistant fails and exits 1', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);

  const result = await box.run(['harness', 'add', 'beta', 'alpha'], {
    config,
    env: { ...modelsEnv, FAKE_BETA_FAILS: '1' },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Could not add Beta: beta already has its own entry/);
  assert.match(result.stdout, /Added Alpha Assistant: \/x\/alpha/);
  assert.deepEqual((await box.calls()).filter((entry) => entry.call === 'add').map((entry) => entry.id), ['beta', 'alpha']);
});

test('harness add stops when there is nothing to register', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);

  const empty = await box.run(['harness', 'add', 'alpha'], { config, env: { FAKE_MODELS: '[]' } });
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /No -free models are available/);

  const failed = await box.run(['harness', 'add', 'alpha'], { config, env: { FAKE_DISCOVERY_FAILS: '1' } });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /model discovery failed for all 1 key\(s\)/);
  assert.deepEqual((await box.calls()).filter((entry) => entry.call === 'add'), []);
});

test('harness remove reports what was removed and what was not there', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const result = await box.run(['harness', 'remove', 'alpha', 'beta'], { config });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    result.stdout,
    'Removed the CCode-Kit entry from Alpha Assistant: /x/alpha\nBeta: no CCode-Kit entry to remove (/x/beta)\n',
  );
  assert.deepEqual(await box.calls(), [
    { call: 'remove', id: 'alpha' },
    { call: 'remove', id: 'beta' },
  ]);
});

// The CLI waits for the background proxy with real timers. This preload makes sleeping instant and
// moves Date.now forward on every read, so a dead proxy is given up on without real seconds.
const FAST_CLOCK = `const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + (skew += 1000);
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, 0, ...args);
`;

async function fastClock(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-clock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fast-clock.mjs');
  await writeFile(file, FAST_CLOCK);
  return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` };
}

// Answers like a running proxy: 200 on /v1/models for the expected local key only.
async function answeringProxy(t, proxyKey) {
  const server = http.createServer((req, res) => {
    const ok = req.url === '/v1/models' && req.headers.authorization === `Bearer ${proxyKey}`;
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end('{"object":"list","data":[]}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

const RUNNING = JSON.stringify({ enabled: true, running: true });
const DEAD = JSON.stringify({ enabled: true, running: false });

test('autostart enable needs stored keys and uses the requested port', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);

  const without = await box.run(['autostart', 'enable'], { config });
  assert.equal(without.code, 1);
  assert.match(without.stderr, /No CCode API keys stored/);
  assert.deepEqual(await box.calls(), []);

  await storeKey(box, config);
  const port = await answeringProxy(t, (await readState(config)).proxyKey);
  const result = await box.run(['autostart', 'enable', '--port', String(port)], {
    config,
    env: { ...(await fastClock(t)), FAKE_STATUS: RUNNING },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Autostart is on\\..*http://127\\.0\\.0\\.1:${port}/v1`));
  assert.match(result.stdout, /Output goes to the fake log\./);
  assert.deepEqual(await box.calls(), [{ call: 'stop' }, { call: 'enable', options: { port } }]);
});

test('autostart enable says so when the background proxy is not up, and exits 1', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const env = await fastClock(t);

  // The service manager reports it dead; nothing listens.
  const dead = await box.run(['autostart', 'enable'], { config, env: { ...env, FAKE_STATUS: DEAD } });
  assert.equal(dead.code, 1);
  assert.equal(dead.stdout, '');
  assert.match(dead.stderr, /Autostart is enabled, but the background proxy is not answering on port 8467\./);
  assert.match(dead.stderr, /Output goes to the fake log\./);
  assert.match(dead.stderr, /Usual causes: a key CCode rejected, or the port is already in use/);
  assert.deepEqual(await box.calls(), [{ call: 'enable', options: { port: 8467 } }]);

  // A foreground proxy answers on the port, but the background service is not running.
  const port = await answeringProxy(t, (await readState(config)).proxyKey);
  const foreign = await box.run(['autostart', 'enable', '--port', String(port)], {
    config,
    env: { ...env, FAKE_STATUS: DEAD },
  });
  assert.equal(foreign.code, 1);
  assert.match(foreign.stderr, /not answering/);

  // Running according to the service manager, but it never answers.
  const silent = await box.run(['autostart', 'enable', '--port', '49555'], { config, env: { ...env, FAKE_STATUS: RUNNING } });
  assert.equal(silent.code, 1);
  assert.match(silent.stderr, /not answering on port 49555/);
});

test('busy ports block first enable before registration and explain the terminal proxy', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const result = await box.run(['autostart', 'enable', '--port', '9100'], { config, env: { FAKE_PORT_BUSY: '1' } });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Port 9100 is already in use by another program/);
  assert.match(result.stderr, /cckit start.*Ctrl-C/);
  assert.match(result.stderr, /Nothing was written or registered/);
  assert.deepEqual(await box.calls(), []);
});

test('busy ports after stopping keep autostart enabled and never restart or re-enable', async (t) => {
  for (const args of [['restart'], ['autostart', 'restart'], ['autostart', 'enable', '--port', '9100']]) {
    const config = await tempConfig(t);
    const box = await sandbox(t);
    await storeKey(box, config);
    const result = await box.run(args, { config, env: { FAKE_PORT_BUSY: '1', FAKE_STATUS: JSON.stringify({ enabled: true, running: true, port: 9100 }) } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Port 9100 is already in use/);
    assert.match(result.stderr, /Autostart stays enabled but the background proxy is stopped.*cckit restart/);
    assert.deepEqual(await box.calls(), [{ call: 'stop' }]);
  }
});

test('a busy requested new port leaves the old background proxy unchanged', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const result = await box.run(['autostart', 'enable', '--port', '9100'], { config, env: { FAKE_PORT_BUSY: '1', FAKE_STATUS: JSON.stringify({ enabled: true, running: true, port: 9000 }) } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Nothing changed.*still running on port 9000/);
  assert.deepEqual(await box.calls(), []);
});

test('a denied bind on a requested new port reports unchanged state and exits 1', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const result = await box.run(['autostart', 'enable', '--port', '9100'], { config, env: {
    FAKE_PORT_ERROR: 'listen EACCES: permission denied 127.0.0.1:9100',
    FAKE_STATUS: JSON.stringify({ enabled: true, running: true, port: 9000 }),
  } });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Port 9100 could not be used: listen EACCES: permission denied/);
  assert.match(result.stderr, /Nothing changed; the background proxy is still running on port 9000/);
  assert.deepEqual(await box.calls(), []);
});

test('stop can stop an externally disabled running background proxy without claiming autostart is on', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const result = await box.run(['stop'], { config, env: { FAKE_STATUS: JSON.stringify({ enabled: false, running: true }) } });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /stopped.*Autostart stays off/);
  assert.deepEqual(await box.calls(), [{ call: 'stop' }]);
});

test('autostart enable explains an unsupported system instead of failing obscurely', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);

  const result = await box.run(['autostart', 'enable'], { config, env: { FAKE_UNSUPPORTED: '1' } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Autostart is not available here: No user service manager here\./);
  assert.deepEqual(await box.calls(), []);

  const status = await box.run(['autostart', 'status'], { config, env: { FAKE_UNSUPPORTED: '1' } });
  assert.equal(status.code, 0);
  assert.match(status.stdout, /Autostart is not available here: No user service manager here\./);
});

test('autostart status describes off, running and not running', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const statusOf = async (state) => (await box.run(['autostart', 'status'], { config, env: { FAKE_STATUS: JSON.stringify(state) } })).stdout;

  assert.match(await statusOf({ enabled: false, running: false }), /Autostart is off\. Turn it on with: cckit autostart enable/);
  assert.match(await statusOf({ enabled: true, running: true, port: 8467 }), /Autostart is on and the proxy is running in the background on port 8467\./);
  assert.match(await statusOf({ enabled: true, running: false }), /Autostart is on, but the proxy is not running\. Start it with: cckit restart\. Output goes to the fake log\./);
});

test('autostart disable calls the module', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  const disabled = await box.run(['autostart', 'disable'], { config });
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.match(disabled.stdout, /Autostart is off\./);
  assert.deepEqual(await box.calls(), [{ call: 'disable' }]);
});

test('autostart restart waits for the proxy on the port autostart reports', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const port = await answeringProxy(t, (await readState(config)).proxyKey);
  const env = await fastClock(t);

  const restarted = await box.run(['autostart', 'restart'], {
    config,
    env: { ...env, FAKE_STATUS: JSON.stringify({ enabled: true, running: true, port }) },
  });
  assert.equal(restarted.code, 0, restarted.stderr);
  assert.match(restarted.stdout, /The background proxy was restarted and uses your current keys\./);

  const dead = await box.run(['autostart', 'restart'], {
    config,
    env: { ...env, FAKE_STATUS: JSON.stringify({ enabled: true, running: false, port }) },
  });
  assert.equal(dead.code, 1);
  assert.equal(dead.stdout, '');
  assert.match(dead.stderr, new RegExp(`A restart was requested, but the background proxy is not answering on port ${port}\\.`));
  assert.match(dead.stderr, /Output goes to the fake log\./);
  assert.match(dead.stderr, /Usual causes/);

  assert.deepEqual((await box.calls()).map((entry) => entry.call), ['stop', 'restart', 'restart']);
});

test('stop and autostart stop leave autostart enabled and never wait for the proxy', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  for (const args of [['stop'], ['autostart', 'stop']]) {
    const result = await box.run(args, { config, env: { FAKE_STATUS: DEAD } });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'The background proxy is stopped. Autostart stays on: it starts again at the next login or reboot, or now with: cckit restart\n');
  }
  assert.deepEqual(await box.calls(), [{ call: 'stop' }, { call: 'stop' }]);
});

test('top-level restart uses the same honest readiness wait as autostart restart', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  await storeKey(box, config);
  const port = await answeringProxy(t, (await readState(config)).proxyKey);
  const env = await fastClock(t);
  const result = await box.run(['restart'], { config, env: { ...env, FAKE_STATUS: JSON.stringify({ enabled: true, running: true, port }) } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'The background proxy was restarted and uses your current keys.\n');
  const failed = await box.run(['restart'], { config, env: { ...env, FAKE_STATUS: JSON.stringify({ enabled: true, running: false, port }) } });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /background proxy is not answering/);
  assert.deepEqual(await box.calls(), [{ call: 'stop' }, { call: 'restart' }, { call: 'restart' }]);
});

test('background control commands reject stray arguments before calling services', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  for (const args of [['stop', 'now'], ['restart', '--port', '9000'], ['autostart', 'stop', 'now']]) {
    const result = await box.run(args, { config });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /Usage: cckit/);
  }
  assert.deepEqual(await box.calls(), []);
});

test('autostart restart without autostart fails before waiting for anything', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  for (const args of [['stop'], ['restart'], ['autostart', 'stop'], ['autostart', 'restart']]) {
    const result = await box.run(args, { config });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'There is no background proxy because autostart is off. Turn it on with: cckit autostart enable. A proxy started with cckit start in a terminal is stopped with Ctrl-C there.\n');
  }
  assert.deepEqual(await box.calls(), []);
});

test('autostart rejects unknown subcommands and stray arguments with exit 2', async (t) => {
  const config = await tempConfig(t);
  const box = await sandbox(t);
  for (const args of [['autostart'], ['autostart', 'on'], ['autostart', 'status', 'now'], ['autostart', 'disable', '--port', '9000']]) {
    const result = await box.run(args, { config });
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /Usage: cckit autostart/);
  }
  const badPort = await box.run(['autostart', 'enable', '--port', 'x'], { config });
  assert.equal(badPort.code, 2);
  assert.match(badPort.stderr, /Invalid port/);
  assert.deepEqual(await box.calls(), []);
});

// Replaces fetch inside the CLI process (via --import) so the real proxy module runs offline:
// FETCH_STUB maps an API key to { status, body } or { network: true }.
const FETCH_STUB = `const plans = JSON.parse(process.env.FETCH_STUB);
if (process.env.FETCH_NOW) Date.now = () => Number(process.env.FETCH_NOW);
globalThis.fetch = async (url, init) => {
  const key = String(init.headers.authorization).replace(/^Bearer /, '');
  const entry = plans[key];
  const plan = entry?.paths ? entry.paths[new URL(url).pathname] : entry;
  if (!plan || plan.network) throw new TypeError('fetch failed');
  return new Response(JSON.stringify(plan.body ?? {}), {
    status: plan.status ?? 200,
    headers: { 'content-type': 'application/json' },
  });
};
`;

async function startWithStub(t, plans, port = 49321) {
  const config = await tempConfig(t);
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-stub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'fetch-stub.mjs');
  await writeFile(stub, FETCH_STUB);
  for (const [index, secret] of Object.keys(plans).entries()) {
    const added = await run(['keys', 'add', `key-${index + 1}`, '--stdin'], { config, input: `${secret}\n` });
    assert.equal(added.code, 0, added.stderr);
  }
  return run(['start', '--port', String(port)], {
    config,
    env: { NODE_OPTIONS: `--import=${pathToFileURL(stub).href}`, FETCH_STUB: JSON.stringify(plans) },
  });
}

const refused = (status, code) => ({ status, body: { error: { code } } });

test('start exits 78 when CCode refused every key, and 1 when a retry could still work', async (t) => {
  const cases = [
    ['every key refused', { 'sk-a': refused(401, 'invalid_api_key'), 'sk-b': refused(403, 'plan_required') }, 78],
    ['network failure', { 'sk-a': { network: true } }, 1],
    ['one key refused, one unreachable', { 'sk-a': refused(401, 'invalid_api_key'), 'sk-b': { network: true } }, 1],
    ['rate limited', { 'sk-a': refused(429, 'rate_limit_exceeded') }, 1],
    ['server error', { 'sk-a': refused(503, 'server_error') }, 1],
  ];
  for (const [label, plans, code] of cases) {
    const result = await startWithStub(t, plans);
    assert.equal(result.code, code, `${label}: ${result.stderr}`);
    assert.equal(result.stdout, '', label);
    assert.match(result.stderr, /^Could not start the proxy: model discovery failed for all \d key\(s\)/, label);
    for (const secret of Object.keys(plans)) assert.ok(!result.stderr.includes(secret), label);
  }
});

async function limitsWithStub(t, plans, args = ['limits']) {
  const config = await tempConfig(t);
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-limits-stub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'fetch-stub.mjs');
  await writeFile(stub, FETCH_STUB);
  for (const [label, { secret }] of Object.entries(plans)) {
    const added = await run(['keys', 'add', label, '--stdin'], { config, input: secret + '\n' });
    assert.equal(added.code, 0, added.stderr);
  }
  return run(args, {
    config,
    env: {
      NODE_OPTIONS: '--import=' + pathToFileURL(stub).href,
      FETCH_NOW: String(Date.parse('2026-11-30T00:00:00Z')),
      FETCH_STUB: JSON.stringify(Object.fromEntries(Object.values(plans).map(({ secret, ...plan }) => [secret, plan]))),
    },
  });
}

const LIMITS_PLAN = {
  paths: {
    '/v1/key': { body: {
      plan: 'free', expires_at: '2026-12-30T14:08:32.176Z',
      rate_limits: { requests_per_minute: 30, tokens_per_minute: null, concurrent_requests: 4 },
      credits: { limit: 0, used: 0, remaining: 0 }, topup_credits: { remaining: 0 },
    } },
    '/v1/limits': { body: {
      plan: 'free', windows: {
        five_hour: { used: 0, limit: 2, remaining: 2, percent: 0, resets_at: null },
        weekly: { used: 0.21135, limit: 5, remaining: 4.78865, percent: 4, resets_at: '2026-12-07T11:34:55.776Z' },
        monthly: { used: 10, limit: 10, remaining: 0, percent: 100, resets_at: '2026-12-30T11:34:55.776Z' },
      }, models: {}, limited: null,
    } },
  },
};

test('limits prints measured plan, expiry, rates and windows while another key fails', async (t) => {
  const plans = {
    main: { secret: 'sk-test-limits-main', ...LIMITS_PLAN },
    rejected: { secret: 'sk-test-limits-rejected', ...refused(401, 'invalid_api_key') },
  };
  const result = await limitsWithStub(t, plans);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, [
    'main',
    '  Plan      free · key expires 2026-12-30 14:08 UTC',
    '  Rate      30 requests/minute · 4 at the same time',
    '  5 hours   0 of 2 credits used · not started',
    '  Week      0.21 of 5 credits used · resets in 7 d 11 h 35 min',
    '  Month     10 of 10 credits used · used up · resets in 30 d 11 h 35 min',
    'rejected',
    '  /key: HTTP 401, invalid_api_key',
    '  /limits: HTTP 401, invalid_api_key',
    '',
  ].join('\n'));
  for (const { secret } of Object.values(plans)) assert.ok(!(result.stdout + result.stderr).includes(secret));
});

test('limits exits 1 when no key answers and keeps network errors free of secrets', async (t) => {
  const result = await limitsWithStub(t, {
    offline: { secret: 'sk-test-limits-offline', network: true },
    refused: { secret: 'sk-test-limits-refused', ...refused(403, 'plan_required') },
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, 'offline\n  /key: could not connect\n  /limits: could not connect\nrefused\n  /key: HTTP 403, plan_required\n  /limits: HTTP 403, plan_required\n');
  assert.equal(result.stderr, '');
});

test('limits without keys uses the models error and rejects arguments before loading state', async (t) => {
  const config = await tempConfig(t);
  const models = await run(['models'], { config });
  const limits = await run(['limits'], { config });
  assert.equal(limits.code, 1);
  assert.equal(limits.stderr, models.stderr);
  assert.equal(limits.stdout, '');
  const extra = await run(['limits', '--port', '9000'], { config });
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /Usage: cckit limits/);
});

test('limits formats expired and expiring keys but invents no missing fields', async (t) => {
  const result = await limitsWithStub(t, {
    expired: { secret: 'sk-test-limits-expired', paths: {
      '/v1/key': { body: { expires_at: '2026-11-29T10:11:12Z' } }, '/v1/limits': { body: {} },
    } },
    expiring: { secret: 'sk-test-limits-expiring', paths: {
      '/v1/key': { body: { plan: 'free', expires_at: '2026-12-02T10:11:12Z' } }, '/v1/limits': { body: {} },
    } },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, [
    'expired', '  Plan      key expires 2026-11-29 10:11 UTC (expired)',
    'expiring', '  Plan      free · key expires 2026-12-02 10:11 UTC (expires in 3 days)', '',
  ].join('\n'));
});

test('limits shows a reset as the time left, so no clock time can be read in the wrong time zone', async (t) => {
  // The stubbed clock reads 2026-11-30 00:00:00 UTC.
  const windows = (five, week, month) => ({ secret: `sk-test-reset-${five.length}`, paths: {
    '/v1/key': { body: {} },
    '/v1/limits': { body: { windows: {
      five_hour: { used: 1.95, limit: 2, remaining: 0.05, resets_at: five },
      weekly: { used: 1, limit: 5, remaining: 4, resets_at: week },
      monthly: { used: 1, limit: 10, remaining: 9, resets_at: month },
    } } },
  } });
  const result = await limitsWithStub(t, {
    soon: windows('2026-11-30T03:12:00Z', '2026-11-30T00:00:45.5Z', '2026-12-01T00:00:00Z'),
    past: windows('2026-11-29T23:59:59.000Z', '2026-11-30T00:00:00Z', '2026-11-30T01:00:00Z'),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, [
    'soon',
    '  5 hours   1.95 of 2 credits used · resets in 3 h 12 min',
    '  Week      1 of 5 credits used · resets in 1 min',
    '  Month     1 of 10 credits used · resets in 1 d',
    'past',
    '  5 hours   1.95 of 2 credits used · resets now',
    '  Week      1 of 5 credits used · resets now',
    '  Month     1 of 10 credits used · resets in 1 h',
    '',
  ].join('\n'));
  assert.doesNotMatch(result.stdout, /UTC/);
});

test('limits keeps partial answers, rounds credits and explains unusable bodies', async (t) => {
  const result = await limitsWithStub(t, {
    details: { secret: 'sk-test-only-details', paths: {
      '/v1/key': { body: { plan: 'free', expires_at: '2026-11-30T12:00:00Z' } },
      '/v1/limits': { body: 'not an object' },
    } },
    windows: { secret: 'sk-test-only-windows', paths: {
      '/v1/key': { ...refused(401, 'invalid_api_key') },
      '/v1/limits': { body: { windows: { five_hour: { used: 0.005739, limit: 2, remaining: 1.994261 }, weekly: { used: 1.996, limit: 2, remaining: 0.004 } } } },
    } },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, [
    'details', '  /limits: unusable response', '  Plan      free · key expires 2026-11-30 12:00 UTC (expires in 1 day)',
    'windows', '  /key: HTTP 401, invalid_api_key', '  5 hours   <0.01 of 2 credits used', '  Week      1.99 of 2 credits used', '',
  ].join('\n'));
});

test('start exits 78 when the port is already in use', async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));

  const catalog = { body: { object: 'list', data: [{ id: 'glm-5.3-flash-free' }] } };
  const result = await startWithStub(t, { 'sk-a': catalog }, blocker.address().port);
  assert.equal(result.code, 78, result.stderr);
  assert.match(result.stderr, /^Could not start the proxy: .*EADDRINUSE/);
});
