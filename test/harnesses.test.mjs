import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HARNESSES, createHarnesses } from '../src/harnesses.mjs';
import { parseJsonc } from '../src/harnesses/jsonc.mjs';

const KEY = `cckit_${'ab'.repeat(32)}`;
const BASE = 'http://127.0.0.1:8467/v1';
const modelRow = (id, displayName, reasoning, extra = {}) => ({
  id,
  object: 'model',
  created: 1791222860,
  owned_by: 'gateway',
  ...(displayName === undefined ? {} : { display_name: displayName }),
  description: null,
  pricing: {
    unit: 'credits per 1M tokens', input: 0.15, output: 0.5, reasoning: 0.5,
    cache_read: 0.03, cache_write: null, long_context: null,
  },
  ...(reasoning === undefined ? {} : { capabilities: { reasoning } }),
  free: true,
  ...extra,
});
const MODELS = [
  modelRow('glm-5.3-flash-free', 'GLM 5.3 Flash Free', null, { context_window: 1048576, max_output_tokens: 131072 }),
  modelRow('glm-5.3-free', 'GLM 5.3 Free', { modes: ['none', 'effort'], efforts: ['low', 'max'], default: null }, { context_window: 200000 }),
  modelRow('deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash Free', {
    modes: ['none', 'effort'], efforts: ['low', 'high', 'xhigh', 'max'], default: null,
  }),
  modelRow('bare-free'),
];
const NEXT_MODELS = [modelRow('nexus-2-free', '', undefined, { context_window: 262144, max_output_tokens: 16384 })];
const input = (models = MODELS) => ({ baseUrl: BASE, apiKey: KEY, models });

async function tempHome(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'ccode-kit-harness-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function harnesses(home, env = {}) {
  return createHarnesses({ home, env: { PATH: '', ...env }, platform: 'linux' });
}

async function put(file, text, mode = 0o644) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  await chmod(file, mode);
}

const exists = (file) => stat(file).then(() => true, () => false);
// Windows has no POSIX permission bits to compare.
const assertMode = async (file, mode, message) => {
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, mode, message);
};
const crlf = (text) => text.replace(/\n/g, '\r\n');

// The original bytes must survive around one inserted span; returns that span.
function insertion(before, after) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  assert.equal(start + end, before.length, 'bytes outside the kit entry changed');
  return after.slice(start, after.length - end);
}

const FILES = {
  opencode: (home) => path.join(home, '.config', 'opencode', 'opencode.json'),
  omp: (home) => path.join(home, '.omp', 'agent', 'models.yml'),
  pi: (home) => path.join(home, '.pi', 'agent', 'models.json'),
  continue: (home) => path.join(home, '.continue', 'config.yaml'),
  goose: (home) => path.join(home, '.config', 'goose', 'custom_providers', 'ccode-kit.json'),
};

const EXISTING = {
  opencode: `{
  // personal settings
  "$schema": "https://opencode.ai/config.json",
  "model": "mine/m",
  "provider": {
    "mine": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://127.0.0.1:9/v1" },
      "models": { "m": {} },
    },
  },
}
`,
  omp: `# Models I added by hand
providers:
  mine:
    baseUrl: http://127.0.0.1:9/v1
    api: openai-completions
    apiKey: x # inline comment
    models:
      - id: mine-model

# icons
providerIcons:
  mine: cpu
`,
  pi: `{
  // my providers
  "providers": {
    "mine": {
      "baseUrl": "http://127.0.0.1:9/v1",
      "api": "openai-completions",
      "apiKey": "x",
      "models": [{ "id": "mine-model" }]
    }
  }
}
`,
  continue: `name: My Config
version: 1.0.0
schema: v1
models:
  - name: GPT-4o
    provider: openai
    model: gpt-4o
    roles:
      - chat
  # - name: old model
rules:
  - Give concise responses
`,
};

const FOREIGN = {
  opencode: `{
  "provider": {
    "ccode-kit": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "My own",
      "options": { "baseURL": "http://127.0.0.1:9/v1" },
      "models": { "m": {} }
    }
  }
}
`,
  omp: `providers:
  ccode-kit:
    baseUrl: http://127.0.0.1:9/v1
    api: openai-completions
    apiKey: x
    models:
      - id: m
`,
  pi: `{ "providers": { "ccode-kit": { "baseUrl": "http://127.0.0.1:9/v1", "api": "openai-completions", "apiKey": "x", "models": [{ "id": "m" }] } } }
`,
  continue: `name: c
version: 1.0.0
schema: v1
models:
  - name: glm-5.3-flash-free (CCode-Kit)
    provider: openai
    model: glm-5.3-flash-free
`,
  goose: `{"name":"ccode-kit","engine":"openai","display_name":"Mine","base_url":"http://127.0.0.1:9/v1/chat/completions","models":[{"name":"m"}]}
`,
};

const LEGACY_OPENCODE_ENTRY = {
  npm: '@ai-sdk/openai-compatible',
  name: 'CCode-Kit (local proxy)',
  options: { baseURL: BASE, apiKey: KEY },
  models: {
    'glm-5.3-flash-free': {
      name: 'glm-5.3-flash-free',
      tool_call: true,
      limit: { context: 131072, output: 8192 },
      modalities: { input: ['text'], output: ['text'] },
    },
    'vision-x-free': {
      name: 'vision-x-free',
      tool_call: false,
      modalities: { input: ['text', 'image'], output: ['text'] },
    },
    'bare-free': { name: 'bare-free' },
  },
};

