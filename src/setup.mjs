import net from 'node:net';
import { createStyle } from './prompt.mjs';

const DEFAULT_PORT = 8467;
const READY_TIMEOUT_MS = 20_000;
const READY_INTERVAL_MS = 500;
const READY_ATTEMPT_MS = 2_000;
const READY_GRACE_MS = 3_000;
const COMMAND_GAP = 4;

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

async function attempt(fn) {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error };
  }
}

function describe({ status, code }) {
  if (status !== undefined) return `HTTP ${status}${code ? `, ${code}` : ''}`;
  if (code === 'timeout') return 'no answer in time';
  if (code === 'network_error') return 'could not connect';
  return code ?? 'no answer';
}

function freeLabel(keys) {
  for (let n = 1; ; n++) {
    if (!Object.hasOwn(keys, `key-${n}`)) return `key-${n}`;
  }
}

// Polls the local proxy until it serves its model list, which only happens once the
// startup model discovery has finished.
export async function waitForProxy({
  port,
  proxyKey,
  timeoutMs = READY_TIMEOUT_MS,
  intervalMs = READY_INTERVAL_MS,
  fetcher = fetch,
}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetcher(`http://127.0.0.1:${port}/v1/models`, {
        headers: { authorization: `Bearer ${proxyKey}` },
        signal: AbortSignal.timeout(READY_ATTEMPT_MS),
      });
      await response.body?.cancel();
      if (response.ok) return true;
    } catch {}
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
  }
}

// Used after prepareBackground has ruled out an existing listener; readiness also requires
// the service manager to report the new background proxy running.
// Gives up early when the service is not running after a short grace period, instead of waiting
// out the whole timeout for a proxy that already exited.
export async function waitForBackground({
  autostart,
  port,
  proxyKey,
  probe = waitForProxy,
  timeoutMs = READY_TIMEOUT_MS,
  graceMs = READY_GRACE_MS,
  intervalMs = READY_INTERVAL_MS,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const started = now();
  for (;;) {
    const answered = await probe({ port, proxyKey, timeoutMs: intervalMs });
    const running = (await attempt(() => autostart.status())).value?.running === true;
    if (answered && running) return true;
    const elapsed = now() - started;
    if (elapsed >= timeoutMs || (!running && elapsed >= graceMs)) return false;
    await sleep(intervalMs);
  }
}

export function portInUse(port, { createServer = net.createServer } = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') resolve(true);
      else reject(error);
    });
    server.listen(port, '127.0.0.1', () => {
      server.close((error) => error ? reject(error) : resolve(false));
    });
  });
}

export async function prepareBackground({ autostart, port, status, checkPort = portInUse }) {
  const current = status ?? await autostart.status();
  const moving = current.running && current.port !== undefined && current.port !== port;
  if (current.running && !moving) await autostart.stop();
  const checked = await attempt(() => checkPort(port));
  if (checked.error || checked.value) {
    const reason = checked.error
      ? 'Port ' + port + ' could not be used: ' + checked.error.message
      : 'Port ' + port + ' is already in use by another program, most likely a proxy started with cckit start in a terminal. Stop that program (Ctrl-C in its terminal) and run the command again.';
    throw Object.assign(new Error(reason +
      (moving ? ' Nothing changed; the background proxy is still running on port ' + current.port + '.'
        : current.enabled ? ' Autostart stays enabled but the background proxy is stopped. Start it with cckit restart after ' + (checked.error ? 'resolving the port error.' : 'freeing the port.') : ' Nothing was written or registered.')), { unchanged: moving });
  }
  if (moving) await autostart.stop();
}

async function enterKey({ prompter, out, state, proxy }) {
  const key = await prompter.secret('CCode API key (input is hidden): ');
  const stored = (await state.loadState()).keys;

  const existing = Object.keys(stored).find((label) => stored[label] === key);
  if (existing !== undefined) {
    out(`That key is already stored as "${existing}". Nothing was added.`);
    return;
  }

  const check = await proxy.checkKey(key);
  if (!check.ok && check.status !== undefined && check.status < 500) {
    out(`CCode rejected this key (${describe(check)}). It was not stored.`);
    return;
  }

  const label = freeLabel(stored);
  await state.addKey(label, key);
  if (check.ok) out(`Key saved as "${label}". ${plural(check.modelCount, 'free model')} available.`);
  else out(`Key saved as "${label}". Warning: it could not be checked (${describe(check)}).`);
}

async function collectKeys(context) {
  const { prompter, out, state } = context;
  const labels = Object.keys((await state.loadState()).keys);
  if (labels.length > 0) {
    out(`${plural(labels.length, 'key')} already stored: ${labels.join(', ')}.`);
  } else {
    out('Enter your CCode API key. It is saved locally and never printed.');
    await enterKey(context);
  }

  for (;;) {
    const choice = await prompter.select('Add another key, or continue?', [
      { label: 'Add another key', value: 'add' },
      { label: 'Continue', value: 'continue' },
    ]);
    if (choice === 'continue') return;
    await enterKey(context);
  }
}

