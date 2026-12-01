// Continue: one entry per model in the global config.yaml `models:` list.
// Sources: https://docs.continue.dev/reference (required name/version/schema; models[] with name, provider,
// model, apiBase, apiKey, defaultCompletionOptions.contextLength and maxTokens; reasoning is documented
// only for Anthropic/some Ollama models, not OpenAI reasoning_effort; no selectable effort ladder),
// https://docs.continue.dev/customize/model-providers/top-level/openai (provider: openai with an
// OpenAI-compatible apiBase; useResponsesApi: false keeps o-series and gpt-5 ids on /chat/completions),
// core/util/paths.ts in continuedev/continue (CONTINUE_GLOBAL_DIR; config.json is still used while
// config.yaml is missing).
import path from 'node:path';
import { unsafeShape } from './common.mjs';
import { managedBlock, oneLineScalar, quote, readKey } from './yaml.mjs';

const SUFFIX = ' (CCode-Kit)';

function body(entry) {
  const lines = [];
  for (const model of entry.models) {
    lines.push(
      `- name: ${quote(model.id + SUFFIX)}`,
      '  provider: openai',
      `  model: ${quote(model.id)}`,
      `  apiBase: ${quote(entry.baseUrl)}`,
      `  apiKey: ${quote(entry.apiKey)}`,
      '  useResponsesApi: false',
    );
    if (model.contextWindow || model.maxOutput) {
      lines.push('  defaultCompletionOptions:');
      if (model.contextWindow) lines.push(`    contextLength: ${model.contextWindow}`);
      if (model.maxOutput) lines.push(`    maxTokens: ${model.maxOutput}`);
    }
  }
  return lines;
}

const UNREADABLE =
  'the "models:" list uses YAML syntax CCode-Kit cannot check safely (flow-style rows, explicit "?" ' +
  'or "<<" merge keys, anchors, aliases, tags, or a name that is escaped or spans lines)';

// A model whose name carries the kit's suffix and sits outside the kit's block is someone else's entry.
// Rows are compared by their `name` lines. Outside block scalars, any line of a row that starts with
// syntax which could hide or produce a name (a flow collection, an anchor, alias or tag, an explicit "?"
// or "<<" merge key, an escaped key) is refused, whatever its depth.
function foreign(lines, indent) {
  let scalarColumn = -1;
  for (const [index, line] of lines.entries()) {
    const dash = /^ *(?:-(?:[ \t]+|$))?/.exec(line.text)[0];
    if (scalarColumn >= 0 && /^ */.exec(line.text)[0].length > scalarColumn) continue;
    scalarColumn = -1;
    const body = line.text.slice(dash.length);
    const row = dash.length > indent.length && line.text[indent.length] === '-';
    const quotedKey = /^"((?:[^"\\]|\\.)*)"[ \t]*:(?:[ \t]|$)/.exec(body);
    if (
      /^(?:\?(?:[ \t]|$)|<<[ \t]*:|[!&*{[])/.test(body) ||
      quotedKey?.[1].includes('\\') ||
      (row && body !== '' && !readKey(body))
    ) {
      throw unsafeShape(UNREADABLE);
    }
    const entry = readKey(body);
    if (!entry) continue;
    if (/^[ \t]*[|>]/.test(entry.rest)) scalarColumn = dash.length;
    if (entry.key !== 'name') continue;
    const name = oneLineScalar(entry.rest);
    const next = lines[index + 1];
    const continued = next !== undefined && /^ */.exec(next.text)[0].length > dash.length;
    if (name === null || continued) throw unsafeShape(UNREADABLE);
    if (name.endsWith(SUFFIX)) return `a model named ${quote(name)}`;
  }
  return null;
}

const continueDir = (ctx) => {
  const dir = ctx.env('CONTINUE_GLOBAL_DIR');
  return dir ? path.resolve(dir) : path.join(ctx.home, '.continue');
};

export default {
  id: 'continue',
  label: 'Continue',
  locate: async (ctx) => path.join(continueDir(ctx), 'config.yaml'),
  detect: (ctx) => ctx.exists(continueDir(ctx)),
  async beforeCreate(ctx, file) {
    const legacy = path.join(path.dirname(file), 'config.json');
    if (await ctx.exists(legacy)) {
      throw new Error(
        `Continue still reads ${legacy}. Move it to config.yaml first ` +
          '(https://docs.continue.dev/reference/yaml-migration), then try again.',
      );
    }
  },
  ...managedBlock({
    key: 'models',
    list: true,
    empty: '[]',
    prelude: 'name: Main Config\nversion: 1.0.0\nschema: v1\n',
    body,
    foreign,
  }),
};