const LEGACY_PI_ENTRY = {
  'x-ccode-kit': 'managed by cckit; changes inside this entry are overwritten',
  name: 'CCode-Kit (local proxy)',
  baseUrl: BASE,
  api: 'openai-completions',
  apiKey: KEY,
  models: [
    { id: 'glm-5.3-flash-free', name: 'glm-5.3-flash-free', input: ['text'], contextWindow: 131072, maxTokens: 8192 },
    { id: 'vision-x-free', name: 'vision-x-free', input: ['text', 'image'], contextWindow: 200000 },
    { id: 'bare-free', name: 'bare-free' },
  ],
};

const LEGACY_OMP_FILE = `providers:
  # >>> ccode-kit: managed by cckit, edits inside this block are overwritten
  ccode-kit:
    name: "CCode-Kit (local proxy)"
    baseUrl: "${BASE}"
    api: openai-completions
    apiKey: "${KEY}"
    auth: apiKey
    models:
      - id: "glm-5.3-flash-free"
        name: "glm-5.3-flash-free"
        input:
          - text
        contextWindow: 131072
        maxTokens: 8192
        supportsTools: true
      - id: "vision-x-free"
        name: "vision-x-free"
        input:
          - text
          - image
        contextWindow: 200000
        supportsTools: false
      - id: "bare-free"
        name: "bare-free"
  # <<< ccode-kit
`;

const LEGACY_CONTINUE_FILE = `name: Main Config
version: 1.0.0
schema: v1
models:
  # >>> ccode-kit: managed by cckit, edits inside this block are overwritten
  - name: "glm-5.3-flash-free (CCode-Kit)"
    provider: openai
    model: "glm-5.3-flash-free"
    apiBase: "${BASE}"
    apiKey: "${KEY}"
    useResponsesApi: false
    capabilities:
      - tool_use
    defaultCompletionOptions:
      contextLength: 131072
      maxTokens: 8192
  - name: "vision-x-free (CCode-Kit)"
    provider: openai
    model: "vision-x-free"
    apiBase: "${BASE}"
    apiKey: "${KEY}"
    useResponsesApi: false
    capabilities:
      - image_input
    defaultCompletionOptions:
      contextLength: 200000
  - name: "bare-free (CCode-Kit)"
    provider: openai
    model: "bare-free"
    apiBase: "${BASE}"
    apiKey: "${KEY}"
    useResponsesApi: false
  # <<< ccode-kit
`;

const LEGACY_GOOSE_FILE = {
  name: 'ccode-kit',
  engine: 'openai',
  display_name: 'CCode-Kit (local proxy)',
  description: 'CCode -free models through the local CCode-Kit proxy',
  base_url: `${BASE}/chat/completions`,
  models: [
    { name: 'glm-5.3-flash-free', context_limit: 131072, supports_vision: false },
    { name: 'vision-x-free', context_limit: 200000, supports_vision: true },
    { name: 'bare-free' },
  ],
  headers: { Authorization: `Bearer ${KEY}` },
  supports_streaming: true,
  requires_auth: false,
  dynamic_models: false,
  'x-ccode-kit': 'managed by cckit; changes inside this entry are overwritten',
};

const OPENCODE_ENTRY = {
  npm: '@ai-sdk/openai-compatible',
  name: 'CCode-Kit (local proxy)',
  options: { baseURL: BASE, apiKey: KEY },
  models: {
    'glm-5.3-flash-free': {
      name: 'GLM 5.3 Flash Free', reasoning: false, limit: { context: 1048576, output: 32000 },
    },
    'glm-5.3-free': {
      name: 'GLM 5.3 Free', reasoning: true,
      variants: { low: { reasoningEffort: 'low' }, max: { reasoningEffort: 'max' } },
      limit: { context: 200000, output: 32000 },
    },
    'deepseek-v4.1-flash-free': {
      name: 'DeepSeek V4.1 Flash Free', reasoning: true,
      variants: {
        low: { reasoningEffort: 'low' }, high: { reasoningEffort: 'high' },
        xhigh: { reasoningEffort: 'xhigh' }, max: { reasoningEffort: 'max' },
      },
    },
    'bare-free': { name: 'bare-free' },
  },
};

const PI_ENTRY = {
  'x-ccode-kit': 'managed by cckit; changes inside this entry are overwritten',
  name: 'CCode-Kit (local proxy)',
  baseUrl: BASE,
  api: 'openai-completions',
  apiKey: KEY,
  models: [
    { id: 'glm-5.3-flash-free', name: 'GLM 5.3 Flash Free', reasoning: false, contextWindow: 1048576, maxTokens: 32000 },
    {
      id: 'glm-5.3-free', name: 'GLM 5.3 Free', reasoning: true,
      thinkingLevelMap: { off: 'none', minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: 'max' },
      compat: { supportsReasoningEffort: true }, contextWindow: 200000, maxTokens: 32000,
    },
    {
      id: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free', reasoning: true,
      thinkingLevelMap: { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: 'xhigh', max: 'max' },
      compat: { supportsReasoningEffort: true }, maxTokens: 32000,
    },
    { id: 'bare-free', name: 'bare-free', maxTokens: 32000 },
  ],
};

