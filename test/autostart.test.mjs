import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createAutostart } from '../src/autostart.mjs';

const LABEL = 'io.github.zepigit.ccode-kit';
const UNIT = 'ccode-kit.service';
const TASK = 'CCode-Kit Proxy';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-autostart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Every platform's files, whatever their path style, land under one real temp directory.
function virtualFs(root) {
  // Characters Windows does not allow in file names are spelled out, so the suite runs there too.
  const host = (file) =>
    path.join(root, file.replace(/^([A-Za-z]):/, '$1').replaceAll('\\', '/').replace(/[<>"|?*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`));
  return {
    host,
    fs: {
      mkdir: (file, options) => mkdir(host(file), options),
      writeFile: (file, data, options) => writeFile(host(file), data, options),
      readFile: (file, options) => readFile(host(file), options),
      rm: (file, options) => rm(host(file), options),
      access: (file) => stat(host(file)).then(() => {}),
    },
    read: (file, encoding) => readFile(host(file), encoding),
    exists: (file) => stat(host(file)).then(() => true, () => false),
  };
}

function fakeRun(respond = () => undefined) {
  const calls = [];
  async function run(file, args) {
    const command = [file, ...args].join(' ');
    calls.push(command);
    return { code: 0, stdout: '', stderr: '', ...respond(command, calls.length) };
  }
  run.calls = calls;
  return run;
}

function parseIni(text) {
  const sections = {};
  let current;
  for (const line of text.split('\n')) {
    const heading = /^\[(.+)\]$/.exec(line);
    if (heading) current = sections[heading[1]] = {};
    else if (current && line.includes('=') && !line.startsWith('#')) {
      const at = line.indexOf('=');
      current[line.slice(0, at)] = line.slice(at + 1);
    }
  }
  return sections;
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
const decode = (text) => text.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => ENTITIES[entity]);

function parsePlist(text) {
  const tokens = [...text.slice(text.indexOf('<dict>')).matchAll(/<(\/?)([a-z]+)(\/?)>([^<]*)/g)].map((m) => ({
    close: m[1] === '/',
    name: m[2],
    text: decode(m[4]),
  }));
  let at = 0;
  function read() {
    const token = tokens[at++];
    if (token.name === 'true' || token.name === 'false') return token.name === 'true';
    if (token.name === 'string' || token.name === 'integer') {
      at++;
      return token.name === 'integer' ? Number(token.text) : token.text;
    }
    if (token.name === 'array') {
      const items = [];
      while (!tokens[at].close) items.push(read());
      at++;
      return items;
    }
    assert.equal(token.name, 'dict');
    const dict = {};
    while (!tokens[at].close) {
      const key = tokens[at++].text;
      at++;
      dict[key] = read();
    }
    at++;
    return dict;
  }
  return read();
}

// Well-formedness check plus a tree for lookups; rejects raw ampersands and unbalanced tags.
function parseXml(text) {
  const body = text.replace(/^<\?xml[^>]*\?>\s*/, '');
  assert.ok(!/&(?!(?:amp|lt|gt|quot|apos);)/.test(body), 'raw ampersand in XML');
  const root = { name: '#root', children: [], text: '' };
  const stack = [root];
  for (const m of body.matchAll(/<(\/?)([A-Za-z][\w.-]*)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g)) {
    const top = stack.at(-1);
    if (m[5] !== undefined) top.text += decode(m[5]);
    else if (m[1]) {
      assert.equal(top.name, m[2], `closing </${m[2]}> does not match <${top.name}>`);
      stack.pop();
    } else {
      const node = { name: m[2], children: [], text: '' };
      top.children.push(node);
      if (!m[4]) stack.push(node);
    }
  }
  assert.equal(stack.length, 1, 'unclosed element');
  assert.equal(root.children.length, 1, 'exactly one root element');
  return root.children[0];
}

function findXml(node, route) {
  return route.split('/').reduce((current, name) => current?.children.find((child) => child.name === name), node);
}

function xmlText(node, route) {
  const found = findXml(node, route);
  assert.ok(found, `missing <${route}>`);
  return found.text.trim();
}

// With mocked timers, advances time until the promise settles, so polling loops finish without real waiting.
async function settle(t, pending) {
  let finished = false;
  const outcome = pending.finally(() => {
    finished = true;
  });
  outcome.catch(() => {});
  while (!finished) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(250);
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Linux

async function linuxFixture(t, { env = {}, respond, nodePath = '/usr/bin/node', cliPath = '/opt/ccode-kit/src/cli.mjs' } = {}) {
  const vfs = virtualFs(await tempDir(t));
  const run = fakeRun(respond);
  const autostart = createAutostart({ platform: 'linux', home: '/home/tester', env, nodePath, cliPath, run, fs: vfs.fs });
  return { autostart, run, vfs, unitPath: `/home/tester/.config/systemd/user/${UNIT}` };
}

test('linux: enable writes a user unit that retries every 30 s without limit except after exit 78, and starts it', async (t) => {
  const { autostart, run, vfs, unitPath } = await linuxFixture(t);
  await autostart.enable({ port: 9001 });

  const unit = parseIni(await vfs.read(unitPath, 'utf8'));
  assert.equal(unit.Service.ExecStart, '"/usr/bin/node" "/opt/ccode-kit/src/cli.mjs" start --port 9001');
  assert.equal(unit.Service.Restart, 'on-failure');
  assert.equal(unit.Install.WantedBy, 'default.target');
  assert.equal(unit.Service.Environment, undefined);
  assert.equal(unit.Service.RestartSec, '30');
  assert.equal(unit.Service.RestartPreventExitStatus, '78', 'exit 78 means the user has to act, so it is not restarted');
  assert.equal(unit.Unit.StartLimitIntervalSec, '0', 'no start rate limit that could end the retries');
  assert.equal(unit.Unit.StartLimitBurst, undefined);

  assert.deepEqual(run.calls, [
    'systemctl --user show --property=UnitPath --value',
    'systemctl --user daemon-reload',
    `systemctl --user enable ${UNIT}`,
    `systemctl --user restart ${UNIT}`,
  ]);
});

test('linux: the unit goes into the folder the user manager searches, whatever XDG_CONFIG_HOME says here or in its service environment', async (t) => {
  const runtime = '/run/user/1000/systemd';
  const searched = (config) => `${config}/systemd/user.control ${runtime}/user.control ${runtime}/transient ${config}/systemd/user /etc/systemd/user ${runtime}/user /usr/lib/systemd/user\n`;
  for (const [unitPath, expected] of [
    [searched('/srv/cfg'), `/srv/cfg/systemd/user/${UNIT}`],
    // systemctl writes a space as \x20, a backslash as \x5c and every byte of "ü" as its own \xNN.
    [searched('/srv/My\\x20Conf\\x5cig\\x20f\\xc3\\xbcr'), `/srv/My Conf\\ig für/systemd/user/${UNIT}`],
    // An old systemd without the ".control" folders still searches ~/.config; a failing command or an empty answer says nothing.
    ['/home/tester/.config/systemd/user /etc/systemd/user\n', `/home/tester/.config/systemd/user/${UNIT}`],
    [undefined, `/home/tester/.config/systemd/user/${UNIT}`],
    ['\n', `/home/tester/.config/systemd/user/${UNIT}`],
    // A manager started with SYSTEMD_UNIT_PATH searches neither: the unit goes into the folder it searches first.
    ['/srv/custom-units /srv/more-units\n', `/srv/custom-units/${UNIT}`],
  ]) {
    const { autostart, vfs } = await linuxFixture(t, {
      env: { XDG_CONFIG_HOME: '/tmp/only-in-this-shell' },
      respond: (command) => {
        if (command.endsWith('show --property=UnitPath --value')) return unitPath === undefined ? { code: 1, stderr: 'Failed to connect to bus\n' } : { stdout: unitPath };
        // What the manager hands to services is not where it looks for units.
        if (command.endsWith('show-environment')) return { stdout: 'XDG_CONFIG_HOME=/srv/exported-to-services\n' };
      },
    });
    await autostart.enable({ port: 9001 });
    assert.equal(await vfs.exists(expected), true, expected);
    assert.equal(await vfs.exists(`/tmp/only-in-this-shell/systemd/user/${UNIT}`), false);
    assert.equal((await autostart.status()).port, 9001);
    await autostart.disable();
    assert.equal(await vfs.exists(expected), false);
  }
});

test('linux: unit quoting survives spaces, ampersands, %, $ and backslashes; XDG_CONFIG_HOME carries over', async (t) => {
  const env = { XDG_CONFIG_HOME: '/srv/My Config & Co' };
  const { autostart, vfs, unitPath } = await linuxFixture(t, {
    env,
    // systemd expands "$" in arguments but not in the program path.
    nodePath: '/opt/Node & Co/100%/$HOME/bin/node',
    cliPath: '/opt/100% $HOME\\app "x"/cli.mjs',
  });
  await autostart.enable({ port: 8467 });

  const unit = parseIni(await vfs.read(unitPath, 'utf8'));
  assert.equal(
    unit.Service.ExecStart,
    '"/opt/Node & Co/100%%/$HOME/bin/node" "/opt/100%% $$HOME\\\\app \\"x\\"/cli.mjs" start --port 8467',
  );
  assert.equal(unit.Service.Environment, '"XDG_CONFIG_HOME=/srv/My Config & Co"');
});

test('linux: a Node.js path systemd cannot run is rejected before anything is written or run', async (t) => {
  const { autostart, run, vfs, unitPath } = await linuxFixture(t, { nodePath: '/opt/no"de/node' });
  await assert.rejects(autostart.enable({ port: 8467 }), /quote or backslash/);
  assert.equal(await vfs.exists(unitPath), false);
  assert.deepEqual(run.calls, []);
});

test('linux: enabling twice leaves the same unit and restarts again', async (t) => {
  const { autostart, run, vfs, unitPath } = await linuxFixture(t);
  await autostart.enable({ port: 8467 });
  const first = await vfs.read(unitPath, 'utf8');
  await autostart.enable({ port: 8467 });
  assert.equal(await vfs.read(unitPath, 'utf8'), first);
  assert.equal(run.calls.filter((call) => call.endsWith(`restart ${UNIT}`)).length, 2);
});

test('linux: a failing systemctl step is named with the tail of its stderr', async (t) => {
  const { autostart, run } = await linuxFixture(t, {
    respond: (command) =>
      command.endsWith(`enable ${UNIT}`)
        ? { code: 1, stderr: `Failed to enable unit: Unit file ${UNIT} does not exist.\n` }
        : undefined,
  });
  await assert.rejects(autostart.enable({ port: 8467 }), (error) => {
    assert.match(error.message, /systemctl --user enable ccode-kit\.service/);
    assert.match(error.message, /Unit file ccode-kit\.service does not exist/);
    return true;
  });
  assert.ok(!run.calls.some((call) => call.includes(' restart ')));
});

test('linux: invalid ports never reach a unit file', async (t) => {
  const { autostart, run } = await linuxFixture(t);
  for (const port of [0, 70000, 1.5, '8467; rm -rf', undefined]) {
    await assert.rejects(autostart.enable({ port }), /port/i);
  }
  assert.deepEqual(run.calls, []);
});

test('linux: status maps systemctl results and reads the port back from the unit', async (t) => {
  let answers = { enabled: { code: 0, stdout: 'enabled\n' }, active: { code: 0, stdout: 'active\n' } };
  const { autostart } = await linuxFixture(t, {
    respond: (command) => {
      if (command.endsWith(`is-enabled ${UNIT}`)) return answers.enabled;
      if (command.endsWith(`is-active ${UNIT}`)) return answers.active;
    },
  });

  assert.deepEqual(await autostart.status(), { enabled: true, running: true }, 'no unit file, so no port');
  await autostart.enable({ port: 9001 });
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 9001 });

  answers = { enabled: { code: 1, stdout: 'disabled\n' }, active: { code: 3, stdout: 'inactive\n' } };
  assert.deepEqual(await autostart.status(), { enabled: false, running: false, port: 9001 });

  answers = { enabled: { code: 0, stdout: 'static\n' }, active: { code: 3, stdout: 'activating\n' } };
  assert.deepEqual(await autostart.status(), { enabled: false, running: false, port: 9001 });
});

test('linux: disable stops and removes the unit, and is fine when nothing is installed', async (t) => {
  const { autostart, run, vfs, unitPath } = await linuxFixture(t);
  await autostart.enable({ port: 8467 });
  run.calls.length = 0;
  await autostart.disable();
  assert.deepEqual(run.calls, [`systemctl --user disable --now ${UNIT}`, 'systemctl --user daemon-reload']);
  assert.equal(await vfs.exists(unitPath), false);

  const missing = await linuxFixture(t, {
    respond: (command) =>
      command.includes('disable --now') ? { code: 1, stderr: `Failed to disable unit: Unit file ${UNIT} does not exist.\n` } : undefined,
  });
  await missing.autostart.disable();
  assert.deepEqual(missing.run.calls, ['systemctl --user show --property=UnitPath --value', `systemctl --user disable --now ${UNIT}`]);
});

test('linux: a failed disable keeps the unit so it can be retried', async (t) => {
  let failing = false;
  const { autostart, vfs, unitPath } = await linuxFixture(t, {
    respond: (command) =>
      failing && command.includes('disable --now') ? { code: 1, stderr: 'Failed to connect to bus: No medium found\n' } : undefined,
  });
  await autostart.enable({ port: 8467 });
  failing = true;
  await assert.rejects(autostart.disable(), /disable --now.*No medium found/);
  assert.equal(await vfs.exists(unitPath), true);
});

test('linux: stop and restart are one systemctl call each and name a failing one', async (t) => {
  let failing = false;
  const { autostart, run } = await linuxFixture(t, {
    respond: (command) => (failing && command.endsWith(`restart ${UNIT}`) ? { code: 5, stderr: `Failed to restart ${UNIT}: Unit ${UNIT} not found.\n` } : undefined),
  });
  await autostart.stop();
  await autostart.restart();
  assert.deepEqual(run.calls, [`systemctl --user stop ${UNIT}`, `systemctl --user restart ${UNIT}`]);

  failing = true;
  await assert.rejects(autostart.restart(), /systemctl --user restart ccode-kit\.service.*not found/);
});

test('linux: stop keeps the enabled unit and restart starts a stopped proxy', async (t) => {
  let enabled = false;
  let running = false;
  const { autostart, run, vfs, unitPath } = await linuxFixture(t, { respond: (command) => {
    if (command.includes('is-enabled')) return { code: enabled ? 0 : 1, stdout: enabled ? 'enabled' : 'disabled' };
    if (command.includes('is-active')) return { code: running ? 0 : 3 };
    if (command.includes(' enable ')) enabled = true;
    if (command.includes(' restart ')) running = true;
    if (command.includes(' stop ')) running = false;
  } });
  await autostart.enable({ port: 9001 });
  const definition = await vfs.read(unitPath, 'utf8');
  run.calls.length = 0;
  await autostart.stop();
  assert.ok(run.calls.includes('systemctl --user stop ' + UNIT));
  assert.deepEqual(await autostart.status(), { enabled: true, running: false, port: 9001 });
  await autostart.stop();
  await autostart.restart();
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 9001 });
  assert.equal(await vfs.read(unitPath, 'utf8'), definition);
  assert.ok(!run.calls.some((call) => /disable|daemon-reload/.test(call)));
});