async function stepAutostart({ prompter, out, ok, bad, autostart, port, proxyKey, probe, startCommand, checkPort }) {
  const off = { enabled: false, running: false };

  const support = await attempt(() => autostart.support());
  if (support.error || !support.value.supported) {
    const reason = support.error ? support.error.message : support.value.reason;
    out(reason || 'Autostart is not available on this system.');
    out(`Start the proxy yourself with: ${startCommand}`);
    return off;
  }

  async function enable() {
    const prepared = await attempt(() => prepareBackground({ autostart, port, status: status.value ?? off, checkPort }));
    if (prepared.error) {
      out(bad(prepared.error.message));
      if (prepared.error.unchanged) return { ...status.value, mismatch: true };
      return { enabled: status.value?.enabled === true, running: false, blocked: true };
    }
    const result = await attempt(() => autostart.enable({ port }));
    if (result.error) {
      out(bad(`Could not enable autostart: ${result.error.message}`));
      out(`Start the proxy yourself with: ${startCommand}`);
      return off;
    }
    out('Waiting for the background proxy to answer...');
    const running = await probe({ port, proxyKey });
    if (running) {
      out(ok('Autostart is on: the proxy is running and starts when you log in.'));
    } else {
      out(bad('Autostart is enabled, but the proxy is not answering yet.'));
      out(`  ${autostart.logHint()}`);
    }
    return { enabled: true, running };
  }

  const status = await attempt(() => autostart.status());
  if (!status.error && status.value.enabled) {
    out('Autostart is already enabled. Restarting the proxy to pick up your keys.');
    const { port: current } = status.value;
    if (current !== undefined && current !== port) {
      out(`The background proxy moves from port ${current} to port ${port}.`);
    }
    return enable();
  }

  const wanted = await prompter.select('Start the proxy automatically in the background at system startup?', [
    { label: 'Yes, start it automatically', value: true, hint: 'it starts when you log in' },
    { label: "No thanks, I'll handle that myself.", value: false },
  ]);
  if (!wanted) {
    out(`Start the proxy yourself with: ${startCommand}`);
    return off;
  }
  return enable();
}

async function stepAssistants({ prompter, out, ok, bad, harnesses, models, baseUrl, proxyKey }) {
  if (models.length === 0) {
    out('No models are available, so no coding assistant was changed.');
    return;
  }

  const listed = await attempt(() => harnesses.list());
  if (listed.error) {
    out(bad(`Could not look for coding assistants: ${listed.error.message}`));
    return;
  }
  const entries = listed.value;

  async function addTo(entry, verb) {
    const result = await attempt(() => harnesses.add(entry.id, { baseUrl, apiKey: proxyKey, models }));
    if (result.error) {
      out(bad(`Could not ${verb} ${entry.label}: ${result.error.message}`));
      return;
    }
    const { path, backup, changed } = result.value;
    const done = verb === 'add' ? 'Added' : 'Updated';
    out(ok(changed ? `${done} ${entry.label}: ${path}` : `${entry.label} is already up to date: ${path}`));
    if (backup) out(`  Backup of your original file: ${backup}`);
  }

  const configured = entries.filter((entry) => entry.configured);
  for (const entry of configured) await addTo(entry, 'update');

  const candidates = entries.filter((entry) => entry.detected && !entry.configured);
  if (candidates.length === 0) {
    out(
      configured.length > 0
        ? 'No other supported coding assistant detected.'
        : 'No supported coding assistant detected.',
    );
    return;
  }

  const labels = candidates.map((entry) => entry.label);
  out(`Coding assistants detected: ${labels.join(', ')}.`);
  let chosen = [];
  if (candidates.length === 1) {
    const answer = await prompter.select('Set it up to use the proxy?', [
      { label: `Add ${labels[0]}`, value: 'all' },
      { label: 'Finish setup', value: 'finish' },
    ]);
    if (answer === 'all') chosen = candidates;
  } else {
    const answer = await prompter.select('Set them up to use the proxy?', [
      { label: `Add all ${candidates.length}: ${labels.join(', ')}`, value: 'all' },
      { label: 'Choose individually', value: 'choose' },
      { label: 'Finish setup', value: 'finish' },
    ]);
    if (answer === 'all') {
      chosen = candidates;
    } else if (answer === 'choose') {
      const ids = await prompter.multiselect(
        'Which coding assistants should use the proxy?',
        candidates.map((entry) => ({ label: entry.label, value: entry.id, checked: true })),
      );
      chosen = candidates.filter((entry) => ids.includes(entry.id));
    }
  }

  if (chosen.length === 0) {
    out('No coding assistant was added. Add one later with: cckit harness add <id>');
    return;
  }
  for (const entry of chosen) await addTo(entry, 'add');
}

