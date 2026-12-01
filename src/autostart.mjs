import { execFile } from 'node:child_process';
import * as realFs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UNIT_NAME = 'ccode-kit.service';
const AGENT_LABEL = 'io.github.zepigit.ccode-kit';
const TASK_NAME = 'CCode-Kit Proxy';
const LAUNCHER_FILE = 'proxy-launcher.js';
const TASK_XML_FILE = 'proxy-task.xml';
const LOG_FILE = 'proxy.log';

const COMMAND_TIMEOUT_MS = 30_000;
const POLL_MS = 250;
const START_POLLS = 12;

// Exit status of `cckit start` (src/cli.mjs) when starting cannot succeed until the user changes something; no supervisor restarts it.
const NO_RESTART_EXIT = 78;
// Every other failure (network down, timeout, 5xx) is retried without limit, so a machine that boots offline recovers once the network is back.
const RETRY_DELAY_SEC = 30;
// Nothing rotates the log files on macOS and Windows, so a log larger than this is started over before the proxy runs.
const MAX_LOG_BYTES = 1024 * 1024;

const LAUNCHD_EXIT_TIMEOUT_SEC = 10;
const LAUNCHD_UNLOAD_POLLS = 80;

const WINDOWS_STOP_POLLS = 40;
const SCHED_S_TASK_RUNNING = '267009';

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;

// Resolves for every outcome: a program that is missing, times out or exits non-zero reads as a failed command.
function defaultRun(file, args, options = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { encoding: 'utf8', windowsHide: true, timeout: COMMAND_TIMEOUT_MS, ...options },
        (error, stdout, stderr) => {
          if (!error) return resolve({ code: 0, stdout, stderr });
          const reason = error.killed ? `timed out after ${COMMAND_TIMEOUT_MS / 1000} s` : error.message;
          resolve({
            code: typeof error.code === 'number' ? error.code : 1,
            stdout: stdout ?? '',
            stderr: stderr || reason,
          });
        },
      );
    } catch (error) {
      resolve({ code: 1, stdout: '', stderr: error.message });
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tailOf(text = '', max = 300) {
  const flat = text.trim().replace(/\s*\r?\n\s*/g, ' ');
  return flat.length > max ? `…${flat.slice(-max)}` : flat;
}

function commandError(label, result, hint = '') {
  const detail = tailOf(result.stderr) || tailOf(result.stdout) || `exit code ${result.code}`;
  return new Error(`Autostart failed at "${label}": ${detail}${hint ? ` ${hint}` : ''}`);
}

async function must(pending, label, hint) {
  const result = await pending;
  if (result.code !== 0) throw commandError(label, result, hint);
  return result;
}

function checkPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${port}"; expected an integer from 1 to 65535.`);
  }
}

function assertPlain(values) {
  for (const [what, value] of Object.entries(values)) {
    if (CONTROL_CHARS.test(value)) {
      throw new Error(`The ${what} contains a control character and cannot be used in a startup definition: ${JSON.stringify(value)}`);
    }
  }
}