test('linux: stop accepts an externally disabled but running unit', async (t) => {
  const { autostart, run } = await linuxFixture(t, { respond: (command) => {
    if (command.includes('is-enabled')) return { code: 1, stdout: 'disabled' };
    if (command.includes('is-active')) return { code: 0 };
  } });
  await autostart.stop();
  assert.equal(run.calls.at(-1), 'systemctl --user stop ' + UNIT);
});

test('linux: support follows the user manager and names the reason when it is missing', async (t) => {
  const ok = await linuxFixture(t);
  assert.deepEqual(await ok.autostart.support(), { supported: true });
  assert.deepEqual(ok.run.calls, ['systemctl --user show-environment']);

  const broken = await linuxFixture(t, { respond: () => ({ code: 1, stderr: 'Failed to connect to bus: No medium found\n' }) });
  const result = await broken.autostart.support();
  assert.equal(result.supported, false);
  assert.match(result.reason, /No systemd user session/);
  assert.match(result.reason, /No medium found/);
});

test('linux: the log hint points at the journal', async (t) => {
  const { autostart } = await linuxFixture(t);
  assert.match(autostart.logHint(), /journalctl --user -u ccode-kit/);
});

// ---------------------------------------------------------------------------
// macOS

const MAC_HOME = '/Users/tester';
const MAC_TARGET = `gui/501/${LABEL}`;
const MAC_PLIST = `${MAC_HOME}/Library/LaunchAgents/${LABEL}.plist`;
const MAC_LOG = `${MAC_HOME}/Library/Logs/ccode-kit/proxy.log`;