const OMP_FILE = `providers:
  # >>> ccode-kit: managed by cckit, edits inside this block are overwritten
  ccode-kit:
    name: "CCode-Kit (local proxy)"
    baseUrl: "${BASE}"
    api: openai-completions
    apiKey: "${KEY}"
    auth: apiKey
    models:
      - id: "glm-5.3-flash-free"
        name: "GLM 5.3 Flash Free"
        reasoning: false
        contextWindow: 1048576
        maxTokens: 32000
      - id: "glm-5.3-free"
        name: "GLM 5.3 Free"
        reasoning: true
        thinking:
          mode: effort
          efforts: ["low","max"]
          requiresEffort: true
        compat:
          supportsReasoningEffort: true
        contextWindow: 200000
        maxTokens: 32000
      - id: "deepseek-v4.1-flash-free"
        name: "DeepSeek V4.1 Flash Free"
        reasoning: true
        thinking:
          mode: effort
          efforts: ["low","high","xhigh","max"]
          requiresEffort: true
        compat:
          supportsReasoningEffort: true
        maxTokens: 32000
      - id: "bare-free"
        name: "bare-free"
        maxTokens: 32000
  # <<< ccode-kit
`;

const CONTINUE_FILE = `name: Main Config
version: 1.0.0
schema: v1
models:
  # >>> ccode-kit: managed by cckit, edits inside this block are overwritten
  - name: "glm-5.3-flash-free (CCode-Kit)"
    provider: openai
    model: "glm-5.3-flash-free"
    apiBase: "${BASE}"
    apiKey: "${KEY}"
    useResponsesApi: false
    defaultCompletionOptions:
      contextLength: 1048576
      maxTokens: 32000
  - name: "glm-5.3-free (CCode-Kit)"
    provider: openai
    model: "glm-5.3-free"
    apiBase: "${BASE}"
    apiKey: "${KEY}"
    useResponsesApi: false
    defaultCompletionOptions:
      contextLength: 200000
      maxTokens: 32000
  - name: "deepseek-v4.1-flash-free (CCode-Kit)"
    provider: openai
    model: "deepseek-v4.1-flash-free"
    apiBase: "${BASE}"
    apiKey: "${KEY}"
    useResponsesApi: false
    defaultCompletionOptions:
      maxTokens: 32000
  - name: "bare-free (CCode-Kit)"
    provider: openai
    model: "bare-free"
    apiBase: "${BASE}"
    apiKey: "${KEY}"
    useResponsesApi: false
    defaultCompletionOptions:
      maxTokens: 32000
  # <<< ccode-kit
`;

const GOOSE_FILE = {
  name: 'ccode-kit',
  engine: 'openai',
  display_name: 'CCode-Kit (local proxy)',
  description: 'CCode -free models through the local CCode-Kit proxy',
  base_url: `${BASE}/chat/completions`,
  models: [
    { name: 'glm-5.3-flash-free', request_params: { max_tokens: 32000 }, context_limit: 1048576, reasoning: false },
    { name: 'glm-5.3-free', request_params: { max_tokens: 32000 }, context_limit: 200000, reasoning: true },
    { name: 'deepseek-v4.1-flash-free', request_params: { max_tokens: 32000 }, reasoning: true },
    { name: 'bare-free', request_params: { max_tokens: 32000 } },
  ],
  headers: { Authorization: `Bearer ${KEY}` },
  supports_streaming: true,
  requires_auth: false,
  dynamic_models: false,
  'x-ccode-kit': 'managed by cckit; changes inside this entry are overwritten',
};

test('fresh configs hold exactly the verified provider entry, the local key and mode 0600', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  for (const { id } of HARNESSES) {
    const result = await kit.add(id, input());
    assert.deepEqual(result, { path: FILES[id](home), changed: true }, id);
    await assertMode(result.path, 0o600, id);
    const text = await readFile(result.path, 'utf8');
    assert.ok(text.includes(KEY), id);
    if (id === 'opencode') assert.deepEqual(JSON.parse(text), { provider: { 'ccode-kit': OPENCODE_ENTRY } });
    if (id === 'omp') assert.equal(text, OMP_FILE);
    if (id === 'pi') {
      assert.deepEqual(JSON.parse(text), {
        $schema: 'https://pi.dev/schemas/models.schema.json',
        providers: { 'ccode-kit': PI_ENTRY },
      });
    }
    if (id === 'continue') assert.equal(text, CONTINUE_FILE);
    if (id === 'goose') assert.deepEqual(JSON.parse(text), GOOSE_FILE);

    const again = await kit.add(id, input());
    assert.deepEqual(again, { path: result.path, changed: false }, id);
    assert.equal(await readFile(result.path, 'utf8'), text, id);
  }
  const listed = await kit.list();
  assert.deepEqual(
    listed.map(({ id, configured }) => [id, configured]),
    HARNESSES.map(({ id }) => [id, true]),
  );
});

test('output limits cap credit reservations without shrinking context windows', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const models = [
    modelRow('above-free', 'Above', null, { context_window: 1048576, max_output_tokens: 943718 }),
    modelRow('below-free', 'Below', null, { context_window: 1048576, max_output_tokens: 8192 }),
    modelRow('missing-free', 'Missing', null, { context_window: 1048576 }),
  ];
  for (const { id } of HARNESSES) {
    const { path: file } = await kit.add(id, input(models));
    const text = await readFile(file, 'utf8');
    if (id === 'opencode') {
      assert.deepEqual(Object.values(JSON.parse(text).provider['ccode-kit'].models).map((m) => m.limit), [
        { context: 1048576, output: 32000 }, { context: 1048576, output: 8192 }, { context: 1048576, output: 32000 },
      ]);
    } else if (id === 'pi') {
      const entries = JSON.parse(text).providers['ccode-kit'].models;
      assert.deepEqual(entries.map((m) => m.maxTokens), [32000, 8192, 32000]);
      assert.deepEqual(entries.map((m) => m.contextWindow), [1048576, 1048576, 1048576]);
    } else if (id === 'goose') {
      const entries = JSON.parse(text).models;
      assert.deepEqual(entries.map((m) => m.request_params.max_tokens), [32000, 8192, 32000]);
      assert.deepEqual(entries.map((m) => m.context_limit), [1048576, 1048576, 1048576]);
    } else {
      assert.deepEqual([...text.matchAll(/maxTokens: (\d+)/g)].map((match) => Number(match[1])), [32000, 8192, 32000]);
      const contextKey = id === 'omp' ? 'contextWindow' : 'contextLength';
      assert.deepEqual([...text.matchAll(new RegExp(`${contextKey}: (\\d+)`, 'g'))].map((match) => Number(match[1])), [1048576, 1048576, 1048576]);
    }
  }
});

