// Goose: a declarative custom provider file of its own in goose's custom_providers directory.
// Sources: https://block.github.io/goose/docs/getting-started/providers#configure-custom-provider (file
// locations, engine: openai, base_url as the full chat completions URL, models[].context_limit, headers
// "for additional authentication, API keys, tokens"); block/goose crates/goose/src/config/paths.rs
// (GOOSE_PATH_ROOT, XDG on macOS and Linux, %APPDATA%\Block\goose\config on Windows) and
// crates/oi-kit-providers/src/declarative.rs + openai.rs (no deny_unknown_fields; an empty api_key_env adds
// no auth of its own and `headers` are sent with every request, so the key needs no environment variable
// or keychain entry). https://github.com/aaif-goose/goose/blob/main/crates/oi-kit-provider-types/src/base.rs
// defines ModelInfo.reasoning (boolean), but no per-model display name or selectable effort ladder;
// models[].name is the API model id, so it must not be replaced with the catalog display_name.
// ModelInfo.request_params holds static body fields; max_tokens is not reserved in
// https://github.com/aaif-goose/goose/blob/main/crates/oi-kit-provider-types/src/formats/openai.rs,
// and https://github.com/aaif-goose/goose/blob/main/crates/oi-kit-providers/src/openai.rs applies it.
import path from 'node:path';
import { DISPLAY_NAME, MARKER_KEY, MARKER_VALUE, PROVIDER_ID, eolOf, foreignEntry } from './common.mjs';

function render(entry, eol) {
  const provider = {
    name: PROVIDER_ID,
    engine: 'openai',
    display_name: DISPLAY_NAME,
    description: 'CCode -free models through the local CCode-Kit proxy',
    base_url: `${entry.baseUrl.replace(/\/+$/, '')}/chat/completions`,
    models: entry.models.map((model) => {
      const config = { name: model.id, request_params: { max_tokens: model.maxOutput } };
      if (model.contextWindow) config.context_limit = model.contextWindow;
      if (model.reasoning !== undefined) config.reasoning = model.reasoning;
      return config;
    }),
    headers: { Authorization: `Bearer ${entry.apiKey}` },
    supports_streaming: true,
    requires_auth: false,
    dynamic_models: false,
    [MARKER_KEY]: MARKER_VALUE,
  };
  return `${JSON.stringify(provider, null, 2)}\n`.replace(/\n/g, eol);
}

function isKitFile(text) {
  try {
    const value = JSON.parse(text);
    return Boolean(value) && typeof value === 'object' && Object.hasOwn(value, MARKER_KEY);
  } catch {
    return false;
  }
}

function gooseDirs(ctx) {
  const root = ctx.env('GOOSE_PATH_ROOT');
  if (root && path.isAbsolute(root)) return { base: root, config: path.join(root, 'config') };
  if (ctx.platform === 'win32') {
    const base = path.join(ctx.env('APPDATA') ?? path.join(ctx.home, 'AppData', 'Roaming'), 'Block', 'goose');
    return { base, config: path.join(base, 'config') };
  }
  const xdg = ctx.env('XDG_CONFIG_HOME');
  const base = path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(ctx.home, '.config'), 'goose');
  return { base, config: base };
}

export default {
  id: 'goose',
  label: 'Goose',
  locate: async (ctx) => path.join(gooseDirs(ctx).config, 'custom_providers', `${PROVIDER_ID}.json`),
  detect: (ctx) => ctx.exists(gooseDirs(ctx).base),
  create: (entry) => render(entry, '\n'),
  inspect: (text) =>
    isKitFile(text) ? { state: 'owned' } : { state: 'foreign', what: 'a provider definition' },
  upsert(text, entry) {
    if (!isKitFile(text)) throw foreignEntry('a provider definition');
    return render(entry, eolOf(text));
  },
  strip: () => '',
};