function printSummary(context) {
  const { out, style, autostart, port, startCommand, baseUrl, proxyKey } = context;
  const { models, failedKeyCount, keyCount, background } = context;
  const suffix = port === DEFAULT_PORT ? '' : ` --port ${port}`;
  const commands = [
    ...(background.enabled ? [] : [[startCommand, 'Start the proxy in the foreground']]),
    ['cckit restart', 'Restart the background proxy'],
    ['cckit stop', 'Stop the background proxy'],
    [`cckit connection${suffix}`, 'Show base URLs and API key again'],
    ['cckit models', 'List the current models'],
    ['cckit limits', 'Show plan, limits and resets for each key'],
    ['cckit keys add/remove <label>', 'Add or remove a CCode API key'],
    ['cckit autostart status', 'Background start: enable | disable | status'],
    ['cckit harness list', 'Coding assistants: list | add <id> | remove <id>'],
    [`cckit setup${suffix}`, 'Run this setup again'],
  ];
  const width = Math.max(...commands.map(([command]) => command.length)) + COMMAND_GAP;

  let proxyLine = `not running — start it with: ${startCommand}`;
  if (background.mismatch) {
    proxyLine = 'still running on port ' + background.port + '; requested port ' + port + ' was not applied';
  } else if (background.enabled) {
    proxyLine = background.blocked
      ? 'not running — autostart stays enabled; free the port, then run: cckit restart'
      : background.running
      ? 'running in the background, starts automatically'
      : `starts automatically, but is not answering yet — ${autostart.logHint()}`;
  }

  out('');
  out(style.bold('Setup complete.'));
  out('');
  out(style.bold(`Models (${models.length})`));
  for (const model of models) out(`  ${model.id}`);
  if (failedKeyCount > 0) {
    const queried = `${failedKeyCount} of ${plural(keyCount, 'stored key')} could not be queried`;
    out(`  Note: ${queried}, so this list may be incomplete.`);
  }
  out('');
  out(style.bold('Connection'));
  out(`  Base URL   ${background.mismatch ? `http://127.0.0.1:${background.port}/v1` : baseUrl}`);
  out(`  Anthropic  http://127.0.0.1:${background.mismatch ? background.port : port}`);
  out(`  API key    ${proxyKey}`);
  out(`  Proxy      ${proxyLine}`);
  out('');
  out(style.bold('Commands'));
  for (const [command, description] of commands) out(`  ${command.padEnd(width)}${description}`);
}

export async function runSetup({
  port = DEFAULT_PORT,
  prompter,
  out,
  state,
  proxy,
  autostart,
  harnesses,
  waitForProxy: probe = (options) => waitForBackground({ ...options, autostart }),
  checkPort = portInUse,
  env = process.env,
}) {
  const style = createStyle(Boolean(prompter.interactive) && !env.NO_COLOR);
  const ok = (text) => `${style.green('✓')} ${text}`;
  const bad = (text) => `${style.red('✗')} ${text}`;
  const startCommand = port === DEFAULT_PORT ? 'cckit start' : `cckit start --port ${port}`;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  out(style.bold('CCode-Kit setup'));
  out('Three short steps. Ctrl-C stops at any time; running setup again is safe.');
  out('');
  out(style.bold('Step 1 of 3 — CCode API keys'));
  await collectKeys({ prompter, out, state, proxy });

  const { keys, proxyKey } = await state.loadState();
  const secrets = Object.values(keys);
  if (secrets.length === 0) {
    out('Setup stopped: no API key stored. Run "cckit setup" again when you have one.');
    return 1;
  }

  out('Fetching the current model list from CCode...');
  const discovered = await attempt(() => proxy.discoverModels(secrets));
  if (discovered.error) {
    out(`Setup stopped: ${discovered.error.message}`);
    out('Your keys stay stored. Fix the problem, then run "cckit setup" again.');
    return 1;
  }
  const { models, failedKeyCount } = discovered.value;
  if (models.length === 0) {
    out('CCode lists no -free models for these keys. Check your CCode plan.');
  }

  out('');
  out(style.bold('Step 2 of 3 — Start automatically'));
  const background = await stepAutostart({
    prompter,
    out,
    ok,
    bad,
    autostart,
    port,
    proxyKey,
    probe,
    startCommand,
    checkPort,
  });

  out('');
  out(style.bold('Step 3 of 3 — Coding assistants'));
  if (background.mismatch) out('No coding assistant was changed: the background proxy is still on port ' + background.port + ', not the requested port ' + port + '.');
  else await stepAssistants({ prompter, out, ok, bad, harnesses, models, baseUrl, proxyKey });

  printSummary({
    out,
    style,
    autostart,
    port,
    startCommand,
    baseUrl,
    proxyKey,
    models,
    failedKeyCount,
    keyCount: secrets.length,
    background,
  });
  return 0;
}