test('pi offers reasoning off only when the catalog advertises mode none', async (t) => {
  const home = await tempHome(t);
  const models = [
    modelRow('off-free', 'Off', { modes: ['none', 'effort'], efforts: ['low', 'max'] }),
    modelRow('on-free', 'On', { modes: ['effort'], efforts: ['low', 'max'] }),
    modelRow('unknown-modes-free', 'Unknown modes', { efforts: ['low', 'max'] }),
  ];
  const { path: file } = await harnesses(home).add('pi', input(models));
  const entries = JSON.parse(await readFile(file, 'utf8')).providers['ccode-kit'].models;
  assert.deepEqual(entries.map((m) => m.thinkingLevelMap.off), ['none', null, null]);
  for (const entry of entries) {
    assert.equal(entry.thinkingLevelMap.low, 'low');
    assert.equal(entry.thinkingLevelMap.max, 'max');
  }
});

test('malformed display names fall back to ids while valid surrogate pairs survive', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const models = [
    modelRow('high-surrogate-free', JSON.parse('"\\ud800broken"')),
    modelRow('low-surrogate-free', JSON.parse('"broken\\udfff"')),
    modelRow('valid-free', 'Valid \ud83d\ude80'),
  ];
  for (const id of ['omp', 'opencode', 'pi']) {
    const { path: file } = await kit.add(id, input(models));
    const text = await readFile(file, 'utf8');
    if (id === 'omp') {
      assert.match(text, /name: "high-surrogate-free"/);
      assert.match(text, /name: "low-surrogate-free"/);
      assert.ok(text.includes('name: "Valid \ud83d\ude80"'));
      assert.doesNotMatch(text, /broken/);
    } else {
      const entries = id === 'pi' ? JSON.parse(text).providers['ccode-kit'].models
        : Object.values(JSON.parse(text).provider['ccode-kit'].models);
      assert.deepEqual(entries.map((m) => m.name), ['high-surrogate-free', 'low-surrogate-free', 'Valid \ud83d\ude80']);
    }
  }
});

for (const eol of ['\n', '\r\n']) {
  test(`existing ${eol === '\n' ? 'LF' : 'CRLF'} configs keep every other byte, back up once and round-trip`, async (t) => {
    const home = await tempHome(t);
    const kit = harnesses(home);
    for (const id of Object.keys(EXISTING)) {
      const file = FILES[id](home);
      const original = eol === '\n' ? EXISTING[id] : crlf(EXISTING[id]);
      await put(file, original, 0o644);

      const added = await kit.add(id, input());
      assert.deepEqual(added, { path: file, backup: `${file}.cckit-backup`, changed: true }, id);
      const first = await readFile(file, 'utf8');
      const inserted = insertion(original, first);
      assert.ok(inserted.includes(KEY), id);
      assert.ok(inserted.includes('glm-5.3-flash-free'), id);
      if (eol === '\r\n') assert.doesNotMatch(inserted, /(?<!\r)\n/, `${id} inserted bare LF`);
      await assertMode(file, 0o644, id);
      assert.equal(await readFile(added.backup, 'utf8'), original, id);

      assert.deepEqual(await kit.add(id, input()), { path: file, changed: false }, id);
      assert.equal(await readFile(file, 'utf8'), first, id);

      const updated = await kit.add(id, input(NEXT_MODELS));
      assert.equal(updated.changed, true, id);
      const second = await readFile(file, 'utf8');
      const replaced = insertion(original, second);
      assert.ok(replaced.includes('nexus-2-free') && !replaced.includes('glm-5.3-flash-free'), id);
      assert.equal(await readFile(added.backup, 'utf8'), original, `${id} backup was rewritten`);

      assert.equal((await kit.list()).find((h) => h.id === id).configured, true, id);
      assert.deepEqual(await kit.remove(id), { path: file, removed: true }, id);
      assert.equal(await readFile(file, 'utf8'), original, id);
      assert.equal(await exists(added.backup), false, id);
      assert.equal((await kit.list()).find((h) => h.id === id).configured, false, id);
    }
  });
}

