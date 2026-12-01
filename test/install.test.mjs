import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installSh = path.join(root, 'install.sh');
const installPs1 = path.join(root, 'install.ps1');
const archive = 'https://github.com/ZepiGit/CCode-Kit/archive';

const posix = process.platform !== 'win32';
const posixOnly = { skip: posix ? false : 'the shell installer is not used on Windows' };
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function findExecutable(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

const shQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

// Every POSIX shell on this machine that can plausibly run "curl | sh".
const shells = [
  ['/bin/sh'],
  ...[
    ['dash'],
    ['bash', '--posix'],
    ['busybox', 'sh'],
  ].flatMap(([name, ...flags]) => {
    const found = findExecutable(name);
    return found ? [[found, ...flags]] : [];
  }),
];

async function writeStub(dir, name, body) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, `#!/bin/sh\n${body}`);
  await chmod(file, 0o755);
}

// A sandbox with stub node/npm/cckit executables. PATH holds only the stub folder, so
// nothing on the real machine can be reached, and HOME is a temp folder.
async function sandbox(
  t,
  { nodeVersion = '24.1.0', npm = true, prefix, home, npmInstallExit = 0, cckit = true } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-install-'));
  const box = {
    dir,
    bin: path.join(dir, 'bin'),
    home: home ?? path.join(dir, 'home'),
    prefix: prefix ?? path.join(dir, 'prefix'),
    npmLog: path.join(dir, 'npm.log'),
    cckitLog: path.join(dir, 'cckit.log'),
  };
  t.after(async () => {
    for (const sub of ['', 'lib', 'lib/node_modules', 'bin']) {
      await chmod(path.join(box.prefix, sub), 0o755).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  });

  await mkdir(box.home, { recursive: true });
  if (nodeVersion) {
    await writeStub(
      box.bin,
      'node',
      [
        'case "$1" in',
        `  -p) echo ${shQuote(nodeVersion.split('.')[0])} ;;`,
        `  --version) echo ${shQuote(`v${nodeVersion}`)} ;;`,
        '  *) echo "stub node: unexpected arguments: $*" >&2; exit 99 ;;',
        'esac',
        '',
      ].join('\n'),
    );
  }
  if (npm) {
    await writeStub(
      box.bin,
      'npm',
      [
        `printf '%s\\n' "$*" >> ${shQuote(box.npmLog)}`,
        'case "$1" in',
        `  prefix) printf '%s\\n' ${shQuote(box.prefix)} ;;`,
        `  install) exit ${npmInstallExit} ;;`,
        '  *) echo "stub npm: unexpected arguments: $*" >&2; exit 98 ;;',
        'esac',
        '',
      ].join('\n'),
    );
  }
  if (cckit) {
    const stub = [
      'if [ -t 0 ]; then in=tty; else in=other; fi',
      'if [ -t 1 ]; then out=tty; else out=other; fi',
      `printf '%s stdin=%s stdout=%s\\n' "$*" "$in" "$out" >> ${shQuote(box.cckitLog)}`,
      '[ -z "${STUB_CCKIT_WAIT:-}" ] || read -r _answer',
      'exit "${STUB_CCKIT_EXIT:-0}"',
      '',
    ].join('\n');
    // The npm folder may be unreachable on purpose; only the stub in ~/.local is then needed.
    await writeStub(path.join(box.prefix, 'bin'), 'cckit', stub).catch(() => {});
    await writeStub(path.join(box.home, '.local', 'bin'), 'cckit', stub);
  }
  return box;
}

function baseEnv(box, extra = {}) {
  return { PATH: box.bin, HOME: box.home, ...extra };
}

function execute(argv, { env, cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      env,
      cwd,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// Runs install.sh with piped output and no terminal. With `pipe` the shell reads the script
// from stdin instead, the way "curl | sh" does.
function runInstall(box, { env = {}, shell = ['/bin/sh'], script = installSh, pipe = false } = {}) {
  return pipe
    ? readFile(script, 'utf8').then((source) =>
        execute(shell, { env: baseEnv(box, env), cwd: box.dir, input: source }),
      )
    : execute([...shell, script], { env: baseEnv(box, env), cwd: box.dir });
}

// The PATH a fresh shell ends up with after the user pastes the "export PATH=…" line the installer
// printed. X is set so that an expansion of $X inside the folder name cannot go unnoticed.
async function pathAfterPasting(stdout, { shell = ['/bin/sh'], cwd } = {}) {
  const line = stdout.split('\n').find((candidate) => candidate.startsWith('  export PATH='));
  assert.ok(line, `the installer printed no export line:\n${stdout}`);
  const result = await execute([...shell, '-c', `${line}\nprintf '%s' "$PATH"`], {
    env: { PATH: '/usr/bin:/bin', X: 'EXPANDED' },
    cwd,
  });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

async function logLines(file) {
  if (!existsSync(file)) return [];
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean);
}

const installCalls = async (box) =>
  (await logLines(box.npmLog)).filter((line) => line.startsWith('install '));

test('install.sh parses as POSIX sh in every shell on this machine', posixOnly, () => {
  for (const shell of shells) {
    const result = spawnSync(shell[0], [...shell.slice(1), '-n', installSh], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${shell.join(' ')} -n: ${result.stderr}`);
  }
});

test('Node older than 24 stops the installer before npm is touched', posixOnly, async (t) => {
  const box = await sandbox(t, { nodeVersion: '22.11.0' });
  const result = await runInstall(box);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /22\.11\.0/);
  assert.match(result.stderr, /Node\.js 24 or newer/);
  assert.match(result.stderr, /https:\/\/nodejs\.org\//);
  assert.deepEqual(await logLines(box.npmLog), []);
});

test('a missing npm or node is reported with the Node.js download page', posixOnly, async (t) => {
  const noNpm = await sandbox(t, { npm: false });
  const first = await runInstall(noNpm);
  assert.equal(first.code, 1, first.stderr);
  assert.match(first.stderr, /"npm" was not found/);
  assert.match(first.stderr, /https:\/\/nodejs\.org\//);

  const noNode = await sandbox(t, { nodeVersion: null });
  const second = await runInstall(noNode);
  assert.equal(second.code, 1, second.stderr);
  assert.match(second.stderr, /"node" was not found/);
  assert.match(second.stderr, /https:\/\/nodejs\.org\//);
  assert.deepEqual(await logLines(noNode.npmLog), []);
});

test('installs the main branch globally and, without a terminal, leaves setup to the user', posixOnly, async (t) => {
  const box = await sandbox(t);
  const result = await runInstall(box);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await installCalls(box), [`install -g ${archive}/main.tar.gz`]);
  assert.match(result.stdout, /Run "cckit setup" in a terminal to finish\./);
  assert.deepEqual(await logLines(box.cckitLog), [], 'setup must not start without a terminal');
  assert.doesNotMatch(result.stdout + result.stderr, /\u001b/, 'no colour codes when not on a terminal');
});

test('a bin folder missing from PATH gets a line that adds it in front of the live PATH', posixOnly, async (t) => {
  const box = await sandbox(t);
  const missing = await runInstall(box);
  assert.equal(
    await pathAfterPasting(missing.stdout, { cwd: box.dir }),
    `${path.join(box.prefix, 'bin')}:/usr/bin:/bin`,
  );

  const onPath = await runInstall(box, {
    env: { PATH: `${box.bin}:${path.join(box.prefix, 'bin')}/` },
  });
  assert.equal(onPath.code, 0, onPath.stderr);
  assert.doesNotMatch(onPath.stdout + onPath.stderr, /export PATH=|not on your PATH/);
});

test('CCKIT_REF picks the branch, tag or commit that npm installs', posixOnly, async (t) => {
  for (const ref of ['v0.2.0', 'feature/new-models', '0123456789abcdef0123456789abcdef01234567']) {
    const box = await sandbox(t);
    const result = await runInstall(box, { env: { CCKIT_REF: ref } });
    assert.equal(result.code, 0, `${ref}: ${result.stderr}`);
    assert.deepEqual(await installCalls(box), [`install -g ${archive}/${ref}.tar.gz`]);
  }
});

test('a CCKIT_REF with unsafe characters is rejected before npm runs', posixOnly, async (t) => {
  const refs = [
    'main;touch pwned',
    'main touch',
    '$(touch pwned)',
    '`touch pwned`',
    'main\ntouch pwned',
    '../../evil/repo/archive/main',
    'feature/../other',
    'a//b',
    '/main',
    'main/',
    '-main',
    '.main',
  ];
  for (const ref of refs) {
    const box = await sandbox(t);
    const result = await runInstall(box, { env: { CCKIT_REF: ref } });
    assert.equal(result.code, 1, `${JSON.stringify(ref)} was accepted`);
    assert.match(result.stderr, /CCKIT_REF/);
    assert.deepEqual(await logLines(box.npmLog), [], `${JSON.stringify(ref)} reached npm`);
    assert.equal(existsSync(path.join(box.dir, 'pwned')), false);
  }
});

function assertFallbackInstall(box, calls) {
  assert.equal(calls.length, 1, 'one npm install');
  const args = calls[0].split(' ');
  assert.equal(args[0], 'install');
  assert.ok(args.includes('-g'));
  assert.equal(args[args.indexOf('--prefix') + 1], path.join(box.home, '.local'));
  assert.equal(args.at(-1), `${archive}/main.tar.gz`);
}

test('an npm prefix that cannot be written installs into ~/.local without sudo', posixOnly, async (t) => {
  // A prefix below a regular file can never be created, even by root.
  const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-blocked-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'file'), '');
  const box = await sandbox(t, { prefix: path.join(dir, 'file', 'prefix') });

  const result = await runInstall(box);
  assert.equal(result.code, 0, result.stderr);
  assertFallbackInstall(box, await installCalls(box));
  assert.match(result.stdout, /not writable/);
  assert.match(result.stdout, /sudo/);
  assert.equal(
    await pathAfterPasting(result.stdout, { cwd: box.dir }),
    `${path.join(box.home, '.local', 'bin')}:/usr/bin:/bin`,
  );
});

test('the printed PATH line takes the folder literally, whatever its name holds', posixOnly, async (t) => {
  // $X expands, the two command substitutions would run and the quotes would end a string if the
  // line quoted the folder carelessly.
  const odd = 'odd $X $(touch injected) `touch injected2` it\'s "q" back\\slash ;&*?';
  const parent = await mkdtemp(path.join(tmpdir(), 'ccode-kit-odd-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await writeFile(path.join(parent, 'file'), '');

  const inNpmFolder = await sandbox(t, { prefix: path.join(parent, odd) });
  const inHome = await sandbox(t, {
    prefix: path.join(parent, 'file', 'prefix'),
    home: path.join(parent, `home ${odd}`),
  });
  const cases = [
    [inNpmFolder, path.join(inNpmFolder.prefix, 'bin')],
    [inHome, path.join(inHome.home, '.local', 'bin')],
  ];
  for (const [box, bin] of cases) {
    const result = await runInstall(box);
    assert.equal(result.code, 0, result.stderr);
    for (const shell of shells) {
      assert.equal(
        await pathAfterPasting(result.stdout, { shell, cwd: box.dir }),
        `${bin}:/usr/bin:/bin`,
        shell.join(' '),
      );
    }
    assert.equal(existsSync(path.join(box.dir, 'injected')), false, 'a command substitution ran');
    assert.equal(existsSync(path.join(box.dir, 'injected2')), false, 'a command substitution ran');
  }
});

test(
  'a read-only npm folder, even with only bin read-only, installs into ~/.local',
  { skip: !posix ? 'POSIX only' : isRoot ? 'root can write to read-only folders' : false },
  async (t) => {
    const readOnlyPrefix = await sandbox(t);
    await chmod(readOnlyPrefix.prefix, 0o555);
    const first = await runInstall(readOnlyPrefix);
    assert.equal(first.code, 0, first.stderr);
    assertFallbackInstall(readOnlyPrefix, await installCalls(readOnlyPrefix));

    const readOnlyBin = await sandbox(t);
    await mkdir(path.join(readOnlyBin.prefix, 'lib', 'node_modules'), { recursive: true });
    await chmod(path.join(readOnlyBin.prefix, 'bin'), 0o555);
    const second = await runInstall(readOnlyBin);
    assert.equal(second.code, 0, second.stderr);
    assertFallbackInstall(readOnlyBin, await installCalls(readOnlyBin));
  },
);

test('a writable npm folder is used as it is', posixOnly, async (t) => {
  const box = await sandbox(t);
  await mkdir(path.join(box.prefix, 'lib', 'node_modules'), { recursive: true });
  const result = await runInstall(box);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await installCalls(box), [`install -g ${archive}/main.tar.gz`]);
  assert.doesNotMatch(result.stdout, /sudo/);
});

test('CCKIT_NO_SETUP=1 installs without setup and without the terminal hint', posixOnly, async (t) => {
  const box = await sandbox(t);
  const result = await runInstall(box, { env: { CCKIT_NO_SETUP: '1' } });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await installCalls(box), [`install -g ${archive}/main.tar.gz`]);
  assert.deepEqual(await logLines(box.cckitLog), []);
  assert.doesNotMatch(result.stdout, /in a terminal/);
  assert.match(result.stdout, /CCKIT_NO_SETUP=1/);
});

test('a failing npm install ends with its failure and starts no setup', posixOnly, async (t) => {
  const box = await sandbox(t, { npmInstallExit: 1 });
  const result = await runInstall(box, { env: { CCKIT_NO_SETUP: '1' } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /npm could not install CCode-Kit/);
  assert.deepEqual(await logLines(box.cckitLog), []);
});

test('an install that leaves no cckit command is reported', posixOnly, async (t) => {
  const box = await sandbox(t, { cckit: false });
  const result = await runInstall(box, { env: { CCKIT_NO_SETUP: '1' } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /cckit does not exist/);
});

test('the same install runs under every POSIX shell on this machine', posixOnly, async (t) => {
  for (const shell of shells) {
    const happy = await sandbox(t);
    const first = await runInstall(happy, { shell });
    assert.equal(first.code, 0, `${shell.join(' ')}: ${first.stderr}`);
    assert.deepEqual(await installCalls(happy), [`install -g ${archive}/main.tar.gz`]);

    const dir = await mkdtemp(path.join(tmpdir(), 'ccode-kit-blocked-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, 'file'), '');
    const blocked = await sandbox(t, { prefix: path.join(dir, 'file', 'prefix') });
    const second = await runInstall(blocked, { shell });
    assert.equal(second.code, 0, `${shell.join(' ')}: ${second.stderr}`);
    assertFallbackInstall(blocked, await installCalls(blocked));

    const old = await sandbox(t, { nodeVersion: '20.0.0' });
    const third = await runInstall(old, { shell });
    assert.equal(third.code, 1, `${shell.join(' ')}: ${third.stderr}`);
  }
});

test('the script works when it is read from a pipe, as with curl | sh', posixOnly, async (t) => {
  const box = await sandbox(t);
  const result = await runInstall(box, { pipe: true });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await installCalls(box), [`install -g ${archive}/main.tar.gz`]);
  assert.match(result.stdout, /Run "cckit setup" in a terminal to finish\./);
});

test('a download cut off anywhere runs nothing', posixOnly, async (t) => {
  const source = await readFile(installSh, 'utf8');
  // Once the last line holds the word "main" the script is complete, so cuts stop before that.
  const end = source.lastIndexOf('main "$@"') + 'main'.length;
  const cuts = new Set([Math.floor(source.length / 2)]);
  for (let at = 0; at < end; at = source.indexOf('\n', at) + 1 || end) {
    cuts.add(at);
    cuts.add(at + 7);
  }

  const box = await sandbox(t);
  const truncated = path.join(box.dir, 'truncated.sh');
  for (const cut of [...cuts].filter((at) => at < end).sort((a, b) => a - b)) {
    const partial = source.slice(0, cut);
    await writeFile(truncated, partial);
    for (const pipe of [false, true]) {
      const result = pipe
        ? await execute(['/bin/sh'], { env: baseEnv(box), cwd: box.dir, input: partial })
        : await execute(['/bin/sh', truncated], { env: baseEnv(box), cwd: box.dir });
      assert.ok(
        result.code !== 0 || (result.stdout === '' && result.stderr === ''),
        `cut at ${cut} (${pipe ? 'pipe' : 'file'}): code ${result.code}, stdout ${JSON.stringify(result.stdout)}`,
      );
      assert.deepEqual(await logLines(box.npmLog), [], `cut at ${cut} reached npm`);
    }
  }
});

const script = findExecutable('script');
const ptyAvailable =
  process.platform === 'linux' &&
  script !== null &&
  spawnSync(script, ['-qefc', 'exit 7', '/dev/null'], { stdio: 'ignore' }).status === 7;
const ptyOnly = { skip: ptyAvailable ? false : 'needs util-linux script(1) to get a pseudo-terminal', timeout: 60_000 };

// "curl | sh" on a real terminal: the script itself arrives on a non-terminal stdin.
function runOnTerminal(box, env = {}) {
  return execute([script, '-qefc', '/bin/sh < "$CCKIT_TEST_SCRIPT"', '/dev/null'], {
    env: baseEnv(box, { CCKIT_TEST_SCRIPT: installSh, ...env }),
    cwd: box.dir,
  });
}

test('on a terminal, setup runs with the keyboard attached even when the script comes from a pipe', ptyOnly, async (t) => {
  const box = await sandbox(t);
  const result = await runOnTerminal(box);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(await logLines(box.cckitLog), ['setup stdin=tty stdout=tty']);
  assert.doesNotMatch(result.stdout, /in a terminal/);
});

test('a setup that ends with an error or Ctrl-C leaves the hint and passes its exit code on', ptyOnly, async (t) => {
  for (const code of [1, 2, 130]) {
    const box = await sandbox(t);
    const result = await runOnTerminal(box, { STUB_CCKIT_EXIT: String(code) });
    assert.equal(result.code, code, result.stdout + result.stderr);
    assert.match(result.stdout, /Setup did not finish; run "cckit setup" again\./);
    assert.deepEqual(await logLines(box.cckitLog), ['setup stdin=tty stdout=tty']);
  }
});

test('Ctrl-C while setup waits for input still ends with the hint and exit code 130', ptyOnly, async (t) => {
  const box = await sandbox(t);
  const child = spawn(script, ['-qefc', '/bin/sh < "$CCKIT_TEST_SCRIPT"', '/dev/null'], {
    env: baseEnv(box, { CCKIT_TEST_SCRIPT: installSh, STUB_CCKIT_WAIT: '1' }),
    cwd: box.dir,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const closed = new Promise((resolve) => child.on('close', resolve));

  for (let waited = 0; (await logLines(box.cckitLog)).length === 0; waited += 20) {
    if (waited > 10_000) {
      child.kill();
      assert.fail(`setup never started: ${output}`);
    }
    await sleep(20);
  }
  child.stdin.write('\u0003');
  const code = await closed;

  assert.equal(code, 130, output);
  assert.match(output, /Setup did not finish; run "cckit setup" again\./);
});

test('a terminal is not enough: with stdout redirected the setup is skipped', ptyOnly, async (t) => {
  const box = await sandbox(t);
  const result = await execute(
    [script, '-qefc', '/bin/sh < "$CCKIT_TEST_SCRIPT" | /bin/cat', '/dev/null'],
    { env: baseEnv(box, { CCKIT_TEST_SCRIPT: installSh }), cwd: box.dir },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Run "cckit setup" in a terminal to finish\./);
  assert.deepEqual(await logLines(box.cckitLog), []);
});

test('on a terminal, CCKIT_NO_SETUP=1 still skips setup', ptyOnly, async (t) => {
  const box = await sandbox(t);
  const result = await runOnTerminal(box, { CCKIT_NO_SETUP: '1' });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(await logLines(box.cckitLog), []);
});

test('colours appear on a terminal and NO_COLOR switches them off', ptyOnly, async (t) => {
  const box = await sandbox(t);
  const coloured = await runOnTerminal(box, { CCKIT_NO_SETUP: '1' });
  assert.match(coloured.stdout, /\u001b\[/);

  const plain = await runOnTerminal(box, { CCKIT_NO_SETUP: '1', NO_COLOR: '1' });
  assert.doesNotMatch(plain.stdout, /\u001b/);
  assert.match(plain.stdout, /ccode-kit: Installed /);
});

test('install.ps1 is ASCII with CRLF line endings', async () => {
  const bytes = await readFile(installPs1);
  assert.ok(bytes.every((byte) => byte < 0x80), 'only ASCII bytes, no byte order mark');
  const text = bytes.toString('latin1');
  assert.doesNotMatch(text, /(?<!\r)\n/, 'every line feed follows a carriage return');
  assert.doesNotMatch(text, /\r(?!\n)/, 'every carriage return is followed by a line feed');
  assert.ok(text.endsWith('\r\n'));
});

test('install.ps1 keeps all code in one & { } block and calls exit only when run as a file', async () => {
  const lines = (await readFile(installPs1, 'latin1')).split('\r\n');
  const code = lines.filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));
  assert.deepEqual(
    code.filter((line) => /^\S/.test(line)),
    ['& {', '}'],
    'only the block opener and closer sit outside the indented body',
  );
  assert.equal(code[0], '& {');
  assert.equal(code.at(-1), '}');
  assert.ok(!code.some((line) => /^\s*param\s*\(/i.test(line)), 'no param block: iex cannot pass arguments');

  const withoutStrings = (line) => line.replace(/'(?:[^']|'')*'|"(?:[^"`]|`.)*"/g, '""');
  const exits = code.filter((line) => /\bexit\b/.test(withoutStrings(line)));
  assert.ok(exits.length > 0, 'a file run still needs a failing exit code');
  for (const line of exits) {
    assert.match(line.trim(), /^if \(\$PSCommandPath\) \{ exit [^}]+ \}$/, `unguarded exit: ${line.trim()}`);
  }
});