// Models what launchctl documents and what Homebrew and OpenClaw report: bootstrap of a loaded label fails with EIO,
// bootout returns before the job is gone, and "print" of an unknown service fails.
function launchdSimulator({ lag = 0, startLag = 0, loaded = false, running = false, bootstrapFailure } = {}) {
  const state = { loaded, running, leaving: false, polls: 0, booting: false, bootPolls: 0, domain: true };
  const respond = (command) => {
    if (command === 'launchctl print gui/501') return state.domain ? {} : { code: 113, stderr: 'Could not find domain for user gui: 501\n' };
    if (command === `launchctl print ${MAC_TARGET}`) {
      if (state.leaving && state.polls-- <= 0) state.loaded = state.leaving = false;
      if (state.booting && state.bootPolls-- <= 0) state.running = !(state.booting = false);
      if (!state.loaded) return { code: 113, stderr: `Could not find service "${LABEL}" in domain for user gui: 501\n` };
      return { stdout: `${MAC_TARGET} = {\n\tactive count = 1\n\tstate = ${state.running ? 'running' : 'not running'}\n${state.running ? '\tpid = 4242\n' : ''}}\n` };
    }
    if (command.startsWith('launchctl bootstrap ')) {
      if (bootstrapFailure) return bootstrapFailure;
      if (state.loaded) return { code: 5, stderr: 'Bootstrap failed: 5: Input/output error\n' };
      state.loaded = true;
      state.running = startLag === 0;
      state.booting = startLag > 0;
      state.bootPolls = startLag;
      return {};
    }
    if (command === `launchctl bootout ${MAC_TARGET}`) {
      if (!state.loaded) return { code: 3, stderr: 'Boot-out failed: 3: No such process\n' };
      state.running = false;
      state.leaving = lag > 0;
      state.polls = lag;
      state.loaded = lag > 0;
      return {};
    }
    if (command === `launchctl kickstart -k ${MAC_TARGET}`) return state.loaded ? {} : { code: 113, stderr: 'Could not find service\n' };
  };
  return { state, respond };
}

async function macFixture(t, { env = {}, sim = launchdSimulator(), nodePath = '/usr/local/bin/node', cliPath = '/opt/ccode-kit/src/cli.mjs' } = {}) {
  const vfs = virtualFs(await tempDir(t));
  const run = fakeRun(sim.respond);
  const autostart = createAutostart({ platform: 'darwin', home: MAC_HOME, uid: 501, env, nodePath, cliPath, run, fs: vfs.fs });
  return { autostart, run, vfs, sim };
}

test('macos: enable writes a LaunchAgent that restarts only after failures every 30 s, then loads it', async (t) => {
  const { autostart, run, vfs, sim } = await macFixture(t, { cliPath: '/Users/tester/R&D <beta>/ccode-kit/src/cli.mjs' });
  await autostart.enable({ port: 9001 });

  const plist = parsePlist(await vfs.read(MAC_PLIST, 'utf8'));
  assert.equal(plist.Label, LABEL);
  const [shell, flag, script, log, ...proxy] = plist.ProgramArguments;
  assert.deepEqual([shell, flag, typeof script, log], ['/bin/sh', '-c', 'string', MAC_LOG]);
  assert.deepEqual(proxy, ['/usr/local/bin/node', '/Users/tester/R&D <beta>/ccode-kit/src/cli.mjs', 'start', '--port', '9001'], 'paths are positional parameters');
  assert.equal(plist.RunAtLoad, true);
  assert.deepEqual(plist.KeepAlive, { SuccessfulExit: false });
  assert.equal(plist.ThrottleInterval, 30);
  assert.equal(plist.StandardOutPath, MAC_LOG);
  assert.equal(plist.StandardErrorPath, MAC_LOG);
  assert.equal(plist.EnvironmentVariables, undefined);
  assert.equal(await vfs.exists(path.posix.dirname(MAC_LOG)), true, 'the log directory exists before launchd opens the log');
  if (process.platform !== 'win32') {
    assert.equal((await stat(vfs.host(MAC_PLIST))).mode & 0o022, 0, 'launchd refuses group- or world-writable agents');
  }

  assert.deepEqual(run.calls, [
    `launchctl print ${MAC_TARGET}`,
    `launchctl enable ${MAC_TARGET}`,
    `launchctl bootstrap gui/501 ${MAC_PLIST}`,
    `launchctl print ${MAC_TARGET}`,
  ]);
  assert.deepEqual([sim.state.loaded, sim.state.running], [true, true]);
});