test('previous adapter entries refresh in place and remove restores the pre-kit bytes', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const legacy = {
    opencode: EXISTING.opencode.replace('    "mine": {', `    "ccode-kit": ${JSON.stringify(LEGACY_OPENCODE_ENTRY)},\n    "mine": {`),
    pi: EXISTING.pi.replace('    "mine": {', `    "ccode-kit": ${JSON.stringify(LEGACY_PI_ENTRY)},\n    "mine": {`),
    omp: EXISTING.omp.replace('providers:\n', LEGACY_OMP_FILE),
    continue: EXISTING.continue.replace('models:\n', LEGACY_CONTINUE_FILE.slice(LEGACY_CONTINUE_FILE.indexOf('models:\n'))),
    goose: JSON.stringify(LEGACY_GOOSE_FILE, null, 2) + '\n',
  };
  for (const { id } of HARNESSES) {
    const file = FILES[id](home);
    const original = EXISTING[id] ?? ' \n';
    await put(file, legacy[id], 0o640);
    await put(file + '.cckit-backup', original, 0o640);
    assert.equal((await kit.list()).find((h) => h.id === id).configured, true, id);
    assert.equal((await kit.add(id, input())).changed, true, id);
    const updated = await readFile(file, 'utf8');
    assert.notEqual(updated, legacy[id], id);
    if (id !== 'goose') insertion(original, updated);
    if (id === 'opencode') assert.deepEqual(parseJsonc(updated).value.provider['ccode-kit'], OPENCODE_ENTRY);
    if (id === 'pi') assert.deepEqual(parseJsonc(updated).value.providers['ccode-kit'], PI_ENTRY);
    if (id === 'omp') assert.ok(updated.includes(OMP_FILE.slice(OMP_FILE.indexOf('  # >>>'))));
    if (id === 'continue') assert.ok(updated.includes(CONTINUE_FILE.slice(CONTINUE_FILE.indexOf('  # >>>'))));
    if (id === 'goose') assert.deepEqual(JSON.parse(updated), GOOSE_FILE);
    assert.equal((await kit.add(id, input())).changed, false, id);
    await assertMode(file, 0o640, id);
    assert.equal(await readFile(file + '.cckit-backup', 'utf8'), original, id);
    await kit.remove(id);
    assert.equal(await readFile(file, 'utf8'), original, id);
    assert.equal(await exists(file + '.cckit-backup'), false, id);
  }
});

test('a same-id entry the kit did not write is refused and left untouched', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const lookalike = {
    provider: { 'ccode-kit': { ...OPENCODE_ENTRY, options: { baseURL: BASE, apiKey: '{env:MY_KEY}' } } },
  };
  const cases = [
    ...Object.entries(FOREIGN),
    ['opencode', '{\n  "providers": {\n    "ccode-kit": { "models": { "m": {} } }\n  }\n}\n'],
    ['opencode', `${JSON.stringify(lookalike, null, 2)}\n`],
  ];
  for (const [id, text] of cases) {
    const file = FILES[id](home);
    await put(file, text);
    await assert.rejects(kit.add(id, input()), /not created by CCode-Kit/, id);
    await assert.rejects(kit.remove(id), /not created by CCode-Kit/, id);
    assert.equal(await readFile(file, 'utf8'), text, id);
    assert.equal(await exists(`${file}.cckit-backup`), false, id);
    assert.equal((await kit.list()).find((h) => h.id === id).configured, false, id);
    await rm(file);
  }
});

test('removing the entry from a file the kit created deletes the file and the empty folders it made', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  for (const { id } of HARNESSES) {
    const { path: file } = await kit.add(id, input());
    assert.equal(await kit.add(id, input(NEXT_MODELS)).then((r) => r.backup), undefined, id);
    assert.deepEqual(await kit.remove(id), { path: file, removed: true }, id);
    assert.equal(await exists(file), false, id);
    assert.deepEqual(await kit.remove(id), { path: file, removed: false }, id);
  }
  for (const entry of await kit.list()) assert.equal(entry.detected, false, entry.id);
  assert.equal(await exists(path.join(home, '.config')), true);
});

test('remove leaves a config without a kit entry alone', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  for (const id of Object.keys(EXISTING)) {
    const file = FILES[id](home);
    await put(file, EXISTING[id]);
    assert.deepEqual(await kit.remove(id), { path: file, removed: false }, id);
    assert.equal(await readFile(file, 'utf8'), EXISTING[id], id);
  }
});

test('empty inline collections are opened for the kit and restored on remove', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const cases = {
    omp: 'providers: {}\nproviderIcons: {}\n',
    continue: 'name: Main Config\nversion: 1.0.0\nschema: v1\nmodels: []\n',
  };
  for (const [id, original] of Object.entries(cases)) {
    const file = FILES[id](home);
    await put(file, original);
    await kit.add(id, input());
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /^(providers|models): (\{\}|\[\])$/m, id);
    assert.equal((await kit.list()).find((h) => h.id === id).configured, true, id);
    await kit.remove(id);
    assert.equal(await readFile(file, 'utf8'), original, id);
  }
});

test('after other edits, remove takes out only the kit entry and keeps the collection valid', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const ompFile = FILES.omp(home);
  await put(ompFile, 'providerIcons: {}\n');
  await kit.add('omp', input());
  await writeFile(ompFile, `# edited later\n${await readFile(ompFile, 'utf8')}`);
  await kit.remove('omp');
  assert.equal(await readFile(ompFile, 'utf8'), '# edited later\nproviderIcons: {}\nproviders: {}\n');

  const openCodeFile = FILES.opencode(home);
  await put(openCodeFile, '{\n  "model": "mine/m"\n}\n');
  await kit.add('opencode', input());
  await writeFile(openCodeFile, (await readFile(openCodeFile, 'utf8')).replace('mine/m', 'ccode-kit/bare-free'));
  await kit.remove('opencode');
  assert.equal(await readFile(openCodeFile, 'utf8'), '{\n  "model": "ccode-kit/bare-free"\n}\n');

  const piFile = FILES.pi(home);
  const piOriginal = '{\n  "providers": {\n    "mine": { "baseUrl": "http://127.0.0.1:9/v1" }\n  }\n}\n';
  await put(piFile, piOriginal);
  await kit.add('pi', input());
  const edited = (await readFile(piFile, 'utf8')).replace('"mine"', '"renamed"');
  await writeFile(piFile, edited);
  await kit.remove('pi');
  assert.equal(await readFile(piFile, 'utf8'), piOriginal.replace('"mine"', '"renamed"'));

  await rm(`${piFile}.cckit-backup`);
  await writeFile(piFile, piOriginal);
  await kit.add('pi', input());
  const noted = (await readFile(piFile, 'utf8')).replace('/v1" },\n', '/v1" }, // keep my note\n');
  assert.notEqual(noted, await readFile(piFile, 'utf8'));
  await writeFile(piFile, noted);
  await kit.remove('pi');
  assert.equal(await readFile(piFile, 'utf8'), piOriginal.replace('/v1" }\n', '/v1" } // keep my note\n'));
});

