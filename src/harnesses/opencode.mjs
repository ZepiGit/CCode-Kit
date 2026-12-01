// OpenCode: custom provider in the global opencode.json(c), written in the V1 `provider` shape that both
// OpenCode 1 and 2 read (OpenCode 2 maps npm → package and options → settings).
// Sources: https://opencode.ai/docs/config/ (locations, JSON and JSONC),
// https://opencode.ai/docs/migrate-v1/#providers (V1 provider shape in V2),
// https://opencode.ai/config.json (ProviderConfig: npm, name, options.baseURL/apiKey, models with name,
// reasoning, variants, limit {context, output both required}; additionalProperties: false).
// https://opencode.ai/docs/migrate-v1/#models-and-variants documents variants.<effort>.reasoningEffort
// becoming V2 variant settings; its Accepted but unsupported fields section says V2 ignores V1 reasoning.
// Confirmed with 2.4.3: explicit variants survive, but null/unknown reasoning gets V2's default variants.
// Keep V1 for OpenCode 1 compatibility. Validate in a temp HOME/XDG dirs: opencode models --standalone.
// The schema rejects unknown keys, so the kit's entry is recognized by its fixed display name, package
// and local key format instead of a marker key.
import path from 'node:path';
import { DISPLAY_NAME, PROVIDER_ID, foreignEntry, unsafeShape } from './common.mjs';
import { deleteMember, isObjectNode, memberOf, parseJsonc, setMember } from './jsonc.mjs';

const PACKAGE = '@ai-sdk/openai-compatible';

function provider(entry) {
  const models = entry.models.map((model) => {
    const config = { name: model.name ?? model.id };
    if (model.reasoning !== undefined) config.reasoning = model.reasoning;
    if (model.reasoning) {
      config.variants = Object.fromEntries(model.efforts.map((effort) => [effort, { reasoningEffort: effort }]));
    }
    if (model.contextWindow && model.maxOutput) {
      config.limit = { context: model.contextWindow, output: model.maxOutput };
    }
    return [model.id, config];
  });
  return {
    npm: PACKAGE,
    name: DISPLAY_NAME,
    options: { baseURL: entry.baseUrl, apiKey: entry.apiKey },
    models: Object.fromEntries(models),
  };
}

function isKitEntry(value) {
  return (
    value?.name === DISPLAY_NAME &&
    value.npm === PACKAGE &&
    typeof value.options?.apiKey === 'string' &&
    value.options.apiKey.startsWith('cckit_')
  );
}

function read(text) {
  const root = parseJsonc(text);
  if (!isObjectNode(root)) throw unsafeShape('its top level is not a JSON object');
  const providers = memberOf(root, 'providers');
  if (providers && isObjectNode(providers.value) && memberOf(providers.value, PROVIDER_ID)) {
    return { root, state: 'foreign', what: `a "${PROVIDER_ID}" provider under "providers"` };
  }
  const v1 = memberOf(root, 'provider');
  if (v1 && !isObjectNode(v1.value)) throw unsafeShape('its "provider" value is not an object');
  const own = v1 && memberOf(v1.value, PROVIDER_ID);
  if (!own) return { root, v1, state: 'absent' };
  if (isKitEntry(own.value.value)) return { root, v1, state: 'owned' };
  return { root, v1, state: 'foreign', what: `a provider named "${PROVIDER_ID}"` };
}

function hadProvider(original) {
  if (!original?.trim()) return false;
  try {
    return memberOf(parseJsonc(original), 'provider') !== undefined;
  } catch {
    return true;
  }
}

async function configPath(ctx) {
  const explicit = ctx.env('OPENCODE_CONFIG');
  if (explicit) return path.resolve(explicit);
  const dir = ctx.env('OPENCODE_CONFIG_DIR') ?? path.join(ctx.configHome(), 'opencode');
  const jsonc = path.join(dir, 'opencode.jsonc');
  return (await ctx.exists(jsonc)) ? jsonc : path.join(dir, 'opencode.json');
}

export default {
  id: 'opencode',
  label: 'OpenCode',
  locate: configPath,
  async detect(ctx, file) {
    return (await ctx.onPath('opencode')) || ctx.exists(file);
  },
  create(entry) {
    return `${JSON.stringify({ provider: { [PROVIDER_ID]: provider(entry) } }, null, 2)}\n`;
  },
  inspect(text) {
    const { state, what } = read(text);
    return { state, what };
  },
  upsert(text, entry) {
    const { root, v1, state, what } = read(text);
    if (state === 'foreign') throw foreignEntry(what);
    if (!v1) return setMember(text, root, 'provider', { [PROVIDER_ID]: provider(entry) });
    return setMember(text, v1.value, PROVIDER_ID, provider(entry));
  },
  // `original` is the file before the kit's first change, when it is known. The emptied "provider"
  // object goes only if nothing but whitespace is left in it and the original did not have one.
  strip(text, original) {
    const next = deleteMember(text, read(text).v1.value, PROVIDER_ID);
    const { root, v1 } = read(next);
    const inner = next.slice(v1.value.open + 1, v1.value.close);
    const empty = v1.value.members.length === 0 && /^\s*$/.test(inner);
    return empty && !hadProvider(original) ? deleteMember(next, root, 'provider') : next;
  },
};
