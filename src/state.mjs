import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const FILE = 'state.json';
const LOCK = 'state.lock';
const LOCK_TIMEOUT_MS = 5000;
const LOCK_RETRY_MS = 20;

export function stateDir() {
  const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  return path.join(base, 'ccode-kit');
}

function stateFile() {
  return path.join(stateDir(), FILE);
}

async function ensureDir() {
  const dir = stateDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

function freshState() {
  return {
    version: 1,
    proxyKey: `cckit_${randomBytes(32).toString('hex')}`,
    keys: {},
  };
}

async function readState() {
  let text;
  try {
    text = await readFile(stateFile(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }

  let state;
  try {
    state = JSON.parse(text);
  } catch {
    throw new Error(`State file is not valid JSON; refusing to overwrite it: ${stateFile()}`);
  }

  const keysValid =
    state?.keys &&
    typeof state.keys === 'object' &&
    !Array.isArray(state.keys) &&
    Object.values(state.keys).every((value) => typeof value === 'string');
  if (
    state?.version !== 1 ||
    typeof state.proxyKey !== 'string' ||
    !state.proxyKey ||
    !keysValid
  ) {
    throw new Error(`State file has an unexpected shape; refusing to overwrite it: ${stateFile()}`);
  }

  return state;
}

async function saveState(state) {
  await ensureDir();
  const file = stateFile();
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await open(tmp, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmp, file);
    await chmod(file, 0o600);
  } catch (err) {
    await handle?.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// A crashed process leaves the lock behind; recover deliberately instead of racing another reclaimer.
async function withLock(fn) {
  await ensureDir();
  const lock = path.join(stateDir(), LOCK);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let handle;

  for (;;) {
    try {
      handle = await open(lock, 'wx', 0o600);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) {
        throw new Error(
          `Another cckit process holds the state lock; if no cckit process is running, remove it: ${lock}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await rm(lock, { force: true }).catch(() => {});
  }
}

export async function loadState() {
  await ensureDir();
  const existing = await readState();
  if (existing) {
    await chmod(stateFile(), 0o600).catch(() => {});
    return existing;
  }

  return withLock(async () => {
    const again = await readState();
    if (again) return again;
    const state = freshState();
    await saveState(state);
    return state;
  });
}

async function updateState(mutate) {
  return withLock(async () => {
    const state = (await readState()) ?? freshState();
    await mutate(state);
    await saveState(state);
    return state;
  });
}

export async function listKeys() {
  return Object.keys((await loadState()).keys);
}

export function validateLabel(label) {
  const name = label?.trim();
  if (!name) throw new Error('Key label is required.');
  if (/[\s\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('Key label must not contain whitespace or control characters.');
  }
  return name;
}

// Printable ASCII only: nothing else can travel in an HTTP header, and an invisible character copied
// along from a web page would otherwise look like a network failure.
export function validateSecret(secret) {
  const value = secret?.trim();
  if (!value) throw new Error('API key is empty.');
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new Error('API key must not contain whitespace, control characters or non-ASCII characters.');
  }
  return value;
}

export async function addKey(label, secret) {
  const name = validateLabel(label);
  const value = validateSecret(secret);

  await updateState((state) => {
    if (Object.hasOwn(state.keys, name)) {
      throw new Error(`Key "${name}" already exists; remove it first: cckit keys remove ${name}`);
    }
    // defineProperty so labels such as "__proto__" become own data instead of mutating the prototype.
    Object.defineProperty(state.keys, name, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  });
}

export async function removeKey(label) {
  const name = validateLabel(label);

  await updateState((state) => {
    if (!Object.hasOwn(state.keys, name)) {
      throw new Error(`No key labeled "${name}".`);
    }
    delete state.keys[name];
  });
}