test('a Continue list written without indentation is extended in the same style', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const file = FILES.continue(home);
  const original = 'name: c\nversion: 1.0.0\nschema: v1\nmodels:\n- name: mine\n  provider: openai\n  model: m\nrules:\n- Be brief\n';
  await put(file, original);
  await kit.add('continue', input([{ id: 'bare-free' }]));
  assert.equal(
    insertion(original, await readFile(file, 'utf8')),
    [
      '# >>> ccode-kit: managed by cckit, edits inside this block are overwritten',
      '- name: "bare-free (CCode-Kit)"',
      '  provider: openai',
      '  model: "bare-free"',
      `  apiBase: "${BASE}"`,
      `  apiKey: "${KEY}"`,
      '  useResponsesApi: false',
      '  defaultCompletionOptions:',
      '    maxTokens: 32000',
      '# <<< ccode-kit',
      '',
    ].join('\n'),
  );
  await kit.remove('continue');
  assert.equal(await readFile(file, 'utf8'), original);
});

test('text inside a Continue block scalar is not read as YAML syntax', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const file = FILES.continue(home);
  const original =
    'name: c\nversion: 1.0.0\nschema: v1\nmodels:\n  - name: mine\n    provider: openai\n' +
    '    chatOptions:\n      baseSystemMessage: |\n        &not an anchor\n        { not a flow map }\n';
  await put(file, original);
  assert.equal((await kit.add('continue', input())).changed, true);
  await kit.remove('continue');
  assert.equal(await readFile(file, 'utf8'), original);
});

test('a block scalar that ends in "#" lines keeps them: the kit entry goes after the text', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const cases = [
    [
      'continue',
      'name: c\nversion: 1.0.0\nschema: v1\nmodels:\n  - name: mine\n    provider: openai\n' +
        '    chatOptions:\n      baseSystemMessage: |\n        Be brief.\n        # Rules\n        #no-emoji\n',
    ],
    ['omp', 'providers:\n  mine:\n    baseUrl: http://localhost:1/v1\n    note: |\n      first line\n      # last line\n'],
  ];
  for (const [id, text] of cases) {
    for (const tail of ['', '\n# before the next key\ncontext:\n  - provider: code\n']) {
      const original = text + tail;
      await put(FILES[id](home), original);
      await kit.add(id, input());
      const edited = await readFile(FILES[id](home), 'utf8');
      const [before] = edited.split(/^ *# >>> ccode-kit/m);
      assert.equal(before, text, `${id}: the user's text block is whole before the kit's entry`);
      await kit.remove(id);
      assert.equal(await readFile(FILES[id](home), 'utf8'), original);
    }
  }
});

test('OMP and pi in one PI_CODING_AGENT_DIR folder: only the assistant whose own file is there is detected', async (t) => {
  const home = await tempHome(t);
  const shared = path.join(home, 'agent');
  await mkdir(shared, { recursive: true });
  const detected = async () =>
    Object.fromEntries((await harnesses(home, { PI_CODING_AGENT_DIR: shared }).list()).filter((h) => ['omp', 'pi'].includes(h.id)).map((h) => [h.id, h.detected]));

  assert.deepEqual(await detected(), { omp: false, pi: false }, 'the folder alone does not say whose it is');
  await put(path.join(shared, 'models.yml'), 'providers: {}\n');
  assert.deepEqual(await detected(), { omp: true, pi: false });
  await rm(path.join(shared, 'models.yml'));
  await put(path.join(shared, 'models.json'), '{ "providers": {} }\n');
  assert.deepEqual(await detected(), { omp: false, pi: true });
  assert.deepEqual(Object.keys((await harnesses(home, { PI_CODING_AGENT_DIR: shared }).list())[0]).sort(), ['configured', 'detected', 'id', 'label', 'path']);
});

test('remove keeps comments and user-made objects around the OpenCode entry', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const file = FILES.opencode(home);
  const reinstall = async (original, edit) => {
    await rm(`${file}.cckit-backup`, { force: true });
    await put(file, original);
    await kit.add('opencode', input());
    const text = await readFile(file, 'utf8');
    assert.notEqual(edit(text), text);
    await writeFile(file, edit(text));
    await kit.remove('opencode');
    return readFile(file, 'utf8');
  };

  const noted = await reinstall('{\n  "provider": {\n    "mine": {}\n  }\n}\n', (text) =>
    text.replace(/\n {2}\}\n\}\n$/, ' /* keep this note */,\n    "later": {}\n  }\n}\n'),
  );
  assert.equal(noted, '{\n  "provider": {\n    "mine": {},\n /* keep this note */\n    "later": {}\n  }\n}\n');

  const commented = await reinstall('{ "model": "old", "provider": { // keep this provider note \n } }\n', (text) =>
    text.replace('"old"', '"new"'),
  );
  assert.equal(commented, '{ "model": "new", "provider": {\n // keep this provider note \n } }\n');

  const own = await reinstall('{\n  "model": "old",\n  "provider": {}\n}\n', (text) => text.replace('"old"', '"new"'));
  assert.equal(own, '{\n  "model": "new",\n  "provider": {\n  }\n}\n');
});

