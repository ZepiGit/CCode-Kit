// pi: custom provider in the agent directory's models.json.
// Sources: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md and
// https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models-configuration.md
// (providers.<id> with name, baseUrl, api: openai-completions, apiKey, models[]
// with id, name, reasoning, contextWindow, maxTokens, thinkingLevelMap and compat.supportsReasoningEffort).
// https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md#map-thinking-levels
// documents string effort values and null to hide a level; off/minimal/low/medium/high otherwise default,
// while xhigh/max require an explicit mapping. Catalog mode none maps off to reasoning_effort: none:
// https://github.com/earendil-works/pi/blob/main/packages/ai/src/api/openai-completions.ts (OpenAI-style branch).
// packages/coding-agent/src/core/model-config.ts
// (`providers` is required, `//` comments and trailing commas are stripped before JSON.parse, and the
// TypeBox objects accept unknown keys, so the entry carries a marker key); src/config.ts (PI_CODING_AGENT_DIR).
import path from 'node:path';
import { DISPLAY_NAME, MARKER_KEY, MARKER_VALUE, PROVIDER_ID, foreignEntry, unsafeShape } from './common.mjs';
import { deleteMember, isObjectNode, memberOf, parseJsonc, setMember } from './jsonc.mjs';

const SCHEMA = 'https://pi.dev/schemas/models.schema.json';

function provider(entry) {
  return {
    [MARKER_KEY]: MARKER_VALUE,
    name: DISPLAY_NAME,
    baseUrl: entry.baseUrl,
    api: 'openai-completions',
    apiKey: entry.apiKey,
    models: entry.models.map((model) => {
      const config = { id: model.id, name: model.name ?? model.id };
      if (model.reasoning !== undefined) config.reasoning = model.reasoning;
      if (model.reasoning) {
        config.thinkingLevelMap = Object.fromEntries(
          ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((level) => [
            level, level === 'off' ? (model.modes.includes('none') ? 'none' : null)
              : model.efforts.includes(level) ? level : null,
          ]),
        );
        config.compat = { supportsReasoningEffort: true };
      }
      if (model.contextWindow) config.contextWindow = model.contextWindow;
      if (model.maxOutput) config.maxTokens = model.maxOutput;
      return config;
    }),
  };
}

function read(text) {
  const root = parseJsonc(text);
  if (!isObjectNode(root)) throw unsafeShape('its top level is not a JSON object');
  const providers = memberOf(root, 'providers');
  if (providers && !isObjectNode(providers.value)) throw unsafeShape('its "providers" value is not an object');
  const own = providers && memberOf(providers.value, PROVIDER_ID);
  if (!own) return { root, providers, state: 'absent' };
  const value = own.value.value;
  if (value && typeof value === 'object' && Object.hasOwn(value, MARKER_KEY)) return { root, providers, state: 'owned' };
  return { root, providers, state: 'foreign', what: `a provider named "${PROVIDER_ID}"` };
}

function agentDir(ctx) {
  const dir = ctx.env('PI_CODING_AGENT_DIR');
  return dir ? ctx.expand(dir) : path.join(ctx.home, '.pi', 'agent');
}

export default {
  id: 'pi',
  label: 'pi',
  locate: async (ctx) => path.join(agentDir(ctx), 'models.json'),
  async detect(ctx) {
    return (await ctx.exists(agentDir(ctx))) || ctx.onPath('pi');
  },
  create(entry) {
    return `${JSON.stringify({ $schema: SCHEMA, providers: { [PROVIDER_ID]: provider(entry) } }, null, 2)}\n`;
  },
  inspect(text) {
    const { state, what } = read(text);
    return { state, what };
  },
  upsert(text, entry) {
    const { root, providers, state, what } = read(text);
    if (state === 'foreign') throw foreignEntry(what);
    if (!providers) return setMember(text, root, 'providers', { [PROVIDER_ID]: provider(entry) });
    return setMember(text, providers.value, PROVIDER_ID, provider(entry));
  },
  // `providers` stays, even when empty: pi rejects a models.json without it.
  strip(text) {
    return deleteMember(text, read(text).providers.value, PROVIDER_ID);
  },
};
