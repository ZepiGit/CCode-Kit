import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, open, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { foreignEntry } from './harnesses/common.mjs';
import continueAdapter from './harnesses/continue.mjs';
import goose from './harnesses/goose.mjs';
import omp from './harnesses/omp.mjs';
import opencode from './harnesses/opencode.mjs';
import pi from './harnesses/pi.mjs';

const ADAPTERS = [opencode, omp, pi, continueAdapter, goose];
const NEW_FILE_MODE = 0o600;
const BACKUP_SUFFIX = '.cckit-backup';
// CCode reserves the maximum answer cost during streams; catalog-sized limits can lock the credit window.
const MAX_OUTPUT_TOKENS = 32000;
// A stand-in entry: what an adapter leaves behind after removing the kit's entry does not depend on it.
const PROBE = { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'cckit_probe', models: [{ id: 'probe' }] };

export const HARNESSES = ADAPTERS.map(({ id, label }) => ({ id, label }));

function adapterFor(id) {
  const adapter = ADAPTERS.find((candidate) => candidate.id === id);
  if (!adapter) {
    throw new Error(`Unknown coding assistant "${id}". Valid ids: ${HARNESSES.map((h) => h.id).join(', ')}.`);
  }
  return adapter;
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function reasoningFrom(value) {
  if (value === null) return { reasoning: false };
  if (!Array.isArray(value?.efforts) || value.efforts.length === 0) return {};
  const efforts = value.efforts.filter((effort) => typeof effort === 'string' && effort.length > 0);
  return efforts.length ? { reasoning: true, efforts, modes: Array.isArray(value.modes) ? value.modes : [] } : {};
}

function entryFrom({ baseUrl, apiKey, models } = {}) {
  if (typeof baseUrl !== 'string' || !/^https?:\/\/[^\s"'\\]+$/.test(baseUrl)) {
    throw new Error(`Invalid base URL ${JSON.stringify(baseUrl)}; expected one like http://127.0.0.1:8467/v1.`);
  }
  if (typeof apiKey !== 'string' || !/^[\w.~+/=-]+$/.test(apiKey)) {
    throw new Error('The local API key is missing or malformed; "cckit connection" prints the right one.');
  }
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error('There are no models to add; run "cckit models" to check which models CCode offers.');
  }
  const seen = new Set();
  const rows = [];
  for (const row of models) {
    const id = row?.id;
    if (typeof id !== 'string' || !/^[^\u0000-\u001f\u007f]+$/.test(id)) {
      throw new Error(`A model has an invalid id: ${JSON.stringify(id)}.`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      name: typeof row.display_name === 'string' && row.display_name.isWellFormed() && row.display_name.trim()
        ? row.display_name : id,
      contextWindow: count(row.context_window),
      maxOutput: Math.min(count(row.max_output_tokens) ?? MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS),
      ...reasoningFrom(row.capabilities?.reasoning),
    });
  }
  return { baseUrl, apiKey, models: rows };
}

function explain(err, file) {
  if (err.code === 'CCKIT_FOREIGN') {
    return new Error(
      `Not changing ${file}: it already has ${err.message} that was not created by CCode-Kit. ` +
        'Rename or remove that entry yourself, then try again.',
    );
  }
  if (err.code === 'CCKIT_UNSAFE') {
    return new Error(`Not changing ${file}: ${err.message}. Edit the file by hand, then try again.`);
  }
  return err;
}

// Runs an adapter step and turns its refusals into messages that name the file.
function attempt(file, step) {
  try {
    return step();
  } catch (err) {
    throw explain(err, file);
  }
}

async function exists(file) {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function modeOf(file) {
  return (await stat(file)).mode & 0o777;
}

async function readText(file) {
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw new Error(`Not changing ${file}: it is not UTF-8 text. Edit the file by hand, then try again.`);
  }
  return text;
}

// Replaces the file in one step; a symlinked config keeps its link and the target gets the new content.
async function writeAtomic(file, text, mode) {
  const target = await realpath(file).catch(() => file);
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(tmp, 'wx', mode);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (err) {
    await handle?.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

const isBlank = (text) => text.trim() === '';

// An empty existing file gets the same content as a new one; it still counts as the user's file.
function withEntry(adapter, text, entry) {
  return isBlank(text) ? adapter.create(entry) : adapter.upsert(text, entry);
}

function skeleton(adapter) {
  return adapter.strip(adapter.create(PROBE));
}

// True when removing the kit's entry from `original` again gives `stripped`: the file then differs from
// the backup only inside the kit's entry, and the backup bytes can be restored exactly.
function restores(adapter, original, stripped) {
  try {
    return (
      (isBlank(original) || adapter.inspect(original).state === 'absent') &&
      adapter.strip(withEntry(adapter, original, PROBE), original) === stripped
    );
  } catch {
    return false;
  }
}

export function createHarnesses(overrides = {}) {
  const platform = overrides.platform ?? process.platform;
  const env = overrides.env ?? process.env;
  const windows = platform === 'win32';

  const getEnv = (name) => {
    let value = env[name];
    if (value === undefined && windows) {
      const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
      value = key === undefined ? undefined : env[key];
    }
    return value || undefined;
  };

  const home = overrides.home ?? getEnv(windows ? 'USERPROFILE' : 'HOME') ?? homedir();

  async function onPath(name) {
    const dirs = (getEnv('PATH') ?? '')
      .split(windows ? ';' : ':')
      .map((dir) => dir.replace(/^"(.*)"$/, '$1'))
      .filter((dir) => dir && path.isAbsolute(dir));
    const pathext = (getEnv('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const extensions = windows ? [...new Set(pathext.flatMap((ext) => [ext, ext.toLowerCase()]))] : [''];
    for (const dir of dirs) {
      for (const ext of extensions) {
        const file = path.join(dir, name + ext);
        try {
          if (!(await stat(file)).isFile()) continue;
          if (!windows) await access(file, constants.X_OK);
          return true;
        } catch {
          // Not here, or not executable: keep looking.
        }
      }
    }
    return false;
  }

  const ctx = {
    home,
    platform,
    env: getEnv,
    exists,
    onPath,
    configHome: () => getEnv('XDG_CONFIG_HOME') ?? path.join(home, '.config'),
    expand: (dir) => path.resolve(dir === '~' || /^~[\\/]/.test(dir) ? path.join(home, dir.slice(1)) : dir),
  };

  // Left behind, the directories created for a config file the kit has now deleted would make the
  // assistant look installed. Only empty ones below the home directory go.
  async function pruneEmptyDirs(dir) {
    const root = path.resolve(home);
    const stops = new Set([root, path.resolve(ctx.configHome())]);
    for (let current = path.resolve(dir); current.startsWith(root + path.sep) && !stops.has(current); ) {
      try {
        await rmdir(current);
      } catch {
        return;
      }
      current = path.dirname(current);
    }
  }

  // A file that holds nothing but what the kit created needs no backup.
  async function keepBackup(adapter, file, original) {
    const backup = file + BACKUP_SUFFIX;
    if (await exists(backup)) return backup;
    const kitOnly =
      !isBlank(original) && adapter.inspect(original).state === 'owned' && adapter.strip(original) === skeleton(adapter);
    if (kitOnly) return undefined;
    const mode = await modeOf(file);
    await writeFile(backup, original, { flag: 'wx', mode });
    await chmod(backup, mode);
    return backup;
  }

  return {
    async list() {
      const entries = await Promise.all(
        ADAPTERS.map(async (adapter) => {
          const file = await adapter.locate(ctx);
          const [detected, text] = await Promise.all([adapter.detect(ctx, file), readText(file).catch(() => null)]);
          let configured = false;
          if (text) {
            try {
              configured = adapter.inspect(text).state === 'owned';
            } catch {
              // A file the kit cannot read holds no entry of its own.
            }
          }
          return { id: adapter.id, label: adapter.label, detected, configured, path: file, present: await exists(file) };
        }),
      );
      // OMP and pi both follow PI_CODING_AGENT_DIR. When two assistants resolve to one folder, the folder alone
      // does not say whose it is: only the one whose own file is there counts as detected.
      const folders = entries.map((entry) => path.dirname(entry.path));
      return entries.map(({ present, ...entry }, index) =>
        folders.indexOf(folders[index]) === folders.lastIndexOf(folders[index]) ? entry : { ...entry, detected: entry.detected && present },
      );
    },

    async add(id, input) {
      const adapter = adapterFor(id);
      const entry = entryFrom(input);
      const file = await adapter.locate(ctx);
      const original = await readText(file);
      if (original === null) {
        await adapter.beforeCreate?.(ctx, file);
        await writeAtomic(file, adapter.create(entry), NEW_FILE_MODE);
        return { path: file, changed: true };
      }
      const next = attempt(file, () => withEntry(adapter, original, entry));
      if (next === original) return { path: file, changed: false };
      const backup = await keepBackup(adapter, file, original);
      await writeAtomic(file, next, await modeOf(file));
      return backup ? { path: file, backup, changed: true } : { path: file, changed: true };
    },

    async remove(id) {
      const adapter = adapterFor(id);
      const file = await adapter.locate(ctx);
      const current = await readText(file);
      if (current === null) return { path: file, removed: false };
      const { state, what } = attempt(file, () => adapter.inspect(current));
      if (state === 'foreign') throw explain(foreignEntry(what), file);
      if (state === 'absent') return { path: file, removed: false };

      const backup = file + BACKUP_SUFFIX;
      const original = await readText(backup).catch(() => null);
      const stripped = attempt(file, () => adapter.strip(current, original));
      if (original !== null && restores(adapter, original, stripped)) {
        await writeAtomic(file, original, await modeOf(file));
        await rm(backup, { force: true });
      } else if (original === null && stripped === skeleton(adapter)) {
        await rm(file);
        await pruneEmptyDirs(path.dirname(file));
      } else {
        await writeAtomic(file, stripped, await modeOf(file));
      }
      return { path: file, removed: true };
    },
  };
}
