#!/usr/bin/env node
import { addKey, listKeys, loadState, removeKey, validateLabel } from './state.mjs';

const DEFAULT_PORT = 8467;
// Exit code of a start that cannot succeed until the user changes something; src/autostart.mjs relies on it.
const EXIT_PERMANENT = 78;
const BACKGROUND_RESTART_HINT = 'A proxy running in the background needs: cckit restart';
const PARTIAL_CATALOG_WARNING =
  'Warning: the model catalog is partial because one or more stored keys could not be queried. ' +
  'No key details are logged.';

const HELP = `CCode-Kit

Local OpenAI Chat Completions and Anthropic Messages proxy for authorized CCode API keys.

Usage:
  cckit <command>                Alias: ccode-kit <command>.
  ccode-kit <command>            Both aliases run the same commands.
  cckit setup [--port <port>]    Interactive setup: API keys, background start, coding
                                 assistants. Safe to run again.
  cckit                          Start the proxy in the foreground (same as cckit start).
  cckit start                    Start the proxy in the foreground.
  cckit start --port <port>      Start on 127.0.0.1:<port> (default ${DEFAULT_PORT}).
  cckit connection               Print the loopback base URLs and local API key.
  cckit connection --port <port> Print them for a specific port.
  cckit models                   List the current -free models for the stored keys.
  cckit limits                   Show plan, limits and resets for each key.
  cckit keys add <label> [--stdin]
                                 Store an authorized CCode API key you already hold under
                                 any label you choose (hidden prompt, or read from stdin).
  cckit keys list                List key labels (never the secrets).
  cckit keys remove <label>      Remove a stored key.
  cckit autostart enable [--port <port>]
                                 Start the proxy in the background when you log in.
  cckit autostart disable        Stop the background proxy and remove the autostart entry.
  cckit autostart status         Show whether autostart is on and the proxy is running.
  cckit restart                  Restart or start the background proxy (after changing keys).
  cckit stop                     Stop the background proxy; leave autostart enabled.
  cckit autostart restart        Alias for cckit restart.
  cckit autostart stop           Alias for cckit stop.
  cckit harness list             List supported coding assistants and whether the proxy is
                                 set up in each.
  cckit harness add <id>... [--port <port>]
                                 Register the proxy as a provider in coding assistants.
  cckit harness remove <id>...   Remove only the entry CCode-Kit added.
  cckit --help                   Show this help.

Install locally yourself with "npm link" or "npm install -g .". CCode-Kit installs a
background service or edits a coding assistant's settings only when you say yes in
"cckit setup" or run "cckit autostart enable" or "cckit harness add" yourself. Any other
Chat Completions or Anthropic Messages client works with its printed base URL and the local key.
The OpenAI Responses API is not offered.
"cckit stop" and "cckit restart" act only on the background proxy; stop leaves autostart
on. Stop a proxy started in a terminal with Ctrl-C in that terminal.
Without --port, "cckit setup", "cckit connection", "cckit autostart enable" and
"cckit harness add" use the port saved for the background proxy, or ${DEFAULT_PORT} when there
is none.

CCode-Kit refreshes the catalog at startup, on unknown models (at most once a minute), and
in the background when the list is older than an hour or requests need a key whose catalog
could not be checked. Keys CCode rejected are retried by the other triggers; a request
skips a key CCode rejects with HTTP 401 and uses the next one. Stored key changes take effect
after a restart ("cckit restart" for a proxy running in the background).
"cckit start" exits with code 78 when it cannot work until you change something (no keys
stored, every key rejected by CCode, or the port is in use) and with 1 on any other failure.

Upstream requests go out the way the CCode app sends them: the same endpoints and body
format, and the app's runtime user-agent (Bun). The CCode gateway serves -free models on
the Free plan only to that user-agent. Usage limits are not touched. Keys of one account
share an allowance; after a usage-limit error, the proxy re-checks a cooled key at most
once a minute when a request needs it. CCode treats API use from other tools as a
paid-plan feature (its error code is plan_required). The Acceptable Use Policy
(https://ccode.si/acceptable-use), section 3, forbids getting around plan limits,
creating several accounts for more free credits, and sharing, selling or renting keys
or accounts. Section 5 lists key revocation and account closure as possible consequences.
Using Free-plan keys through this proxy is your decision and your risk.

Keys come only from "cckit setup" or "cckit keys add". The CCode app's own stored
credentials are never read.`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function fail(message, exitCode = 1) {
  throw new CliError(message, exitCode);
}