test('macos: the wrapper turns exit 78 into a clean exit and passes every other status on', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tempDir(t);
  const stub = path.join(dir, 'node & stub');
  const cliPath = path.join(dir, 'My CLI & co', 'cli.mjs');
  const record = path.join(dir, 'argv.txt');
  await writeFile(stub, ['#!/bin/sh', 'printf \'%s\\n\' "$@" > "$STUB_RECORD"', 'case "$STUB_EXIT" in signal) kill -TERM $$ ;; esac', 'exit "$STUB_EXIT"', ''].join('\n'));
  await chmod(stub, 0o755);

  const { autostart, vfs } = await macFixture(t, { nodePath: stub, cliPath });
  await autostart.enable({ port: 9001 });
  const [shell, ...args] = parsePlist(await vfs.read(MAC_PLIST, 'utf8')).ProgramArguments;

  // launchd restarts after a non-zero exit and leaves the job stopped after a clean one.
  const cases = [[0, 0], [78, 0], [1, 1], [77, 77], [79, 79], [255, 255], ['signal', 128 + 15]];
  for (const [proxyExit, expected] of cases) {
    const result = spawnSync(shell, args, { env: { ...process.env, STUB_EXIT: String(proxyExit), STUB_RECORD: record } });
    assert.equal(result.status, expected, `proxy exit ${proxyExit}: ${result.stderr}`);
  }
  assert.deepEqual((await readFile(record, 'utf8')).trimEnd().split('\n'), [cliPath, 'start', '--port', '9001']);

  // The log path is the wrapper's "$0": a log past 1 MiB is started over before the proxy runs, a smaller one is kept.
  const log = path.join(dir, 'proxy & log.txt');
  const [flag, script, , ...proxy] = args;
  const env = { ...process.env, STUB_EXIT: '0', STUB_RECORD: record };
  await writeFile(log, 'x'.repeat(1024 * 1024));
  assert.equal(spawnSync(shell, [flag, script, log, ...proxy], { env }).status, 0);
  assert.equal((await stat(log)).size, 1024 * 1024);
  await writeFile(log, 'x'.repeat(1024 * 1024 + 1));
  assert.equal(spawnSync(shell, [flag, script, log, ...proxy], { env }).status, 0);
  assert.equal((await stat(log)).size, 0);
});

test('macos: XDG_CONFIG_HOME carries over to the background proxy', async (t) => {
  const { autostart, vfs } = await macFixture(t, { env: { XDG_CONFIG_HOME: '/Users/tester/My Config & Co' } });
  await autostart.enable({ port: 8467 });
  const plist = parsePlist(await vfs.read(MAC_PLIST, 'utf8'));
  assert.deepEqual(plist.EnvironmentVariables, { XDG_CONFIG_HOME: '/Users/tester/My Config & Co' });
});

test('macos: enable unloads an already loaded agent and waits for launchd before loading it again', async (t) => {
  const sim = launchdSimulator({ loaded: true, running: true, lag: 1 });
  const { autostart, run } = await macFixture(t, { sim });
  await autostart.enable({ port: 8467 });

  assert.deepEqual(run.calls, [
    `launchctl print ${MAC_TARGET}`,
    `launchctl bootout ${MAC_TARGET}`,
    `launchctl print ${MAC_TARGET}`,
    `launchctl print ${MAC_TARGET}`,
    `launchctl enable ${MAC_TARGET}`,
    `launchctl bootstrap gui/501 ${MAC_PLIST}`,
    `launchctl print ${MAC_TARGET}`,
  ]);
  assert.deepEqual([sim.state.loaded, sim.state.running], [true, true]);
});

test('macos: enable returns once launchd has actually started the job', async (t) => {
  const sim = launchdSimulator({ startLag: 2 });
  const { autostart, run } = await macFixture(t, { sim });
  await autostart.enable({ port: 8467 });
  const afterBootstrap = run.calls.slice(run.calls.findIndex((call) => call.startsWith('launchctl bootstrap')) + 1);
  assert.deepEqual(afterBootstrap, Array(3).fill(`launchctl print ${MAC_TARGET}`), 'two polls saw it still starting, the third saw it running');
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 8467 });
});

test('macos: enabling twice is idempotent', async (t) => {
  const { autostart, vfs, sim } = await macFixture(t);
  await autostart.enable({ port: 8467 });
  const first = await vfs.read(MAC_PLIST, 'utf8');
  await autostart.enable({ port: 8467 });
  assert.equal(await vfs.read(MAC_PLIST, 'utf8'), first);
  assert.deepEqual([sim.state.loaded, sim.state.running], [true, true]);
});

test('macos: a failing bootstrap names the step, shows stderr and says where to run it', async (t) => {
  const sim = launchdSimulator({ bootstrapFailure: { code: 125, stderr: 'Bootstrap failed: 125: Domain does not support specified action\n' } });
  const { autostart } = await macFixture(t, { sim });
  await assert.rejects(autostart.enable({ port: 8467 }), (error) => {
    assert.match(error.message, /launchctl bootstrap gui\/501/);
    assert.match(error.message, /Domain does not support specified action/);
    assert.match(error.message, /Terminal/);
    return true;
  });
});

test('macos: status reports loaded, running and the configured port', async (t) => {
  const sim = launchdSimulator();
  const { autostart } = await macFixture(t, { sim });
  assert.deepEqual(await autostart.status(), { enabled: false, running: false });

  await autostart.enable({ port: 9001 });
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 9001 });

  sim.state.running = false;
  assert.deepEqual(await autostart.status(), { enabled: true, running: false, port: 9001 });

  sim.state.loaded = false;
  assert.deepEqual(await autostart.status(), { enabled: true, running: false, port: 9001 });
});

test('macos: disable unloads and removes the agent, and is fine when nothing is installed', async (t) => {
  const { autostart, run, vfs, sim } = await macFixture(t);
  await autostart.disable();
  assert.deepEqual(run.calls, [`launchctl print ${MAC_TARGET}`]);

  await autostart.enable({ port: 8467 });
  run.calls.length = 0;
  await autostart.disable();
  assert.equal(run.calls[1], `launchctl bootout ${MAC_TARGET}`);
  assert.equal(sim.state.loaded, false);
  assert.equal(await vfs.exists(MAC_PLIST), false);
});

test('macos: restart kicks a loaded agent and reloads an unloaded one', async (t) => {
  const sim = launchdSimulator();
  const { autostart, run } = await macFixture(t, { sim });

  await autostart.enable({ port: 8467 });
  run.calls.length = 0;
  await autostart.restart();
  assert.deepEqual(run.calls, [`launchctl print ${MAC_TARGET}`, `launchctl kickstart -k ${MAC_TARGET}`]);

  sim.state.loaded = false;
  sim.state.running = false;
  run.calls.length = 0;
  await autostart.restart();
  assert.deepEqual(run.calls, [
    `launchctl print ${MAC_TARGET}`,
    `launchctl enable ${MAC_TARGET}`,
    `launchctl bootstrap gui/501 ${MAC_PLIST}`,
    `launchctl print ${MAC_TARGET}`,
  ]);
  assert.equal(sim.state.running, true);
});

