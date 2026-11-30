import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'src', 'cli.mjs');
const packageFile = path.join(root, 'package.json');

async function tempConfig(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, { config, input = '', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, XDG_CONFIG_HOME: config, ...env },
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
  assert.ok((await stat(cli)).mode & 0o111, 'src/cli.mjs is executable');
});

test('bare start without keys fails before touching the proxy or a provider', async (t) => {
  const config = await tempConfig(t);
  for (const args of [[], ['start']]) {
    const result = await run(args, { config });
    assert.equal(result.code, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /No CCode API keys stored/);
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
  assert.equal((await stat(statePath)).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(config, 'ccode-kit'))).mode & 0o777, 0o700);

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
  assert.equal(first.stdout.trim().split('\n').length, 2);
  assert.match(first.stdout, /Chat Completions base URL: http:\/\/127\.0\.0\.1:8467\/v1/);
  const keyLine = first.stdout.split('\n').find((line) => line.startsWith('Local API key: '));
  assert.ok(keyLine, first.stdout);
  const proxyKey = keyLine.slice('Local API key: '.length).trim();
  assert.match(proxyKey, /^cckit_[0-9a-f]{64}$/);
  assert.ok(!first.stdout.includes(secret));

  await run(['keys', 'add', 'upstream', '--stdin'], { config, input: `${secret}\n` });

  const second = await run(['connection', '--port', '9123'], { config });
  assert.equal(second.code, 0, second.stderr);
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
    env: { HOME: home },
    input: `${secret}\n`,
  });
  assert.equal(result.code, 0, result.stderr);

  const state = JSON.parse(
    await readFile(path.join(home, '.config', 'ccode-kit', 'state.json'), 'utf8'),
  );
  assert.equal(state.keys.home, secret);
});
