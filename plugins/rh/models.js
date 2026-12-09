// Names are conveniences. The harness or provider must still accept the exact model and effort.
export const effortLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const effortPattern = effortLevels.join('|');
const geminiLabelPattern = new RegExp(`^gemini\\s+(\\d+(?:\\.\\d+)?)\\s+([a-z][\\w-]*)(?:\\s*\\((${effortPattern})\\))?$`, 'i');
const variantSuffixPattern = new RegExp(`-(${effortPattern})$`, 'i');
const agyVariantPattern = new RegExp(`(?:[- ]+(${effortPattern})|\\s*\\((${effortPattern})\\))$`, 'i');

export function harnessDisplayName(name) {
  return name === 'agy' ? 'Antigravity' : name;
}

// A listed identifier remains the route to send to its harness. This identity
// is only for comparing known model families across routes and their variants.
export function modelIdentity(identifier) {
  const original = String(identifier || '');
  const slash = original.indexOf('/');
  const provider = slash > 0 ? original.slice(0, slash) : '';
  let model = slash > 0 ? original.slice(slash + 1) : original;
  let contextWindow, effort;
  const geminiLabel = geminiLabelPattern.exec(model);
  if (geminiLabel) {
    model = 'gemini-' + geminiLabel[1] + '-' + geminiLabel[2];
    effort = geminiLabel[3]?.toLowerCase();
  }
  const context = /\[1m\]$/i.exec(model);
  if (context && /^claude-(?:opus|sonnet|haiku|fable)-\d/i.test(model)) {
    model = model.slice(0, context.index);
    contextWindow = 1000000;
  }
  const variant = variantSuffixPattern.exec(model);
  const variantBase = variant && model.slice(0, variant.index);
  if (variant && /^(?:claude-(?:opus|sonnet|haiku|fable)-\d+(?:[.-]\d+)?(?:-\d{8})?|gemini-[\d.]+-[\w.-]+)$/i.test(variantBase)) {
    model = model.slice(0, variant.index);
    effort = variant[1].toLowerCase();
  }
  model = findModel(model)?.id || model;
  const families = [
    [/^gpt-\d[\w.-]*$/i, 'openai'],
    [/^gemini-\d[\w.-]*$/i, 'google'],
    [/^claude-(?:opus|sonnet|haiku|fable)-\d+(?:[.-]\d+)?(?:-\d{8})?$/i, 'anthropic'],
    [/^glm-\d[\w.-]*$/i, 'zai'],
    [/^kimi-k\d[\w.-]*$/i, 'moonshotai'],
    [/^deepseek-v\d[\w.-]*$/i, 'deepseek'],
    [/^qwen\d[\w.-]*$/i, 'alibaba'],
    [/^minimax-m\d[\w.-]*$/i, 'minimax'],
    [/^grok-\d[\w.-]*$/i, 'xai'],
  ];
  const author = families.find(([pattern]) => pattern.test(model))?.[1];
  if (!author) return {model:original};
  model = model.toLowerCase().replace(/^(claude-(?:opus|sonnet|haiku|fable)-\d+)\.(\d+)(?=-\d{8}$|$)/, '$1-$2');
  return {model, author, ...(provider ? {provider} : {}),
    ...(contextWindow ? {contextWindow} : {}), ...(effort ? {effort} : {})};
}

// A dated route keeps its exact identity for lookup, with this family as fallback.
export const undatedClaudeModel = model =>
  model.replace(/^(claude-(?:opus|sonnet|haiku|fable)-\d+(?:-\d+)?)-\d{8}$/i, '$1');

export function agentModelDisplayName(model) {
  const identity = modelIdentity(model);
  const id = undatedClaudeModel(identity.model);
  if (!identity.author) return id;
  return findModel(id)?.displayName || id
    .replace(/^gpt-([\d.]+)-(.+)$/i, (_, version, name) =>
      name.charAt(0).toUpperCase() + name.slice(1) + ' ' + version)
    .replace(/^gemini-([\d.]+)-(.+)$/i, (_, version, name) =>
      'Gemini ' + version + ' ' + name.charAt(0).toUpperCase() + name.slice(1))
    .replace(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?$/i, (_, family, major, minor) =>
      'Claude ' + family.charAt(0).toUpperCase() + family.slice(1) + ' ' + major + (minor ? '.' + minor : ''))
    .replace(/^glm-(.+)$/i, 'GLM $1')
    .replace(/^kimi-(.+)$/i, (_, name) => 'Kimi ' + name.toUpperCase())
    .replace(/^deepseek-(.+)$/i, (_, name) => 'DeepSeek ' + name.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()))
    .replace(/^qwen(\d+)-(.+)$/i, (_, version, name) => 'Qwen' + version + ' ' + name.charAt(0).toUpperCase() + name.slice(1))
    .replace(/^minimax-(.+)$/i, (_, name) => 'MiniMax ' + name.toUpperCase())
    .replace(/^grok-(.+)$/i, 'Grok $1');
}

export function modelChoiceDisplayName(row, choices = [], display = agentModelDisplayName(row.model)) {
  const identity = modelIdentity(row.model);
  // A catalogue or harness name fills in only when the identity has no readable name.
  if ((display === row.model || display === identity.model) && row.name) display = row.name;
  const peers = choices.filter(other => other !== row && other.harness === row.harness &&
    (other.profileId || '') === (row.profileId || '') && modelIdentity(other.model).model === identity.model)
    .map(other => modelIdentity(other.model));
  const variants = [];
  if (identity.provider && peers.some(other => other.provider !== identity.provider)) variants.push(identity.provider);
  if (identity.contextWindow && peers.some(other => other.contextWindow !== identity.contextWindow)) variants.push('1M context');
  if (identity.effort && peers.some(other => other.effort !== identity.effort))
    variants.push(identity.effort.charAt(0).toUpperCase() + identity.effort.slice(1));
  return display + (variants.length ? ' (' + variants.join(', ') + ')' : '');
}