test('macos: stop unloads without removing the plist and restart bootstraps it again', async (t) => {
  const { autostart, run, vfs, sim } = await macFixture(t);
  await autostart.enable({ port: 9001 });
  const definition = await vfs.read(MAC_PLIST, 'utf8');
  run.calls.length = 0;
  await autostart.stop();
  assert.ok(run.calls.includes('launchctl bootout ' + MAC_TARGET));
  assert.equal(sim.state.loaded, false);
  assert.deepEqual(await autostart.status(), { enabled: true, running: false, port: 9001 });
  await autostart.stop();
  await autostart.restart();
  assert.ok(run.calls.includes('launchctl bootstrap gui/501 ' + MAC_PLIST));
  assert.equal(sim.state.running, true);
  assert.equal(await vfs.read(MAC_PLIST, 'utf8'), definition);
  assert.ok(!run.calls.some((call) => call.includes('kickstart')));
});

test('macos: support needs a desktop login session for the user', async (t) => {
  assert.deepEqual(await (await macFixture(t)).autostart.support(), { supported: true });

  const sim = launchdSimulator();
  sim.state.domain = false;
  const result = await (await macFixture(t, { sim })).autostart.support();
  assert.equal(result.supported, false);
  assert.match(result.reason, /desktop login session/);
  assert.match(result.reason, /Could not find domain/);
});

test('macos: the log hint points at the agent log', async (t) => {
  assert.match((await macFixture(t)).autostart.logHint(), /Library\/Logs\/ccode-kit\/proxy\.log/);
});

// ---------------------------------------------------------------------------
// Windows

const WIN_HOME = 'C:\\Users\\Jane Doe';
const WIN_ENV = { USERDOMAIN: 'PC-1', USERNAME: 'Jane Doe', SystemRoot: 'C:\\Windows' };
const WIN_NODE = 'C:\\Program Files (x86)\\nodejs\\node.exe';
const WIN_CLI = 'C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\ccode-kit\\src\\cli.mjs';
const WIN_STATE = 'C:\\Users\\Jane Doe\\.config\\ccode-kit';
const LIST_TASKS = 'schtasks /Query /FO CSV /NH';

// Models schtasks as far as the module relies on it; stdout of /XML is whatever was registered.
function schtasksSimulator(vfs, { endLag = 0, startLag = 0, createFailure } = {}) {
  const state = {
    task: undefined,
    running: false,
    registered: [],
    endsAfterPolls: undefined,
    startsAfterPolls: undefined,
    endFailure: undefined,
    endIgnored: false,
    queryFailure: undefined,
    listFailure: undefined,
  };
  const respond = async (command) => {
    if (command === 'whoami') return { stdout: 'pc-1\\jane doe\r\n' };
    if (!command.startsWith('schtasks ')) return undefined;
    const args = command.slice('schtasks '.length);
    if (args.startsWith(`/Create /TN ${TASK} /XML `)) {
      if (createFailure) return createFailure;
      const file = args.slice(`/Create /TN ${TASK} /XML `.length, -' /F'.length);
      state.task = (await vfs.read(file)).subarray(2).toString('utf16le');
      state.registered.push(await vfs.read(file));
      return {};
    }
    // Task Scheduler's messages are localized and a missing task exits 1 like any other failed query; only a listing says it is not there.
    if (args === '/Query /FO CSV /NH') {
      if (state.listFailure) return state.listFailure;
      return { stdout: `"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/A","Ready"\r\n${state.task ? `"\\${TASK}","N/A","Ready"\r\n` : ''}` };
    }
    if (!state.task) return { code: 1, stderr: 'FEHLER: Das System kann die angegebene Datei nicht finden.\r\n' };
    if (args === `/Query /TN \\${TASK} /XML`) return { stdout: state.task };
    if (args === `/Query /TN ${TASK} /FO CSV /NH /V`) {
      if (state.queryFailure) return state.queryFailure;
      if (state.endsAfterPolls !== undefined && state.endsAfterPolls-- <= 0) {
        state.running = false;
        state.endsAfterPolls = undefined;
      }
      if (state.startsAfterPolls !== undefined && state.startsAfterPolls-- <= 0) {
        state.running = true;
        state.startsAfterPolls = undefined;
      }
      const result = state.running ? '267009' : '0';
      return { stdout: `"PC-1","\\${TASK}","N/A","Status","Interactive only","11/30/2026 9:00:00 PM","${result}","Author"\r\n` };
    }
    if (args === `/End /TN ${TASK}`) {
      if (state.endFailure) return state.endFailure;
      if (!state.running) return { code: 1, stderr: 'ERROR: There is no running instance of the task.\r\n' };
      if (state.endIgnored) return {};
      if (endLag === 0) state.running = false;
      else state.endsAfterPolls = endLag;
      return {};
    }
    // Like Task Scheduler with IgnoreNew, a start request is silently dropped while the old run is still ending.
    if (args === `/Run /TN ${TASK}`) {
      if (state.endsAfterPolls !== undefined) return {};
      if (startLag === 0) state.running = true;
      else state.startsAfterPolls = startLag;
      return {};
    }
    if (args === `/Delete /TN ${TASK} /F`) {
      state.task = undefined;
      state.running = false;
      return {};
    }
  };
  return { state, respond };
}

async function winFixture(t, { env = WIN_ENV, nodePath = WIN_NODE, cliPath = WIN_CLI, simulator = {}, withTools = true } = {}) {
  const vfs = virtualFs(await tempDir(t));
  if (withTools) {
    await mkdir(vfs.host('C:\\Windows\\System32'), { recursive: true });
    for (const exe of ['schtasks.exe', 'wscript.exe']) await writeFile(vfs.host(`C:\\Windows\\System32\\${exe}`), '');
  }
  const sim = schtasksSimulator(vfs, simulator);
  const run = fakeRun();
  const recording = async (file, args) => {
    const command = [file, ...args].join(' ');
    run.calls.push(command);
    return { code: 0, stdout: '', stderr: '', ...(await sim.respond(command)) };
  };
  const autostart = createAutostart({ platform: 'win32', home: WIN_HOME, env, nodePath, cliPath, run: recording, fs: vfs.fs });
  return { autostart, run, vfs, sim };
}

async function readLauncher(vfs, stateDir = WIN_STATE) {
  const bytes = await vfs.read(`${stateDir}\\proxy-launcher.js`);
  assert.ok(bytes.every((byte) => byte < 0x80), 'plain ASCII: no code page or BOM decides how wscript reads it');
  return bytes.toString('utf8');
}

// Runs the launcher under stand-ins for Windows Script Host; each proxy run exits with the next code (0 once the list is used up).
// `logSizes` holds the log's size before each run (no log once the list is used up); `deleted` lists what the launcher removed.
function runLauncher(source, { exitCodes, logSizes = [], lockedLog = false }) {
  const runs = [];
  const sleeps = [];
  const deleted = [];
  let quit;
  const sandbox = {
    ActiveXObject: function (name) {
      if (name === 'Scripting.FileSystemObject') {
        this.FileExists = () => logSizes[runs.length] !== undefined;
        this.GetFile = () => ({ Size: logSizes[runs.length] });
        this.DeleteFile = (file) => {
          if (lockedLog) throw new Error('Permission denied');
          deleted.push({ file, beforeRun: runs.length });
        };
        return;
      }
      assert.equal(name, 'WScript.Shell');
      this.Run = (command, style, wait) => {
        runs.push({ command, style, wait });
        return exitCodes[runs.length - 1] ?? 0;
      };
    },
    WScript: {
      Sleep: (ms) => {
        sleeps.push(ms);
      },
      Quit: (code) => {
        quit = code;
      },
    },
  };
  vm.runInNewContext(source, sandbox);
  return { runs, sleeps, quit, deleted };
}

