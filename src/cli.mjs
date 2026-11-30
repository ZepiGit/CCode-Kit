#!/usr/bin/env node
import { addKey, listKeys, loadState, removeKey, validateLabel } from './state.mjs';

const DEFAULT_PORT = 8467;

const HELP = `CCode-Kit

Local Chat Completions-compatible proxy for authorized CCode API keys.

Usage:
  cckit <command>                Alias: ccode-kit <command>.
  ccode-kit <command>            Both aliases run the same commands.
  cckit                          Start the proxy in the foreground (same as cckit start).
  cckit start                    Start the proxy in the foreground.
  cckit start --port <port>      Start on 127.0.0.1:<port> (default ${DEFAULT_PORT}).
  cckit connection               Print the loopback base URL and local API key.
  cckit connection --port <port> Print them for a specific port.
  cckit keys add <label> [--stdin]
                                 Store an authorized CCode API key you already hold under
                                 any label you choose (hidden prompt, or read from stdin).
  cckit keys list                List key labels (never the secrets).
  cckit keys remove <label>      Remove a stored key.
  cckit --help                   Show this help.

Install locally yourself with "npm link" or "npm install -g ."; CCode-Kit does not
install a service or edit your editor/client settings. Point a Chat Completions-compatible
client at the printed base URL and use the local key it prints.

At startup CCode-Kit refreshes the catalog of -free models. Stored key changes take effect
after a restart.

Upstream requests go out the way the CCode app sends them: the same endpoints and body
format, and the app's runtime user-agent (Bun). The CCode gateway serves -free models on
the Free plan only to that user-agent. Usage limits are not touched: the gateway enforces
them per key, and an exhausted key waits for the reset time it reports. CCode treats API
use from other tools as a paid-plan feature (its error code is plan_required); the
Acceptable Use Policy (https://ccode.si/acceptable-use, section 3) forbids getting around
plan limits and lists key revocation and account closure as possible consequences.
Using Free-plan keys through this proxy is your decision and your risk.

Keys come only from "cckit keys add". The CCode app's own stored credentials are never
read.`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function fail(message, exitCode = 1) {
  throw new CliError(message, exitCode);
}

function parsePort(args) {
  let port = DEFAULT_PORT;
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

async function readStdinSecret() {
  process.stdin.setEncoding('utf8');
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  const secret = data.trim();
  if (!secret || secret.includes('\n')) fail('stdin must contain exactly one API key.', 1);
  return secret;
}

function readHiddenSecret(label) {
  if (!process.stdin.isTTY) {
    fail('stdin is not a terminal; pass --stdin to read the key from a pipe.');
  }
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = '';
    process.stderr.write(`API key for "${label}": `);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const finish = (error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(value);
    };

    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\u0003') return finish(new CliError('Aborted.', 130));
        if (char === '\r' || char === '\n') {
          if (!value.trim()) return finish(new CliError('API key is empty.', 1));
          return finish();
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
        } else {
          value += char;
        }
      }
    };

    stdin.on('data', onData);
  });
}

async function start(port) {
  const state = await loadState();
  const keys = Object.values(state.keys);
  if (keys.length === 0) {
    fail('No CCode API keys stored. Run: cckit keys add <label>', 1);
  }

  let startProxy;
  try {
    ({ startProxy } = await import('./proxy.mjs'));
  } catch (err) {
    fail(`The proxy module is unavailable: ${err.message}`, 1);
  }

  let server;
  try {
    server = await startProxy({ keys, proxyKey: state.proxyKey, port });
  } catch (err) {
    fail(`Could not start the proxy: ${err.message}\nSee cckit --help for setup and authorized-API notes.`, 1);
  }

  console.log('CCode-Kit proxy is running.');
  console.log(`Chat Completions base URL: http://127.0.0.1:${port}/v1`);
  console.log(`Run "cckit connection --port ${port}" to print the base URL and local API key.`);
  console.log('Model discovery runs at startup; stored key changes need a restart.');
  if (server.failedKeyCount > 0) {
    console.error(
      'Warning: the model catalog is partial because one or more stored keys could not be queried. ' +
        'No key details are logged.',
    );
  }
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
    return;
  }

  fail('Usage: cckit keys <add|list|remove>. See cckit --help.', 2);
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
      await start(parsePort(rest));
      return;
    case 'connection':
      await connection(parsePort(rest));
      return;
    case 'keys':
      await keys(rest);
      return;
    default:
      fail(`Unknown command "${command}". See cckit --help.`, 2);
  }
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof CliError ? err.message : `Error: ${err.message}`);
  process.exitCode = err instanceof CliError ? err.exitCode : 1;
}