export const completionLabel = ({model, harness}) =>
  agentModelDisplayName(model) || harnessDisplayName(harness);

export const namedModels = [
  {
    name: 'Astra',
    id: 'gpt-6.2-astra',
    displayName: 'Astra 6.2',
    provider: 'openai',
    harness: 'Codex',
  },
  {
    name: 'Sol',
    id: 'gpt-6.2-sol',
    displayName: 'GPT-6.2-Sol',
    provider: 'openai',
    harness: 'Codex',
  },
  {
    name: 'Terra',
    id: 'gpt-6.1-terra',
    displayName: 'Terra 6.1',
    provider: 'openai',
    harness: 'Codex',
  },
  {
    name: 'GLM 5.3',
    aliases: ['glm'],
    id: 'glm-5.3',
    displayName: 'GLM 5.3',
    provider: 'zai',
    harness: 'OpenCode',
  },
  {
    name: 'Neon',
    aliases: ['Gemini 4 Neon'],
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    harness: 'agy',
  },
];
export function canonicalHarnessName(value) {
  return typeof value === 'string' && /^antigravity$/i.test(value.trim()) ? 'agy' : value;
}
const normalize = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[\s._-]+/g, '');
export function findModel(value) {
  return namedModels.find((m) => {
    const version = /^gpt-([\d.]+)-/.exec(m.id)?.[1];
    return [m.name, m.id, ...(m.aliases || []), ...(version ? [m.name + version] : [])].some(
      (alias) => normalize(alias) === normalize(value),
    );
  });
}
// agy prints model and thinking level together in its CLI picker. ACP can offer them separately.
export function agyModelRequest(value, effort = '') {
  const text = String(value || '').trim();
  if (!/^(?:gemini[- ]\d|neon\b)/i.test(text) || text.includes('/')) return;
  const match = agyVariantPattern.exec(text);
  const candidateBase = match ? text.slice(0, match.index).trim() : '';
  const variant = match && (match[2] || !/^gemini[- ]\d+(?:\.\d+)?$/i.test(candidateBase)) ? match : null;
  const base = variant ? candidateBase : text;
  const level = (variant?.[1] || variant?.[2] || '').toLowerCase();
  if (level && effort && level !== effort)
    throw Error(
      'The model name specifies ' +
        level +
        ' effort, but the request specifies ' +
        effort +
        '. Choose one effort.',
    );
  return {
    model: findModel(base)?.id || base.toLowerCase().replace(/\s+/g, '-'),
    effort: effort || level,
  };
}
export function routeStep(step) {
  step = { ...step, harness: canonicalHarnessName(step.harness), adapter: canonicalHarnessName(step.adapter) };
  const input = step.model || step.harness;
  const explicit =
    step.adapter ||
    (step.harness && ['Codex', 'OpenCode', 'agy', 'Claude'].includes(step.harness)
      ? step.harness
      : '');
  const explicitEffort = String(step.effort || '').toLowerCase();
  const agy = !explicit || explicit === 'agy' ? agyModelRequest(input, explicitEffort) : null;
  const requested = agy?.model || input;
  const definition = findModel(requested);
  const effort = agy?.effort || explicitEffort;
  if (effort && !effortLevels.includes(effort)) throw Error('Unknown effort “' + effort + '”.');
  const qualified = !definition && typeof requested === 'string' && requested.includes('/');
  const exactFamily =
    typeof requested === 'string' &&
    (/^gpt-[0-9][\w.-]*$/i.test(requested)
      ? 'Codex'
      : /^gemini-[\w.-]+$/i.test(requested)
        ? 'agy'
        : /^glm-[\w.-]+$/i.test(requested)
          ? 'OpenCode'
          : /^(sonnet|opus|haiku|fable|claude-[\w.-]+)$/i.test(requested)
            ? 'Claude'
            : '');
  const adapter = explicit || definition?.harness || (qualified ? 'OpenCode' : exactFamily);
  if (!adapter) throw Error('Name a harness, account or model such as Astra or GLM 5.3.');
  const model =
    definition?.id || agy?.model || step.model || (qualified || exactFamily ? requested : '');
  if (adapter === 'Claude' && effort && !claudeEfforts.includes(effort))
    throw Error('Choose a Claude Code effort of low, medium, high, xhigh or max.');
  return {
    ...step,
    harness: step.harness || definition?.name || model || adapter,
    adapter,
    model,
    effort,
    autoHarness: step.autoHarness ?? !explicit,
    provider: definition?.provider || (exactFamily === 'OpenCode' ? 'zai' : ''),
    label: definition?.name || '',
  };
}
export function selectAcpModel(model, owner, offered) {
  if (!model || model.includes('/') || !offered.length) return model;
  const suffix = '/' + model;
  const matches = [...new Set(offered.filter((v) => v === model || v.endsWith(suffix)))];
  // A coding plan is an owner-operated endpoint as well. Respect the currently selected one upstream.
  const direct = owner ? [owner, owner + '-coding-plan'] : [];
  const preferred = matches.find((v) => direct.includes(v.split('/')[0]));
  if (preferred) return preferred;
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw Error('Choose a provider for ' + model + ': ' + matches.join(', '));
  throw Error(
    'The harness does not offer ' + model + '. Available models include ' +
      offered.slice(0, 12).join(', ') + '. Use list_models for the full list.',
  );
}