test('windows: enable registers a per-user logon task from a BOM-prefixed UTF-16 XML and starts it', async (t) => {
  const { autostart, run, vfs, sim } = await winFixture(t, { cliPath: 'C:\\Tom & Jerry\\ccode-kit\\src\\cli.mjs' });
  await autostart.enable({ port: 9001 });

  const xmlPath = `${WIN_STATE}\\proxy-task.xml`;
  const query = `schtasks /Query /TN ${TASK} /FO CSV /NH /V`;
  assert.deepEqual(run.calls, [
    `schtasks /End /TN ${TASK}`,
    query,
    LIST_TASKS,
    `schtasks /Create /TN ${TASK} /XML ${xmlPath} /F`,
    `schtasks /Run /TN ${TASK}`,
    query,
  ]);
  assert.equal(await vfs.exists(xmlPath), false, 'the registration XML is removed again');

  const bytes = sim.state.registered[0];
  assert.deepEqual([...bytes.subarray(0, 6)], [0xff, 0xfe, 0x3c, 0x00, 0x3f, 0x00], 'schtasks needs UTF-16 LE with a BOM');
  const text = bytes.subarray(2).toString('utf16le');
  assert.match(text, /^<\?xml version="1\.0" encoding="UTF-16"\?>/);
  const task = parseXml(text);
  assert.equal(task.name, 'Task');
  assert.equal(xmlText(task, 'Triggers/LogonTrigger/UserId'), 'PC-1\\Jane Doe');
  assert.equal(xmlText(task, 'Principals/Principal/UserId'), 'PC-1\\Jane Doe');
  assert.equal(xmlText(task, 'Principals/Principal/LogonType'), 'InteractiveToken');
  assert.equal(xmlText(task, 'Principals/Principal/RunLevel'), 'LeastPrivilege');
  assert.equal(xmlText(task, 'Settings/ExecutionTimeLimit'), 'PT0S');
  assert.equal(xmlText(task, 'Settings/DisallowStartIfOnBatteries'), 'false');
  assert.equal(xmlText(task, 'Settings/StopIfGoingOnBatteries'), 'false');
  assert.equal(xmlText(task, 'Settings/MultipleInstancesPolicy'), 'IgnoreNew');
  assert.equal(findXml(task, 'Settings/RestartOnFailure'), undefined, 'the launcher alone decides about restarts');
  assert.equal(xmlText(task, 'Actions/Exec/Command'), 'wscript.exe');
  assert.equal(xmlText(task, 'Actions/Exec/Arguments'), `//B //Nologo //E:JScript "${WIN_STATE}\\proxy-launcher.js"`);
  assert.equal(sim.state.running, true);
});

test('windows: the task XML stays well-formed and decodes back for a state directory with & and spaces', async (t) => {
  const env = { ...WIN_ENV, XDG_CONFIG_HOME: 'D:\\Tom & Jerry <cfg>' };
  const { autostart, sim } = await winFixture(t, { env });
  await autostart.enable({ port: 8467 });
  const task = parseXml(sim.state.registered[0].subarray(2).toString('utf16le'));
  assert.equal(xmlText(task, 'Actions/Exec/Arguments'), '//B //Nologo //E:JScript "D:\\Tom & Jerry <cfg>\\ccode-kit\\proxy-launcher.js"');
});

test('windows: the launcher runs the proxy hidden, appends its output to the state log and carries XDG_CONFIG_HOME', async (t) => {
  const plain = await winFixture(t);
  await plain.autostart.enable({ port: 9001 });
  const { runs } = runLauncher(await readLauncher(plain.vfs), { exitCodes: [0] });
  assert.deepEqual(runs, [
    {
      command:
        'cmd.exe /d /v:off /s /c ""C:\\Program Files (x86)\\nodejs\\node.exe" "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\ccode-kit\\src\\cli.mjs" start --port 9001 >> "C:\\Users\\Jane Doe\\.config\\ccode-kit\\proxy.log" 2>&1"',
      style: 0,
      wait: true,
    },
  ]);

  const env = { ...WIN_ENV, XDG_CONFIG_HOME: 'D:\\My Config & Co' };
  const custom = await winFixture(t, { env });
  await custom.autostart.enable({ port: 8467 });
  const launcher = runLauncher(await readLauncher(custom.vfs, 'D:\\My Config & Co\\ccode-kit'), { exitCodes: [0] });
  assert.equal(
    launcher.runs[0].command,
    'cmd.exe /d /v:off /s /c "set "XDG_CONFIG_HOME=D:\\My Config & Co" && "C:\\Program Files (x86)\\nodejs\\node.exe" "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\ccode-kit\\src\\cli.mjs" start --port 8467 >> "D:\\My Config & Co\\ccode-kit\\proxy.log" 2>&1"',
  );
});

test('windows: non-ASCII characters in paths reach the proxy command unchanged through an ASCII-only launcher', async (t) => {
  const cliPath = 'C:\\Users\\J\u00fcrgen \u041c\u0438\u0448\u0430 \ud83d\ude00\\ccode-kit\\src\\cli.mjs';
  const { autostart, vfs } = await winFixture(t, { cliPath });
  await autostart.enable({ port: 8467 });
  const { runs } = runLauncher(await readLauncher(vfs), { exitCodes: [0] });
  assert.ok(runs[0].command.includes(`"${cliPath}"`), runs[0].command);
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 8467 });
});

test('windows: the launcher restarts a failing proxy every 30 s without a limit and ends on exit 0 or 78', async (t) => {
  const { autostart, vfs } = await winFixture(t);
  await autostart.enable({ port: 8467 });
  const source = await readLauncher(vfs);

  const offline = runLauncher(source, { exitCodes: [...Array(500).fill(7), 0] });
  assert.equal(offline.runs.length, 501, 'a laptop that boots offline keeps trying until the network is back');
  assert.equal(offline.sleeps.length, 500);
  assert.ok(offline.sleeps.every((ms) => ms === 30_000));
  assert.equal(offline.quit, 0);

  for (const [exitCodes, runs] of [[[0], 1], [[78], 1], [[1, 78], 2], [[7, 7, 0], 3]]) {
    const result = runLauncher(source, { exitCodes });
    assert.equal(result.runs.length, runs, `exit codes ${exitCodes}`);
    assert.equal(result.sleeps.length, runs - 1);
    assert.equal(result.quit, 0);
  }

  for (const status of [1, 2, 77, 79, 255, 9009, -1073741819]) {
    assert.equal(runLauncher(source, { exitCodes: [status, 0] }).runs.length, 2, `exit ${status} is retried`);
  }
});

test('windows: the launcher starts a log over once it is past 1 MiB, before a run, and survives a log it cannot delete', async (t) => {
  const { autostart, vfs } = await winFixture(t);
  await autostart.enable({ port: 8467 });
  const source = await readLauncher(vfs);
  const log = `${WIN_STATE}\\proxy.log`;

  const grown = runLauncher(source, { exitCodes: [7, 7, 0], logSizes: [1024 * 1024, 1024 * 1024 + 1, 10] });
  assert.deepEqual(grown.deleted, [{ file: log, beforeRun: 1 }]);
  assert.equal(grown.runs.length, 3);

  const locked = runLauncher(source, { exitCodes: [7, 0], logSizes: [5_000_000, 5_000_000], lockedLog: true });
  assert.equal(locked.runs.length, 2);
  assert.equal(locked.quit, 0);
});

