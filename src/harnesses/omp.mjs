// OMP (Oh My Pi): custom provider in the agent directory's models.yml.
// Source: https://github.com/can1357/oh-my-pi/blob/main/docs/models.md (providers.<id> with baseUrl,
// api: openai-completions, apiKey, auth: apiKey, models[] with id, name, reasoning, contextWindow,
// maxTokens; models.yml before models.yaml; PI_CODING_AGENT_DIR; `providers` must be a mapping, a null
// value disables every custom provider). Its Reasoning / thinking section documents thinking.mode,
// thinking.efforts (minimal|low|medium|high|xhigh|max), requiresEffort and compat.supportsReasoningEffort.
// OpenAI completions cannot send reasoning_effort: none for off, so only advertised on-efforts are offered.
// Validate non-interactively in a temp HOME/PI_CODING_AGENT_DIR: omp models ccode-kit --json.
import path from 'node:path';
import { DISPLAY_NAME, PROVIDER_ID, unsafeShape } from './common.mjs';
import { managedBlock, quote, readKey } from './yaml.mjs';

function body(entry) {
  const lines = [
    `${PROVIDER_ID}:`,
    `  name: ${quote(DISPLAY_NAME)}`,
    `  baseUrl: ${quote(entry.baseUrl)}`,
    '  api: openai-completions',
    `  apiKey: ${quote(entry.apiKey)}`,
    '  auth: apiKey',
    '  models:',
  ];
  for (const model of entry.models) {
    lines.push(`    - id: ${quote(model.id)}`, `      name: ${quote(model.name ?? model.id)}`);
    if (model.reasoning !== undefined) lines.push(`      reasoning: ${model.reasoning}`);
    if (model.reasoning) {
      const efforts = model.efforts.filter((effort) => ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort));
      if (efforts.length) {
        lines.push(
          '      thinking:',
          '        mode: effort',
          `        efforts: ${JSON.stringify(efforts)}`,
          '        requiresEffort: true',
          '      compat:',
          '        supportsReasoningEffort: true',
        );
      }
    }
    if (model.contextWindow) lines.push(`      contextWindow: ${model.contextWindow}`);
    if (model.maxOutput) lines.push(`      maxTokens: ${model.maxOutput}`);
  }
  return lines;
}

// Provider keys are compared as text; a key the line scanner cannot read could be "ccode-kit" too.
function foreign(lines, indent) {
  for (const line of lines) {
    const text = line.text.slice(indent.length);
    if (/^[ \t]/.test(text)) continue;
    const entry = readKey(text);
    if (!entry) {
      throw unsafeShape(
        'a key in "providers:" uses YAML syntax CCode-Kit cannot compare safely ' +
          '(an explicit "?" key, a "<<" merge key, an anchor, alias or tag, or escapes)',
      );
    }
    if (entry.key === PROVIDER_ID) return `a provider named "${PROVIDER_ID}"`;
  }
  return null;
}

function agentDir(ctx) {
  const dir = ctx.env('PI_CODING_AGENT_DIR');
  return dir ? ctx.expand(dir) : path.join(ctx.home, '.omp', 'agent');
}

export default {
  id: 'omp',
  label: 'OMP (Oh My Pi)',
  async locate(ctx) {
    const yml = path.join(agentDir(ctx), 'models.yml');
    const yaml = path.join(agentDir(ctx), 'models.yaml');
    return !(await ctx.exists(yml)) && (await ctx.exists(yaml)) ? yaml : yml;
  },
  detect: (ctx) => ctx.exists(agentDir(ctx)),
  async beforeCreate(ctx, file) {
    const legacy = path.join(path.dirname(file), 'models.json');
    if (await ctx.exists(legacy)) {
      throw new Error(`OMP moves ${legacy} to models.yml the next time it starts. Start OMP once, then try again.`);
    }
  },
  ...managedBlock({
    key: 'providers',
    list: false,
    empty: '{}',
    prelude: '',
    body,
    foreign,
  }),
};