// The port given with --port, or undefined when the option is absent.
function parsePort(args) {
  let port;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg !== '--port') fail(`Unknown option "${arg}". See cckit --help.`, 2);
    const raw = args[++i];
    if (raw === undefined) fail('--port requires a value. See cckit --help.', 2);
    port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`Invalid port "${raw}"; expected an integer from 1 to 65535.`, 2);
    }
  }
  return port;
}

// Without --port a command follows the port saved for the background proxy, so a custom port
// survives setup, updates and assistant entries.
async function portOrSaved(port, service) {
  if (port !== undefined) return port;
  service ??= (await import('./autostart.mjs')).createAutostart();
  return (await service.status()).port ?? DEFAULT_PORT;
}

async function readStdinSecret() {
  process.stdin.setEncoding('utf8');
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  const secret = data.trim();
  if (!secret || secret.includes('\n')) fail('stdin must contain exactly one API key.', 1);
  return secret;
}

async function readHiddenSecret(label) {
  if (!process.stdin.isTTY) {
    fail('stdin is not a terminal; pass --stdin to read the key from a pipe.');
  }
  const { createPrompter } = await import('./prompt.mjs');
  const prompter = createPrompter({ output: process.stderr });
  try {
    return await prompter.secret(`API key for "${label}": `);
  } finally {
    prompter.close();
  }
}

async function storedKeys(exitCode = 1) {
  const state = await loadState();
  const keys = Object.values(state.keys);
  if (keys.length === 0) {
    fail('No CCode API keys stored. Run: cckit setup (or: cckit keys add <label>)', exitCode);
  }
  return { state, keys };
}

// "--port <n>" may sit anywhere among positional arguments such as assistant ids.
function splitPort(args) {
  const positional = [];
  const portArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') {
      portArgs.push(args[i]);
      if (i + 1 < args.length) portArgs.push(args[++i]);
    } else {
      positional.push(args[i]);
    }
  }
  return { port: parsePort(portArgs), positional };
}