test('windows: the launcher sticks to syntax Windows Script Host understands', async (t) => {
  const { autostart, vfs } = await winFixture(t);
  await autostart.enable({ port: 8467 });
  const code = (await readLauncher(vfs)).split('\r\n').filter((line) => !line.startsWith('var COMMAND') && !line.startsWith('//')).join('\n');
  assert.doesNotMatch(code, /=>|`|\blet\b|\bconst\b|JSON\.|Date\.now|\.trim\(|\.forEach\(|\.map\(/);
});

test('windows: paths cmd.exe cannot quote are refused before anything is written or run', async (t) => {
  for (const cliPath of ['C:\\100%\\cli.mjs', 'C:\\bad"name\\cli.mjs']) {
    const { autostart, run } = await winFixture(t, { cliPath });
    await assert.rejects(autostart.enable({ port: 8467 }), /cannot use a path/);
    assert.deepEqual(run.calls, []);
  }
});

test('windows: the user for the task comes from whoami when the environment lacks it', async (t) => {
  const { autostart, sim } = await winFixture(t, { env: { SystemRoot: 'C:\\Windows' } });
  await autostart.enable({ port: 8467 });
  const task = parseXml(sim.state.registered[0].subarray(2).toString('utf16le'));
  assert.equal(xmlText(task, 'Principals/Principal/UserId'), 'pc-1\\jane doe');
});

test('windows: a failing registration surfaces stderr, cleans up the XML and starts nothing', async (t) => {
  const { autostart, run, vfs } = await winFixture(t, { simulator: { createFailure: { code: 1, stderr: 'ERROR: Access is denied.\r\n' } } });
  await assert.rejects(autostart.enable({ port: 8467 }), (error) => {
    assert.match(error.message, /schtasks \/Create/);
    assert.match(error.message, /Access is denied/);
    return true;
  });
  assert.equal(await vfs.exists(`${WIN_STATE}\\proxy-task.xml`), false);
  assert.ok(!run.calls.some((call) => call.includes('/Run')));
});

test('windows: enabling again ends the old run before replacing the definition and starting the task', async (t) => {
  const { autostart, run, vfs, sim } = await winFixture(t, { simulator: { endLag: 1 } });
  await autostart.enable({ port: 8467 });
  const first = await readLauncher(vfs);
  assert.equal(sim.state.running, true);

  run.calls.length = 0;
  await autostart.enable({ port: 8467 });
  assert.equal(await readLauncher(vfs), first);
  const query = `schtasks /Query /TN ${TASK} /FO CSV /NH /V`;
  assert.deepEqual(run.calls, [
    `schtasks /End /TN ${TASK}`,
    query,
    query,
    `schtasks /Create /TN ${TASK} /XML ${WIN_STATE}\\proxy-task.xml /F`,
    `schtasks /Run /TN ${TASK}`,
    query,
  ]);
  assert.equal(sim.state.running, true);
});

test('windows: a task that cannot be stopped is reported and nothing is replaced, restarted or deleted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { autostart, run, vfs, sim } = await winFixture(t);
  await autostart.enable({ port: 8467 });
  const installed = await readLauncher(vfs);

  sim.state.endFailure = { code: 1, stderr: 'ERROR: Access is denied.\r\n' };
  for (const act of [() => autostart.enable({ port: 9002 }), () => autostart.restart(), () => autostart.stop(), () => autostart.disable()]) {
    run.calls.length = 0;
    await assert.rejects(settle(t, act()), (error) => {
      assert.match(error.message, /"schtasks \/End"/);
      assert.match(error.message, /still running 10 s later \(ERROR: Access is denied\.\)/);
      assert.match(error.message, /The task and its files were left as they were/);
      return true;
    });
    assert.ok(!run.calls.some((call) => /\/Create|\/Run|\/Delete/.test(call)), run.calls.join(' | '));
  }
  assert.equal(await readLauncher(vfs), installed);
  assert.equal(sim.state.registered.length, 1);
  assert.deepEqual([sim.state.running, sim.state.task !== undefined], [true, true]);
});

test('windows: an end request that succeeds but never stops the task is reported without an stderr tail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { autostart, run, sim } = await winFixture(t);
  await autostart.enable({ port: 8467 });

  sim.state.endIgnored = true;
  run.calls.length = 0;
  await assert.rejects(settle(t, autostart.restart()), (error) => {
    assert.match(error.message, /"schtasks \/End": the "CCode-Kit Proxy" task was still running 10 s later\. The task and its files were left as they were/);
    return true;
  });
  assert.ok(!run.calls.includes(`schtasks /Run /TN ${TASK}`));
});

test('windows: a failing query is no proof that the task stopped, so nothing is replaced, restarted or deleted', async (t) => {
  const rpc = { code: 1, stderr: 'ERROR: The RPC server is unavailable.\r\n' };
  const denied = { code: 1, stderr: 'ERROR: Access is denied.\r\n' };
  const scenarios = [
    // /End is refused and Task Scheduler stops answering any query.
    { endFailure: denied, queryFailure: rpc, listFailure: rpc, said: /RPC server is unavailable/ },
    // /End works, the task cannot be read, but the listing still shows it: it is not absent.
    { queryFailure: denied, said: /Access is denied/ },
  ];
  for (const scenario of scenarios) {
    for (const action of ['enable', 'restart', 'stop', 'disable']) {
      const { autostart, run, vfs, sim } = await winFixture(t);
      await autostart.enable({ port: 8467 });
      const installed = await readLauncher(vfs);
      const { said, ...failures } = scenario;
      Object.assign(sim.state, failures);
      run.calls.length = 0;

      await assert.rejects(autostart[action]({ port: 9002 }), (error) => {
        assert.match(error.message, /"schtasks \/Query"/);
        assert.match(error.message, said);
        assert.match(error.message, /The task and its files were left as they were/);
        return true;
      }, `${action} with ${JSON.stringify(failures)}`);
      assert.ok(!run.calls.some((call) => /\/Create|\/Run|\/Delete/.test(call)), `${action}: ${run.calls.join(' | ')}`);
      assert.equal(await readLauncher(vfs), installed);
      assert.equal(sim.state.registered.length, 1);
      assert.notEqual(sim.state.task, undefined);
    }
  }
});

test('windows: ending a task that is not running is fine for enable, restart and disable', async (t) => {
  const { autostart, run, sim } = await winFixture(t);
  await autostart.enable({ port: 8467 });

  sim.state.running = false;
  run.calls.length = 0;
  await autostart.restart();
  assert.ok(run.calls.includes(`schtasks /Run /TN ${TASK}`));
  assert.equal(sim.state.running, true);

  sim.state.running = false;
  await autostart.enable({ port: 9001 });
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 9001 });

  sim.state.running = false;
  await autostart.disable();
  assert.equal(sim.state.task, undefined);
});

test('windows: enable returns once Task Scheduler has actually started the task', async (t) => {
  const { autostart, run, sim } = await winFixture(t, { simulator: { startLag: 2 } });
  await autostart.enable({ port: 8467 });
  const afterRun = run.calls.slice(run.calls.indexOf(`schtasks /Run /TN ${TASK}`) + 1);
  assert.deepEqual(afterRun, Array(3).fill(`schtasks /Query /TN ${TASK} /FO CSV /NH /V`), 'two polls saw it still queued, the third saw it running');
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 8467 });
});

test('windows: status reads enabled, running and the port without relying on the display language', async (t) => {
  const { autostart, sim } = await winFixture(t);
  assert.deepEqual(await autostart.status(), { enabled: false, running: false });

  await autostart.enable({ port: 9001 });
  assert.deepEqual(await autostart.status(), { enabled: true, running: true, port: 9001 });

  sim.state.running = false;
  assert.deepEqual(await autostart.status(), { enabled: true, running: false, port: 9001 });

  sim.state.task = sim.state.task.replace(/(<Settings>[\s\S]*?)<Enabled>true<\/Enabled>/, '$1<Enabled>false</Enabled>');
  assert.deepEqual(await autostart.status(), { enabled: false, running: false, port: 9001 });
});

test('windows: disable ends and deletes the task and removes the launcher, and is fine when nothing is installed', async (t) => {
  const { autostart, run, vfs, sim } = await winFixture(t);
  // The task never existed: the failed query (German here) is believed because a full listing succeeds without the task.
  await mkdir(vfs.host(WIN_STATE), { recursive: true });
  await writeFile(vfs.host(`${WIN_STATE}\\proxy-launcher.js`), 'stray');
  await autostart.disable();
  assert.deepEqual(run.calls, [`schtasks /End /TN ${TASK}`, `schtasks /Query /TN ${TASK} /FO CSV /NH /V`, LIST_TASKS]);
  assert.equal(await vfs.exists(`${WIN_STATE}\\proxy-launcher.js`), false, 'a leftover launcher is removed too');

  await autostart.enable({ port: 8467 });
  run.calls.length = 0;
  await autostart.disable();
  assert.ok(run.calls.includes(`schtasks /End /TN ${TASK}`));
  assert.equal(run.calls.at(-1), `schtasks /Delete /TN ${TASK} /F`);
  assert.equal(sim.state.task, undefined);
  assert.equal(await vfs.exists(`${WIN_STATE}\\proxy-launcher.js`), false);
});

test('windows: a failing delete is reported and keeps the launcher', async (t) => {
  const { autostart, vfs, sim } = await winFixture(t);
  await autostart.enable({ port: 8467 });
  const respond = sim.respond;
  sim.respond = async (command) => (command.includes('/Delete') ? { code: 1, stderr: 'ERROR: Access is denied.\r\n' } : respond(command));
  // Re-create the autostart around the failing responder.
  const failing = createAutostart({
    platform: 'win32',
    home: WIN_HOME,
    env: WIN_ENV,
    nodePath: WIN_NODE,
    cliPath: WIN_CLI,
    fs: vfs.fs,
    run: async (file, args) => ({ code: 0, stdout: '', stderr: '', ...(await sim.respond([file, ...args].join(' '))) }),
  });
  await assert.rejects(failing.disable(), /schtasks \/Delete.*Access is denied/);
  assert.equal(await vfs.exists(`${WIN_STATE}\\proxy-launcher.js`), true);
});

test('windows: restart ends the old run before starting a new one', async (t) => {
  const { autostart, run } = await winFixture(t);

  await autostart.enable({ port: 8467 });
  run.calls.length = 0;
  await autostart.restart();
  const end = run.calls.indexOf(`schtasks /End /TN ${TASK}`);
  const start = run.calls.indexOf(`schtasks /Run /TN ${TASK}`);
  assert.ok(end >= 0 && start > end);
});

test('windows: stop verifies termination and leaves the task and launcher for restart', async (t) => {
  const { autostart, run, vfs, sim } = await winFixture(t);
  await autostart.enable({ port: 9001 });
  const definition = await readLauncher(vfs);
  const task = sim.state.task;
  run.calls.length = 0;
  await autostart.stop();
  assert.ok(run.calls.includes('schtasks /End /TN ' + TASK));
  assert.deepEqual(await autostart.status(), { enabled: true, running: false, port: 9001 });
  await autostart.stop();
  await autostart.restart();
  assert.ok(run.calls.includes('schtasks /Run /TN ' + TASK));
  assert.equal(sim.state.running, true);
  assert.equal(sim.state.task, task);
  assert.equal(await readLauncher(vfs), definition);
  assert.ok(!run.calls.some((call) => call.includes('/Create') || call.includes('/Delete')));
});

test('windows: stop accepts an externally disabled but running task', async (t) => {
  const { autostart, sim } = await winFixture(t);
  await autostart.enable({ port: 9001 });
  sim.state.task = sim.state.task.replace('<Settings>', '<Settings><Enabled>false</Enabled>');
  await autostart.stop();
  assert.equal(sim.state.running, false);
  assert.notEqual(sim.state.task, undefined);
});

test('windows: support needs Task Scheduler and Windows Script Host', async (t) => {
  assert.deepEqual(await (await winFixture(t)).autostart.support(), { supported: true });

  const result = await (await winFixture(t, { withTools: false })).autostart.support();
  assert.equal(result.supported, false);
  assert.match(result.reason, /schtasks\.exe/);
});

test('windows: the log hint points at the proxy log in the state directory', async (t) => {
  assert.equal((await winFixture(t)).autostart.logHint(), `Background output: ${WIN_STATE}\\proxy.log`);
});

// ---------------------------------------------------------------------------
// Other platforms and the default command runner

test('platforms without a supported service manager report why and refuse to enable', async () => {
  const run = fakeRun();
  const autostart = createAutostart({ platform: 'freebsd', run });
  const support = await autostart.support();
  assert.equal(support.supported, false);
  assert.match(support.reason, /freebsd/);
  assert.deepEqual(await autostart.status(), { enabled: false, running: false });
  await assert.rejects(autostart.enable({ port: 8467 }), /not supported on freebsd/);
  await assert.rejects(autostart.restart(), /not supported on freebsd/);
  await autostart.disable();
  assert.equal(autostart.logHint(), '');
  assert.deepEqual(run.calls, []);
});

test('the default command runner reports exit codes and missing programs instead of rejecting', { skip: process.platform === 'win32' }, async (t) => {
  const root = await tempDir(t);
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const script = [
    '#!/bin/sh',
    'case "$2" in',
    '  is-enabled) echo enabled ;;',
    '  is-active) echo inactive; exit 3 ;;',
    '  show-environment) echo "Failed to connect to bus: No medium found" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n');
  await writeFile(path.join(bin, 'systemctl'), script);
  await chmod(path.join(bin, 'systemctl'), 0o755);

  const savedPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = savedPath;
  });
  const vfs = virtualFs(root);
  const make = () => createAutostart({ platform: 'linux', home: '/home/tester', env: {}, fs: vfs.fs });

  process.env.PATH = bin;
  assert.deepEqual(await make().status(), { enabled: true, running: false });
  const unavailable = await make().support();
  assert.equal(unavailable.supported, false);
  assert.match(unavailable.reason, /No medium found/);

  process.env.PATH = path.join(root, 'empty');
  assert.deepEqual(await make().status(), { enabled: false, running: false });
  assert.match((await make().support()).reason, /ENOENT/);
});