test('an existing empty config is backed up and its bytes come back on remove', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  for (const id of Object.keys(EXISTING)) {
    const file = FILES[id](home);
    await put(file, ' \n', 0o640);
    const added = await kit.add(id, input());
    assert.deepEqual(added, { path: file, backup: `${file}.cckit-backup`, changed: true }, id);
    await assertMode(file, 0o640, id);
    assert.equal(await readFile(added.backup, 'utf8'), ' \n', id);
    assert.equal((await kit.list()).find((h) => h.id === id).configured, true, id);
    assert.deepEqual(await kit.remove(id), { path: file, removed: true }, id);
    assert.equal(await readFile(file, 'utf8'), ' \n', id);
    assert.equal(await exists(added.backup), false, id);
  }
});

test('shapes the kit cannot edit safely fail closed without touching the file', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  const head = 'name: c\nversion: 1.0.0\nschema: v1\n';
  const unreadableKey = /a key in "providers:" uses YAML syntax CCode-Kit cannot compare safely/;
  const unreadableModels = /the "models:" list uses YAML syntax CCode-Kit cannot check safely/;
  const cases = [
    ['opencode', '{ "model": "x",, }\n', /not valid JSON/],
    ['opencode', '{ "provider": {}, "provider": {} }\n', /"provider" twice/],
    ['pi', '{ "providers": [] }\n', /"providers" value is not an object/],
    ['omp', 'providers: { mine: { baseUrl: "http://127.0.0.1:9/v1" } }\n', /written inline/],
    ['omp', '{ providers: { mine: { apiKey: existing } } }\n', /top level is not a single plain YAML mapping/],
    ['omp', 'providers:\n  mine:\n    apiKey: x\n---\nproviderIcons: {}\n', /top level is not a single plain YAML mapping/],
    ['omp', 'base: &base\n  providers: {}\n<<: *base\n', /top level is not a single plain YAML mapping/],
    ['omp', 'providers:\n  a:\n    baseUrl: x\nproviders:\n  b:\n    baseUrl: y\n', /more than one top-level "providers:"/],
    ['omp', 'providers:\n\tmine:\n\t\tbaseUrl: x\n', /tabs/],
    ['omp', 'providers:\n  "ccode\\x2dkit":\n    apiKey: x\n', unreadableKey],
    ['omp', 'providers:\n  ? ccode-kit\n  : apiKey: x\n', unreadableKey],
    ['omp', 'shared: &shared\n  other:\n    apiKey: y\nproviders:\n  <<: *shared\n  mine:\n    apiKey: x\n', unreadableKey],
    ['continue', `${head}models:\n    - name: a\n      provider: openai\n  - name: b\n`, /inconsistent indentation/],
    ['continue', `${head}models: [{ name: a, provider: openai }]\n`, /written inline/],
    ['continue', `${head}models:\n  # >>> ccode-kit: managed by cckit\n  - name: a\n`, /block markers/],
    [
      'continue',
      `${head}models:\n  - { name: "glm-5.3-flash-free (CCode-Kit)", provider: openai, model: glm-5.3-flash-free }\n`,
      unreadableModels,
    ],
    ['continue', `${head}defaults: &defaults\n  provider: openai\nmodels:\n  - <<: *defaults\n    model: m\n`, unreadableModels],
    ['continue', `${head}models:\n  - name: "glm-5.3-flash-free \\x28CCode-Kit)"\n    provider: openai\n`, unreadableModels],
    ['continue', `${head}models:\n  - name: glm-5.3-flash-free\n      (CCode-Kit)\n    provider: openai\n`, unreadableModels],
    ['continue', `${head}models:\n  - provider: openai\n    !!str name: bare-free (CCode-Kit)\n    model: bare-free\n`, unreadableModels],
    ['continue', `${head}models:\n  - provider: openai\n    &n name: bare-free (CCode-Kit)\n    model: bare-free\n`, unreadableModels],
    [
      'continue',
      `${head}models:\n  -\n    { name: bare-free (CCode-Kit), provider: openai, model: bare-free }\n`,
      unreadableModels,
    ],
  ];
  for (const [id, text, reason] of cases) {
    const file = FILES[id](home);
    await put(file, text);
    await assert.rejects(kit.add(id, input()), (err) => {
      assert.match(err.message, new RegExp(`^Not changing ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `));
      assert.match(err.message, reason);
      return true;
    }, id);
    assert.equal(await readFile(file, 'utf8'), text, id);
    assert.equal(await exists(`${file}.cckit-backup`), false, id);
    await rm(file);
  }

  const latin1 = Buffer.from('name: c\nversion: 1.0.0\nschema: v1\n# caf\xe9\nmodels: []\n', 'latin1');
  const file = FILES.continue(home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, latin1);
  await assert.rejects(kit.add('continue', input()), /not UTF-8 text/);
  assert.deepEqual(await readFile(file), latin1);
});

test('legacy config files the assistant still reads block creating a new one', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  await put(path.join(home, '.omp', 'agent', 'models.json'), '{}\n');
  await put(path.join(home, '.continue', 'config.json'), '{}\n');
  await assert.rejects(kit.add('omp', input()), /Start OMP once/);
  await assert.rejects(kit.add('continue', input()), /Move it to config\.yaml/);
  assert.equal(await exists(FILES.omp(home)), false);
  assert.equal(await exists(FILES.continue(home)), false);
});