async function start(port) {
  const { state, keys } = await storedKeys(EXIT_PERMANENT);

  let startProxy;
  try {
    ({ startProxy } = await import('./proxy.mjs'));
  } catch (err) {
    fail(`The proxy module is unavailable: ${err.message}`, 1);
  }

  let server;
  try {
    server = await startProxy({ keys, proxyKey: state.proxyKey, port, log: (line) => console.error(line) });
  } catch (err) {
    const permanent = err.permanent === true || err.code === 'EADDRINUSE';
    fail(
      `Could not start the proxy: ${err.message}\nSee cckit --help for setup and authorized-API notes.`,
      permanent ? EXIT_PERMANENT : 1,
    );
  }

  console.log('CCode-Kit proxy is running.');
  console.log(`Chat Completions base URL: http://127.0.0.1:${port}/v1`);
  console.log(`Anthropic Messages base URL: http://127.0.0.1:${port}`);
  console.log(`Run "cckit connection --port ${port}" to print the base URLs and local API key.`);
  console.log('The model catalog refreshes automatically; stored key changes need a restart.');
  if (server.failedKeyCount > 0) console.error(PARTIAL_CATALOG_WARNING);
  if (server.modelCount === 0) {
    console.error(
      'No models were discovered for the stored keys. CCode-Kit sends the request shape ' +
        'the CCode app itself uses; if the catalog is still empty, the keys have no ' +
        '-free models for this plan. Add a valid key or check your account.',
    );
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function connection(port) {
  const state = await loadState();
  console.log(`Chat Completions base URL: http://127.0.0.1:${port}/v1`);
  console.log(`Local API key: ${state.proxyKey}`);
  console.log(`Anthropic Messages base URL: http://127.0.0.1:${port}`);
}

async function keys(args) {
  const [sub, ...rest] = args;

  if (sub === 'add') {
    const unknown = rest.find((arg) => arg.startsWith('--') && arg !== '--stdin');
    if (unknown) fail(`Unknown option "${unknown}". See cckit --help.`, 2);
    const labels = rest.filter((arg) => !arg.startsWith('--'));
    if (labels.length !== 1) fail('Usage: cckit keys add <label> [--stdin]', 2);

    let label;
    try {
      label = validateLabel(labels[0]);
    } catch (err) {
      fail(err.message, 2);
    }
    const secret = rest.includes('--stdin')
      ? await readStdinSecret()
      : await readHiddenSecret(label);
    await addKey(label, secret);
    console.log(`Added key "${label}". Restart the proxy to use it.`);
    console.log(BACKGROUND_RESTART_HINT);
    return;
  }

  if (sub === 'list') {
    if (rest.length) fail('Usage: cckit keys list', 2);
    const labels = await listKeys();
    if (labels.length === 0) {
      console.log('No keys stored. Add one with: cckit keys add <label>');
    } else {
      for (const label of labels) console.log(label);
    }
    return;
  }

  if (sub === 'remove') {
    if (rest.length !== 1) fail('Usage: cckit keys remove <label>', 2);
    await removeKey(rest[0]);
    console.log(`Removed key "${rest[0]}". Restart the proxy to apply.`);
    console.log(BACKGROUND_RESTART_HINT);
    return;
  }

  fail('Usage: cckit keys <add|list|remove>. See cckit --help.', 2);
}

async function models(args) {
  if (args.length) fail('Usage: cckit models', 2);
  const { keys } = await storedKeys();
  const { discoverModels } = await import('./proxy.mjs');

  let catalog;
  try {
    catalog = await discoverModels(keys);
  } catch (err) {
    fail(`Could not list the models: ${err.message}`, 1);
  }
  for (const model of catalog.models) console.log(model.id);
  if (catalog.failedKeyCount > 0) console.error(PARTIAL_CATALOG_WARNING);
  if (catalog.models.length === 0) {
    console.error('No -free models are available for the stored keys. Check the plan of your CCode account.');
  }
}

const utcMinute = (value) => new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// The time left until `at`, as "in 2 d 3 h 12 min": unlike a clock time it cannot be read in the wrong time zone.
function timeLeft(at, now) {
  const minutes = Math.ceil((Date.parse(at) - now) / 60_000);
  if (minutes <= 0) return 'now';
  const parts = [[Math.floor(minutes / 1440), 'd'], [Math.floor(minutes / 60) % 24, 'h'], [minutes % 60, 'min']];
  return 'in ' + parts.filter(([count]) => count > 0).map(([count, unit]) => `${count} ${unit}`).join(' ');
}

const credits = (value, used = false) => value > 0 && value < 0.01 ? '<0.01' : String((used ? Math.floor(value * 100) : Math.round(value * 100)) / 100);

async function limits(args) {
  if (args.length) fail('Usage: cckit limits', 2);
  const { state } = await storedKeys();
  const { describeFailure, keyStatus } = await import('./proxy.mjs');
  const entries = Object.entries(state.keys);
  const statuses = await Promise.all(entries.map(([, key]) => keyStatus(key)));
  const now = Date.now();
  let answered = 0;
  for (const [index, [label]] of entries.entries()) {
    console.log(label);
    const status = statuses[index];
    for (const failure of status.failures ?? []) console.log('  ' + failure.path + ': ' + describeFailure(failure));
    if (!status.ok) continue;
    answered++;
    const plan = [];
    if (status.plan) plan.push(status.plan);
    if (status.expiresAt) {
      let expiry = 'key expires ' + utcMinute(status.expiresAt);
      if (status.expired) expiry += ' (expired)';
      else if (status.expiresInDays !== undefined) expiry += ' (expires in ' + status.expiresInDays + (status.expiresInDays === 1 ? ' day)' : ' days)');
      plan.push(expiry);
    }
    if (plan.length) console.log('  Plan      ' + plan.join(' · '));
    const rate = status.rateLimits;
    const rates = [];
    if (rate.requests_per_minute !== undefined) rates.push(rate.requests_per_minute + ' requests/minute');
    if (rate.tokens_per_minute !== undefined) rates.push(rate.tokens_per_minute + ' tokens/minute');
    if (rate.concurrent_requests !== undefined) rates.push(rate.concurrent_requests + ' at the same time');
    if (rates.length) console.log('  Rate      ' + rates.join(' · '));
    const labels = { five_hour: '5 hours', weekly: 'Week', monthly: 'Month' };
    for (const window of status.windows) {
      const parts = [];
      if (window.used !== undefined && window.limit !== undefined) parts.push(credits(window.used, true) + ' of ' + credits(window.limit) + ' credits used');
      else if (window.used !== undefined) parts.push(credits(window.used, true) + ' credits used');
      else if (window.limit !== undefined) parts.push(credits(window.limit) + ' credits limit');
      if (window.usedUp) parts.push('used up');
      if (window.resetsAt === null) parts.push('not started');
      else if (window.resetsAt) parts.push('resets ' + timeLeft(window.resetsAt, now));
      if (parts.length) console.log('  ' + labels[window.name].padEnd(10) + parts.join(' · '));
    }
  }
  if (!answered) process.exitCode = 1;
}

async function setup(args) {
  const requested = parsePort(args);
  const { createPrompter } = await import('./prompt.mjs');
  const prompter = createPrompter();
  if (!prompter.interactive) {
    fail(
      'cckit setup needs an interactive terminal. ' +
        'Without one use: cckit keys add <label> --stdin, cckit autostart enable, cckit harness add <id>.',
      1,
    );
  }

  const [{ runSetup }, proxy, { createAutostart }, { createHarnesses }] = await Promise.all([
    import('./setup.mjs'),
    import('./proxy.mjs'),
    import('./autostart.mjs'),
    import('./harnesses.mjs'),
  ]);
  try {
    const autostart = createAutostart();
    process.exitCode = await runSetup({
      port: await portOrSaved(requested, autostart),
      prompter,
      out: (line) => console.log(line),
      state: { loadState, addKey, listKeys },
      proxy: { discoverModels: proxy.discoverModels, checkKey: proxy.checkKey },
      autostart,
      harnesses: createHarnesses(),
    });
  } finally {
    prompter.close();
  }
}

const unavailable = ({ reason }) => `Autostart is not available here: ${reason ?? 'unsupported system'}`;

async function requireBackground(service, port, proxyKey, what) {
  const { waitForBackground } = await import('./setup.mjs');
  if (await waitForBackground({ autostart: service, port, proxyKey })) return;
  fail(
    `${what}, but the background proxy is not answering on port ${port}.\n` +
      `${service.logHint()}\n` +
      'Usual causes: a key CCode rejected, or the port is already in use. The log says which.',
    1,
  );
}

async function autostart(args) {
  const [sub, ...rest] = args;
  if (!['enable', 'disable', 'status', 'restart', 'stop'].includes(sub)) {
    fail('Usage: cckit autostart <enable [--port <port>]|disable|status|restart|stop>. See cckit --help.', 2);
  }
  let port;
  if (sub === 'enable') port = parsePort(rest);
  else if (rest.length) fail(`Usage: cckit autostart ${sub}`, 2);

  const { createAutostart } = await import('./autostart.mjs');
  const service = createAutostart();

  if (sub === 'enable') {
    const { state } = await storedKeys();
    const support = await service.support();
    if (!support.supported) fail(unavailable(support), 1);
    port = await portOrSaved(port, service);
    const { prepareBackground } = await import('./setup.mjs');
    try {
      await prepareBackground({ autostart: service, port });
    } catch (error) {
      fail(error.message);
    }
    await service.enable({ port });
    await requireBackground(service, port, state.proxyKey, 'Autostart is enabled');
    console.log(
      `Autostart is on. The proxy runs in the background on http://127.0.0.1:${port}/v1 and starts when you log in.`,
    );
    console.log(service.logHint());
    return;
  }

  if (sub === 'disable') {
    await service.disable();
    console.log('Autostart is off. The background proxy is stopped and no longer starts when you log in.');
    return;
  }

  if (sub === 'restart' || sub === 'stop') {
    const status = await service.status();
    if (!status.enabled && !(sub === 'stop' && status.running)) {
      fail('There is no background proxy because autostart is off. Turn it on with: cckit autostart enable. A proxy started with cckit start in a terminal is stopped with Ctrl-C there.');
    }
    if (sub === 'stop') {
      await service.stop();
      console.log(status.enabled
        ? 'The background proxy is stopped. Autostart stays on: it starts again at the next login or reboot, or now with: cckit restart'
        : 'The background proxy is stopped. Autostart stays off. Turn it on with: cckit autostart enable');
      return;
    }
    const { prepareBackground } = await import('./setup.mjs');
    const port = status.port ?? DEFAULT_PORT;
    try {
      await prepareBackground({ autostart: service, port, status });
    } catch (error) {
      fail(error.message);
    }
    await service.restart();
    await requireBackground(service, port, (await loadState()).proxyKey, 'A restart was requested');
    console.log('The background proxy was restarted and uses your current keys.');
    return;
  }

  const support = await service.support();
  if (!support.supported) {
    console.log(unavailable(support));
    return;
  }
  const status = await service.status();
  if (!status.enabled) {
    console.log('Autostart is off. Turn it on with: cckit autostart enable');
  } else if (status.running) {
    const onPort = status.port ? ` on port ${status.port}` : '';
    console.log(`Autostart is on and the proxy is running in the background${onPort}.`);
  } else {
    console.log(`Autostart is on, but the proxy is not running. Start it with: cckit restart. ${service.logHint()}`);
  }
}

async function harness(args) {
  const [sub, ...rest] = args;
  if (!['list', 'add', 'remove'].includes(sub)) {
    fail('Usage: cckit harness <list|add|remove>. See cckit --help.', 2);
  }
  if (sub === 'list' && rest.length) fail('Usage: cckit harness list', 2);

  let port;
  let ids = rest;
  if (sub === 'add') ({ port, positional: ids } = splitPort(rest));
  if (sub !== 'list') {
    const unknown = ids.find((id) => id.startsWith('--'));
    if (unknown) fail(`Unknown option "${unknown}". See cckit --help.`, 2);
    if (ids.length === 0) {
      fail(`Usage: cckit harness ${sub} <id>...${sub === 'add' ? ' [--port <port>]' : ''}`, 2);
    }
  }

  const { HARNESSES, createHarnesses } = await import('./harnesses.mjs');
  const adapters = createHarnesses();

  if (sub === 'list') {
    const entries = await adapters.list();
    const idWidth = Math.max('ID'.length, ...entries.map((entry) => entry.id.length));
    const labelWidth = Math.max('Assistant'.length, ...entries.map((entry) => entry.label.length));
    const row = (id, label, detected, added) =>
      `${id.padEnd(idWidth)}  ${label.padEnd(labelWidth)}  ${detected.padEnd('Detected'.length)}  ${added}`;
    console.log(row('ID', 'Assistant', 'Detected', 'Added'));
    for (const entry of entries) {
      console.log(row(entry.id, entry.label, entry.detected ? 'yes' : 'no', entry.configured ? 'yes' : 'no'));
    }
    return;
  }

  const known = HARNESSES.map((entry) => entry.id);
  const unknownId = ids.find((id) => !known.includes(id));
  if (unknownId) fail(`Unknown coding assistant "${unknownId}". Valid ids: ${known.join(', ')}.`, 2);
  const labelOf = (id) => HARNESSES.find((entry) => entry.id === id).label;
  // One assistant failing must not stop the others; the exit code still reports it.
  const forEachId = async (verb, action) => {
    for (const id of new Set(ids)) {
      try {
        await action(id);
      } catch (err) {
        console.error(`Could not ${verb} ${labelOf(id)}: ${err.message}`);
        process.exitCode = 1;
      }
    }
  };

  if (sub === 'remove') {
    await forEachId('remove', async (id) => {
      const { path, removed } = await adapters.remove(id);
      console.log(
        removed
          ? `Removed the CCode-Kit entry from ${labelOf(id)}: ${path}`
          : `${labelOf(id)}: no CCode-Kit entry to remove (${path})`,
      );
    });
    return;
  }

  const { state, keys } = await storedKeys();
  const { discoverModels } = await import('./proxy.mjs');
  let catalog;
  try {
    catalog = await discoverModels(keys);
  } catch (err) {
    fail(`Could not list the models: ${err.message}`, 1);
  }
  if (catalog.models.length === 0) {
    fail(
      'No -free models are available for the stored keys, so there is nothing to register. ' +
        'Check the plan of your CCode account.',
      1,
    );
  }
  if (catalog.failedKeyCount > 0) console.error(PARTIAL_CATALOG_WARNING);
  port = await portOrSaved(port);

  await forEachId('add', async (id) => {
    const { path, backup, changed } = await adapters.add(id, {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: state.proxyKey,
      models: catalog.models,
    });
    console.log(changed ? `Added ${labelOf(id)}: ${path}` : `${labelOf(id)} is already up to date: ${path}`);
    if (backup) console.log(`Backup of your original file: ${backup}`);
  });
}

async function main(args) {
  if (args.length === 0) {
    await start(DEFAULT_PORT);
    return;
  }

  const [command, ...rest] = args;
  switch (command) {
    case '--help':
    case '-h':
    case 'help':
      if (rest.length) fail(`Unknown option "${rest[0]}". See cckit --help.`, 2);
      console.log(HELP);
      return;
    case 'start':
      await start(parsePort(rest) ?? DEFAULT_PORT);
      return;
    case 'stop':
    case 'restart':
      if (rest.length) fail(`Usage: cckit ${command}`, 2);
      await autostart([command]);
      return;
    case 'connection':
      await connection(await portOrSaved(parsePort(rest)));
      return;
    case 'keys':
      await keys(rest);
      return;
    case 'setup':
      await setup(rest);
      return;
    case 'models':
      await models(rest);
      return;
    case 'limits':
      await limits(rest);
      return;
    case 'autostart':
      await autostart(rest);
      return;
    case 'harness':
      await harness(rest);
      return;
    default:
      fail(`Unknown command "${command}". See cckit --help.`, 2);
  }
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  // Errors that carry an exit code (CliError, an aborted prompt) are already phrased for the user.
  const deliberate = err instanceof CliError || Number.isInteger(err.exitCode);
  console.error(deliberate ? err.message : `Error: ${err.message}`);
  process.exitCode = deliberate ? err.exitCode : 1;
}