async function readIfPresent(fs, file, encoding) {
  try {
    return await fs.readFile(file, encoding);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function exists(fs, file) {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// An absolute XDG_CONFIG_HOME is baked into the definition so the background proxy reads the same state as this CLI.
function bakedConfigHome({ env, p }) {
  return env.XDG_CONFIG_HOME ? p.resolve(env.XDG_CONFIG_HOME) : undefined;
}

// Same directory as stateDir() in state.mjs, computed from the injected env and home.
function stateDirOf(ctx) {
  const base = bakedConfigHome(ctx) ?? ctx.p.join(ctx.home, '.config');
  return ctx.p.join(base, 'ccode-kit');
}

function portFrom(text, pattern) {
  const match = text === undefined ? null : pattern.exec(text);
  return match ? Number(match[1]) : undefined;
}

function withPort(status, port) {
  return port === undefined ? status : { ...status, port };
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------------
// Linux: systemd user unit

// Quoting per systemd.syntax(7) and systemd.service(5): "%" is a specifier everywhere; "$" expands only in command arguments.
function systemdQuote(value, { expandsDollar = false } = {}) {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${expandsDollar ? escaped.replace(/\$/g, '$$$$') : escaped}"`;
}

function unitText({ nodePath, cliPath, port, configHome }) {
  assertPlain({ 'Node.js path': nodePath, 'CLI path': cliPath, ...(configHome && { 'XDG_CONFIG_HOME value': configHome }) });
  if (/["'\\]/.test(nodePath)) {
    throw new Error(`systemd cannot run a Node.js path that contains a quote or backslash: ${nodePath}`);
  }
  return [
    '# Written by "cckit autostart enable"; "cckit autostart disable" removes it.',
    '[Unit]',
    'Description=CCode-Kit local proxy',
    // No start rate limit: it could end the endless retries.
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    `ExecStart=${systemdQuote(nodePath)} ${systemdQuote(cliPath, { expandsDollar: true })} start --port ${port}`,
    ...(configHome ? [`Environment=${systemdQuote(`XDG_CONFIG_HOME=${configHome}`)}`] : []),
    'Restart=on-failure',
    `RestartSec=${RETRY_DELAY_SEC}`,
    `RestartPreventExitStatus=${NO_RESTART_EXIT}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function linuxBackend(ctx) {
  const { fs, home, p, run } = ctx;
  const configHome = bakedConfigHome(ctx);
  const systemctl = (...args) => run('systemctl', ['--user', ...args]);
  const labelOf = (...args) => `systemctl --user ${args.join(' ')}`;

  // The user manager decides where it looks for units when it starts; XDG_CONFIG_HOME in this shell, or in the environment the
  // manager hands to services, does not move that. Its UnitPath property lists the folders: the first one is
  // "<config>/systemd/user.control", and "<config>/systemd/user" beside it is where users' own units go. systemctl prints the
  // list separated by spaces, with every other byte that needs it written as \xNN.
  let located;
  const unitPath = () =>
    (located ??= systemctl('show', '--property=UnitPath', '--value').then((shown) => {
      const folders = shown.code === 0
        ? shown.stdout.trim().split(' ').filter(Boolean).map((folder) =>
            Buffer.from(folder.replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8'))
        : [];
      const control = folders.find((folder) => folder.endsWith('/systemd/user.control'));
      const users = control?.slice(0, -'.control'.length);
      const usual = p.join(home, '.config', 'systemd', 'user');
      // Without that pair (an older systemd, or a manager started with SYSTEMD_UNIT_PATH) the usual folder is used when the
      // manager searches it or says nothing at all, and otherwise the folder it searches first: never one it does not search.
      const folder = folders.includes(users) ? users : folders.includes(usual) || folders.length === 0 ? usual : folders[0];
      return p.join(folder, UNIT_NAME);
    }));

  async function status() {
    const enabled = await systemctl('is-enabled', UNIT_NAME);
    const active = await systemctl('is-active', UNIT_NAME);
    const definition = await readIfPresent(fs, await unitPath(), 'utf8');
    return withPort(
      { enabled: enabled.code === 0 && /^enabled/.test(enabled.stdout.trim()), running: active.code === 0 },
      portFrom(definition, /^ExecStart=.* start --port (\d+)$/m),
    );
  }

  return {
    async support() {
      const probe = await systemctl('show-environment');
      if (probe.code === 0) return { supported: true };
      const detail = tailOf(probe.stderr);
      return {
        supported: false,
        reason: `No systemd user session is available here, as in containers or WSL without systemd${detail ? ` (systemctl said: ${detail})` : ''}.`,
      };
    },

    status,

    async enable({ port } = {}) {
      checkPort(port);
      const unit = unitText({ nodePath: ctx.nodePath, cliPath: ctx.cliPath, port, configHome });
      const file = await unitPath();
      await fs.mkdir(p.dirname(file), { recursive: true });
      await fs.writeFile(file, unit, 'utf8');
      await must(systemctl('daemon-reload'), labelOf('daemon-reload'));
      await must(systemctl('enable', UNIT_NAME), labelOf('enable', UNIT_NAME));
      await must(systemctl('restart', UNIT_NAME), labelOf('restart', UNIT_NAME));
    },

    async disable() {
      const file = await unitPath();
      const installed = await exists(fs, file);
      const stopped = await systemctl('disable', '--now', UNIT_NAME);
      if (stopped.code !== 0 && installed) throw commandError(labelOf('disable', '--now', UNIT_NAME), stopped);
      await fs.rm(file, { force: true });
      if (installed) await must(systemctl('daemon-reload'), labelOf('daemon-reload'));
    },

    // stop and restart expect a registered background proxy; the CLI checks that before it calls them.
    async stop() {
      await must(systemctl('stop', UNIT_NAME), labelOf('stop', UNIT_NAME));
    },

    async restart() {
      await must(systemctl('restart', UNIT_NAME), labelOf('restart', UNIT_NAME));
    },

    logHint: () => 'Background output: journalctl --user -u ccode-kit',
  };
}

// ---------------------------------------------------------------------------
// macOS: LaunchAgent

// launchd cannot leave an exit status out of its restarts, so a wrapper turns NO_RESTART_EXIT into a clean exit; it also starts a log
// over that grew past MAX_LOG_BYTES. The log path ("$0"), the program and its arguments ("$@") are positional parameters, which keeps
// every path out of the script text. "sh" stays the job's main process; when launchd stops the job it signals "sh" and then kills
// what is left of the job's process group (AbandonProcessGroup is off by default).
const LAUNCHD_WRAPPER =
  // Unquoted on purpose: wc pads its count with spaces on macOS, and a log that is not there yet counts as 0.
  `size=$(wc -c 2>/dev/null <"$0"); [ \${size:-0} -gt ${MAX_LOG_BYTES} ] && : >"$0"; ` +
  `"$@"; rc=$?; [ "$rc" -eq ${NO_RESTART_EXIT} ] && exit 0; exit "$rc"`;

function plistText({ nodePath, cliPath, port, logFile, configHome }) {
  assertPlain({ 'Node.js path': nodePath, 'CLI path': cliPath, 'log path': logFile, ...(configHome && { 'XDG_CONFIG_HOME value': configHome }) });
  const string = (value, indent) => `${indent}<string>${xmlEscape(value)}</string>`;
  const environment = configHome
    ? ['  <key>EnvironmentVariables</key>', '  <dict>', '    <key>XDG_CONFIG_HOME</key>', string(configHome, '    '), '  </dict>']
    : [];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    string(AGENT_LABEL, '  '),
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...['/bin/sh', '-c', LAUNCHD_WRAPPER, logFile, nodePath, cliPath, 'start', '--port', String(port)].map((arg) => string(arg, '    ')),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    `  <integer>${RETRY_DELAY_SEC}</integer>`,
    '  <key>ExitTimeOut</key>',
    `  <integer>${LAUNCHD_EXIT_TIMEOUT_SEC}</integer>`,
    '  <key>StandardOutPath</key>',
    string(logFile, '  '),
    '  <key>StandardErrorPath</key>',
    string(logFile, '  '),
    ...environment,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function darwinBackend(ctx) {
  const { fs, home, p, run, uid } = ctx;
  const configHome = bakedConfigHome(ctx);
  const plistPath = p.join(home, 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`);
  const logDir = p.join(home, 'Library', 'Logs', 'ccode-kit');
  const logFile = p.join(logDir, LOG_FILE);
  const domain = `gui/${uid}`;
  const target = `${domain}/${AGENT_LABEL}`;
  const launchctl = (...args) => run('launchctl', args);

  const printed = () => launchctl('print', target);
  const loaded = async () => (await printed()).code === 0;
  const isRunning = async () => {
    const result = await printed();
    // "print" output is not a stable API; anything unrecognized reads as not running.
    return result.code === 0 && /^\t(?:state = running|pid = \d+)\s*$/m.test(result.stdout);
  };

  // bootout returns once launchd accepts the request, before the job is gone; bootstrap fails with an I/O error until then.
  async function unload() {
    const booted = await launchctl('bootout', target);
    for (let i = 0; i < LAUNCHD_UNLOAD_POLLS; i++) {
      if (!(await loaded())) return;
      await sleep(POLL_MS);
    }
    throw commandError(`launchctl bootout ${target}`, booted, 'launchd still lists the agent.');
  }

  async function load() {
    // Clears a "disabled" override (for example one left by an earlier bootout); bootstrap reports the real failure.
    await launchctl('enable', target);
    const hint = 'Run this from Terminal on the Mac itself, not over SSH.';
    await must(launchctl('bootstrap', domain, plistPath), `launchctl bootstrap ${domain} ${plistPath}`, hint);
    // bootstrap returns before launchd has spawned the job; wait briefly so status() right after reads true.
    for (let i = 0; i < START_POLLS && !(await isRunning()); i++) await sleep(POLL_MS);
  }

  async function status() {
    const definition = await readIfPresent(fs, plistPath, 'utf8');
    return withPort(
      { enabled: definition !== undefined, running: await isRunning() },
      portFrom(definition, /<string>--port<\/string>\s*<string>(\d+)<\/string>/),
    );
  }

  return {
    async support() {
      const probe = await launchctl('print', domain);
      if (probe.code === 0) return { supported: true };
      const detail = tailOf(probe.stderr);
      return {
        supported: false,
        reason: `No desktop login session was found for this user${detail ? ` (launchctl said: ${detail})` : ''}. Run this from Terminal on the Mac itself, not over SSH.`,
      };
    },

    status,

    async enable({ port } = {}) {
      checkPort(port);
      const plist = plistText({ nodePath: ctx.nodePath, cliPath: ctx.cliPath, port, logFile, configHome });
      await fs.mkdir(p.dirname(plistPath), { recursive: true });
      await fs.mkdir(logDir, { recursive: true });
      await fs.writeFile(plistPath, plist, { encoding: 'utf8', mode: 0o644 });
      if (await loaded()) await unload();
      await load();
    },

    async disable() {
      if (await loaded()) await unload();
      await fs.rm(plistPath, { force: true });
    },

    async stop() {
      if (await loaded()) await unload();
    },

    async restart() {
      if (await loaded()) {
        await must(launchctl('kickstart', '-k', target), `launchctl kickstart -k ${target}`);
      } else {
        await load();
      }
    },

    logHint: () => `Background output: ${logFile}`,
  };
}

// ---------------------------------------------------------------------------
// Windows: Task Scheduler task that starts a hidden wscript launcher

// Hidden start: a logon task runs wscript.exe on a small JScript launcher, which calls WshShell.Run(command, 0, true) for a
// window-less proxy and its exit code. conhost.exe --headless rebuilds the command line (nested cmd quotes break) and always
// exits 0, powershell -WindowStyle Hidden flashes a window, and VBScript is being removed (Microsoft, May 2024).

// cmd.exe expands %VAR% even inside quotes and the command line cannot escape it, so such paths are refused.
function cmdQuote(value) {
  if (/["%]/.test(value)) {
    throw new Error(`Windows autostart cannot use a path that contains " or %: ${value}`);
  }
  return `"${value}"`;
}

// schtasks /XML only reads UTF-16 LE reliably when the file starts with a BOM.
function utf16File(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

// The launcher is pure ASCII (non-ASCII characters become \uXXXX), so neither a code page nor a BOM decides how wscript reads it.
function asciiJsString(value) {
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function launcherText({ nodePath, cliPath, port, logFile, configHome }) {
  assertPlain({ 'Node.js path': nodePath, 'CLI path': cliPath, 'log path': logFile, ...(configHome && { 'XDG_CONFIG_HOME value': configHome }) });
  const proxy = [
    cmdQuote(nodePath),
    cmdQuote(cliPath),
    'start',
    '--port',
    String(port),
    '>>',
    cmdQuote(logFile),
    '2>&1',
  ].join(' ');
  const inner = configHome ? `set ${cmdQuote(`XDG_CONFIG_HOME=${configHome}`)} && ${proxy}` : proxy;
  // "/s" strips only the outer quotes, so every quoted path inside survives; "/v:off" keeps "!" literal.
  const command = `cmd.exe /d /v:off /s /c "${inner}"`;
  // Windows Script Host runs JScript (ES3): no let/const, arrows, JSON or Date.now in the launcher.
  return [
    '// Written by "cckit autostart enable"; "cckit autostart disable" removes it.',
    '// Runs the proxy without a window and starts it again after any failure, except when it says that only the user can fix it.',
    `var COMMAND = ${asciiJsString(command)};`,
    `var NO_RESTART_EXIT = ${NO_RESTART_EXIT};`,
    `var DELAY_MS = ${RETRY_DELAY_SEC * 1000};`,
    `var LOG = ${asciiJsString(logFile)};`,
    `var MAX_LOG_BYTES = ${MAX_LOG_BYTES};`,
    '',
    "var shell = new ActiveXObject('WScript.Shell');",
    "var files = new ActiveXObject('Scripting.FileSystemObject');",
    '// Nothing rotates the log, so a large one is started over before the proxy runs.',
    'function runProxy() {',
    '  try {',
    '    if (files.FileExists(LOG) && files.GetFile(LOG).Size > MAX_LOG_BYTES) files.DeleteFile(LOG);',
    '  } catch (e) {}',
    '  return shell.Run(COMMAND, 0, true);',
    '}',
    'var code = runProxy();',
    'while (code !== 0 && code !== NO_RESTART_EXIT) {',
    '  WScript.Sleep(DELAY_MS);',
    '  code = runProxy();',
    '}',
    'WScript.Quit(0);',
    '',
  ].join('\r\n');
}

function taskXml({ user, launcherPath }) {
  assertPlain({ 'user name': user, 'launcher path': launcherPath });
  if (launcherPath.includes('"')) throw new Error(`Windows autostart cannot use a path that contains ": ${launcherPath}`);
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>Starts the CCode-Kit local proxy in the background when you sign in.</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${xmlEscape(user)}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal>',
    `      <UserId>${xmlEscape(user)}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    // The default priority 7 would run the proxy at background CPU and I/O priority.
    '    <Priority>4</Priority>',
    // No RestartOnFailure: Microsoft documents it as restarting a task that fails "for any reason", which would multiply the launcher's own retries.
    '  </Settings>',
    '  <Actions>',
    '    <Exec>',
    '      <Command>wscript.exe</Command>',
    `      <Arguments>${xmlEscape(`//B //Nologo //E:JScript "${launcherPath}"`)}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

function csvFields(line) {
  return [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((match) => match[1].replace(/""/g, '"'));
}

function windowsBackend(ctx) {
  const { env, fs, p, run } = ctx;
  const stateDir = stateDirOf(ctx);
  const logFile = p.join(stateDir, LOG_FILE);
  const launcherPath = p.join(stateDir, LAUNCHER_FILE);
  const taskXmlPath = p.join(stateDir, TASK_XML_FILE);
  const system32 = p.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32');
  const schtasks = (...args) => run('schtasks', args);

  async function currentUser() {
    if (env.USERDOMAIN && env.USERNAME) return `${env.USERDOMAIN}\\${env.USERNAME}`;
    const who = await run('whoami', []);
    const name = who.stdout.trim();
    if (who.code === 0 && name.includes('\\')) return name;
    throw new Error(`Could not determine the Windows user name for the startup task${tailOf(who.stderr) ? ` (whoami said: ${tailOf(who.stderr)})` : ''}.`);
  }

  // "schtasks /Query /TN" exits 1 for a missing task and for every other failure alike, with a localized message, so a failed query proves
  // nothing. The task counts as absent only when a full listing succeeds without it. Last Result is a number, so a running task is
  // recognized without depending on the display language. Answers: running, stopped (registered, not running), absent or unknown.
  async function queryTask() {
    const rows = (result) => result.stdout.split(/\r?\n/).map(csvFields);
    const queried = await schtasks('/Query', '/TN', TASK_NAME, '/FO', 'CSV', '/NH', '/V');
    if (queried.code === 0) return { state: rows(queried).some((fields) => fields.includes(SCHED_S_TASK_RUNNING)) ? 'running' : 'stopped' };
    const listed = await schtasks('/Query', '/FO', 'CSV', '/NH');
    if (listed.code !== 0) return { state: 'unknown', failed: listed };
    const listedHere = rows(listed).some(([name]) => name?.toLowerCase() === `\\${TASK_NAME}`.toLowerCase());
    return listedHere ? { state: 'unknown', failed: queried } : { state: 'absent' };
  }

  const taskRunning = async () => (await queryTask()).state === 'running';

  // /Run is ignored while Task Scheduler still counts the old instance as running, and the old proxy would keep its keys and port.
  // /End fails when the task is not running or does not exist, so only the queries count: the task must be observed stopped or absent.
  // Anything else aborts before the caller changes a thing. Returns 'stopped' or 'absent'.
  async function endTask() {
    const ended = await schtasks('/End', '/TN', TASK_NAME);
    for (let i = 0; i < WINDOWS_STOP_POLLS; i++) {
      const { state, failed } = await queryTask();
      if (state === 'unknown') {
        const said = tailOf(failed.stderr) || tailOf(failed.stdout) || `exit code ${failed.code}`;
        throw new Error(
          `Autostart failed at "schtasks /Query": Task Scheduler did not say whether the "${TASK_NAME}" task has stopped (${said}). ` +
            'The task and its files were left as they were; try again in a moment, and if it keeps failing check that the Task Scheduler service is running.',
        );
      }
      if (state !== 'running') return state;
      await sleep(POLL_MS);
    }
    const said = ended.code === 0 ? '' : tailOf(ended.stderr) || tailOf(ended.stdout);
    throw new Error(
      `Autostart failed at "schtasks /End": the "${TASK_NAME}" task was still running ${(WINDOWS_STOP_POLLS * POLL_MS) / 1000} s later${said ? ` (${said})` : ''}. ` +
        'The task and its files were left as they were; sign out and back in, or end wscript.exe in Task Manager, then run this again.',
    );
  }

  async function startTask() {
    await must(schtasks('/Run', '/TN', TASK_NAME), 'schtasks /Run');
    // /Run only queues the task; wait briefly so status() right after reads true.
    for (let i = 0; i < START_POLLS && !(await taskRunning()); i++) await sleep(POLL_MS);
  }

  async function status() {
    const definition = await readIfPresent(fs, launcherPath, 'utf8');
    const port = portFrom(definition, /\bstart --port (\d+)\b/);
    // Microsoft documents /XML as needing the full task path.
    const queried = await schtasks('/Query', '/TN', `\\${TASK_NAME}`, '/XML');
    if (queried.code !== 0) return withPort({ enabled: false, running: false }, port);
    const settings = /<Settings>([\s\S]*?)<\/Settings>/.exec(queried.stdout)?.[1] ?? '';
    const disabled = /<Enabled>\s*false\s*<\/Enabled>/.test(settings);
    return withPort({ enabled: !disabled, running: await taskRunning() }, port);
  }

  return {
    async support() {
      for (const exe of ['schtasks.exe', 'wscript.exe']) {
        if (!(await exists(fs, p.join(system32, exe)))) {
          return { supported: false, reason: `${exe} was not found in ${system32}, and background start on Windows needs it.` };
        }
      }
      return { supported: true };
    },

    status,

    async enable({ port } = {}) {
      checkPort(port);
      const user = await currentUser();
      const launcher = launcherText({ nodePath: ctx.nodePath, cliPath: ctx.cliPath, port, logFile, configHome: bakedConfigHome(ctx) });
      const xml = taskXml({ user, launcherPath });
      // End the old run first so the launcher file is not replaced while wscript may still be reading it.
      await endTask();
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(launcherPath, launcher);
      await fs.writeFile(taskXmlPath, utf16File(xml));
      try {
        await must(schtasks('/Create', '/TN', TASK_NAME, '/XML', taskXmlPath, '/F'), 'schtasks /Create');
      } finally {
        await fs.rm(taskXmlPath, { force: true });
      }
      await startTask();
    },

    async disable() {
      if ((await endTask()) === 'stopped') await must(schtasks('/Delete', '/TN', TASK_NAME, '/F'), 'schtasks /Delete');
      await fs.rm(launcherPath, { force: true });
    },

    async stop() {
      await endTask();
    },

    async restart() {
      await endTask();
      await startTask();
    },

    logHint: () => `Background output: ${logFile}`,
  };
}

// ---------------------------------------------------------------------------

function unsupportedBackend(platform) {
  const reason = `Starting the proxy automatically is not supported on ${platform}.`;
  const unavailable = async () => {
    throw new Error(reason);
  };
  return {
    support: async () => ({ supported: false, reason }),
    status: async () => ({ enabled: false, running: false }),
    enable: unavailable,
    disable: async () => {},
    restart: unavailable,
    stop: unavailable,
    logHint: () => '',
  };
}

export function createAutostart(overrides = {}) {
  const platform = overrides.platform ?? process.platform;
  const ctx = {
    env: overrides.env ?? process.env,
    home: overrides.home ?? homedir(),
    uid: overrides.uid ?? process.getuid?.(),
    nodePath: overrides.nodePath ?? process.execPath,
    cliPath: overrides.cliPath ?? fileURLToPath(new URL('./cli.mjs', import.meta.url)),
    run: overrides.run ?? defaultRun,
    fs: overrides.fs ?? realFs,
    p: platform === 'win32' ? path.win32 : path.posix,
  };

  switch (platform) {
    case 'linux':
      return linuxBackend(ctx);
    case 'darwin':
      return darwinBackend(ctx);
    case 'win32':
      return windowsBackend(ctx);
    default:
      return unsupportedBackend(platform);
  }
}