// POSIX PATH rules (":" separators, the executable bit) cannot be acted out with Windows paths; the Windows rules have their own test below.
test('detection follows each assistant: PATH executables, config folders and files', { skip: process.platform === 'win32' }, async (t) => {
  const home = await tempHome(t);
  const bin = path.join(home, 'bin');
  await put(path.join(bin, 'opencode'), '#!/bin/sh\n', 0o755);
  await put(path.join(bin, 'pi'), 'not executable\n', 0o644);
  const kit = harnesses(home, { PATH: `/nonexistent:${bin}` });
  const detected = async () => Object.fromEntries((await kit.list()).map((h) => [h.id, h.detected]));

  assert.deepEqual(await detected(), { opencode: true, omp: false, pi: false, continue: false, goose: false });
  for (const dir of [['.omp', 'agent'], ['.pi', 'agent'], ['.continue'], ['.config', 'goose']]) {
    await mkdir(path.join(home, ...dir), { recursive: true });
  }
  assert.deepEqual(await detected(), { opencode: true, omp: true, pi: true, continue: true, goose: true });

  const configOnly = await tempHome(t);
  await put(FILES.opencode(configOnly), '{}\n');
  assert.equal((await harnesses(configOnly).list()).find((h) => h.id === 'opencode').detected, true);
});

test('Windows: PATHEXT executables, case-insensitive variables and APPDATA locations', async (t) => {
  const home = await tempHome(t);
  const bin = path.join(home, 'Programs');
  const appData = path.join(home, 'AppData', 'Roaming');
  await put(path.join(bin, 'opencode.cmd'), '@echo off\r\n');
  await put(path.join(bin, 'pi.EXE'), '');
  await mkdir(path.join(appData, 'Block', 'goose'), { recursive: true });
  const kit = createHarnesses({
    home,
    platform: 'win32',
    env: { Path: `"${bin}"`, PATHEXT: '.EXE;.CMD', APPDATA: appData },
  });
  const listed = Object.fromEntries((await kit.list()).map((h) => [h.id, h]));
  assert.equal(listed.opencode.detected, true);
  assert.equal(listed.pi.detected, true);
  assert.equal(listed.goose.detected, true);
  assert.equal(listed.goose.path, path.join(appData, 'Block', 'goose', 'config', 'custom_providers', 'ccode-kit.json'));
  assert.equal(listed.continue.path, path.join(home, '.continue', 'config.yaml'));

  const result = await kit.add('goose', input());
  assert.equal(result.path, listed.goose.path);
  assert.equal(JSON.parse(await readFile(result.path, 'utf8')).headers.Authorization, `Bearer ${KEY}`);
});

test('config locations honour the documented environment variables', async (t) => {
  const home = await tempHome(t);
  const xdg = path.join(home, 'xdg');
  await put(path.join(xdg, 'opencode', 'opencode.jsonc'), '{}\n');
  const env = {
    XDG_CONFIG_HOME: xdg,
    PI_CODING_AGENT_DIR: '~/agent',
    CONTINUE_GLOBAL_DIR: path.join(home, 'continue'),
    GOOSE_PATH_ROOT: path.join(home, 'goose-root'),
  };
  const paths = async (extra = {}) =>
    Object.fromEntries((await harnesses(home, { ...env, ...extra }).list()).map((h) => [h.id, h.path]));

  assert.deepEqual(await paths(), {
    opencode: path.join(xdg, 'opencode', 'opencode.jsonc'),
    omp: path.join(home, 'agent', 'models.yml'),
    pi: path.join(home, 'agent', 'models.json'),
    continue: path.join(home, 'continue', 'config.yaml'),
    goose: path.join(home, 'goose-root', 'config', 'custom_providers', 'ccode-kit.json'),
  });
  assert.equal((await paths({ OPENCODE_CONFIG_DIR: path.join(home, 'oc') })).opencode, path.join(home, 'oc', 'opencode.json'));
  assert.equal((await paths({ OPENCODE_CONFIG: path.join(home, 'my.json') })).opencode, path.join(home, 'my.json'));
  await put(path.join(home, 'agent', 'models.yaml'), 'providers: {}\n');
  assert.equal((await paths()).omp, path.join(home, 'agent', 'models.yaml'));
});

test('a symlinked config keeps its link and the target receives the entry', { skip: process.platform === 'win32' }, async (t) => {
  const home = await tempHome(t);
  const target = path.join(home, 'dotfiles', 'opencode.json');
  await put(target, '{\n  "model": "mine/m"\n}\n');
  const link = FILES.opencode(home);
  await mkdir(path.dirname(link), { recursive: true });
  await symlink(target, link);
  await harnesses(home).add('opencode', input());
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')).provider['ccode-kit'], OPENCODE_ENTRY);
});

test('unknown ids and unusable input are rejected without writing anything or echoing the key', async (t) => {
  const home = await tempHome(t);
  const kit = harnesses(home);
  for (const call of [() => kit.add('cursor', input()), () => kit.remove('cursor')]) {
    await assert.rejects(call(), /Unknown coding assistant "cursor"\. Valid ids: opencode, omp, pi, continue, goose\./);
  }
  await assert.rejects(kit.add('opencode', input([])), /no models to add/);
  await assert.rejects(kit.add('opencode', { ...input(), baseUrl: 'ftp://x' }), /Invalid base URL/);
  await assert.rejects(kit.add('opencode', { ...input(), apiKey: `${KEY} x` }), (err) => {
    assert.match(err.message, /local API key/);
    assert.ok(!err.message.includes(KEY));
    return true;
  });
  assert.equal(await exists(path.join(home, '.config')), false);
});
