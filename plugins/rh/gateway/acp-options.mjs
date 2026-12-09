import { selectAcpModel } from '../models.js';

function choices(option) {
  return (option?.options || []).flatMap((item) => (item.options ? choices(item) : [item]));
}

function unavailable(kind, desired, offered) {
  const list = [...new Set(offered)].slice(0, 12).join(', ');
  return Error(
    'The harness does not offer ' +
      kind +
      ' ' +
      desired +
      '.' +
      (list ? ' Available: ' + list + '.' : ''),
  );
}

export async function configureAcp(conn, session, offer, route) {
  let options = offer.configOptions || [];
  const findOption = (kind) =>
    options.find(
      (o) =>
        o.category === kind ||
        o.id === kind ||
        (kind === 'effort' && (o.category === 'thought_level' || o.id === 'thought_level')),
    );
  async function apply(kind, desired) {
    if (!desired) return;
    const option = findOption(kind);
    if (option) {
      if (option.currentValue === desired) return;
      const offered = choices(option).map((item) => item.value);
      if (offered.length && !offered.includes(desired)) throw unavailable(kind, desired, offered);
      const updated = await conn.request('session/set_config_option', {
        sessionId: session,
        configId: option.id,
        value: desired,
      });
      if (!updated.configOptions?.some((o) => o.id === option.id && o.currentValue === desired))
        throw Error('Harness did not confirm ' + kind + ' ' + desired + '.');
      // Selecting a model changes the thinking levels available for the next selection.
      options = updated.configOptions;
      return;
    }
    if (kind === 'effort')
      throw Error('This harness does not advertise an effort control for the selected model.');
    const offered = (offer.models?.availableModels || []).map((m) => m.modelId || m.id);
    if (!offered.includes(desired)) throw unavailable('model', desired, offered);
    if (offer.models.currentModelId !== desired)
      await conn.request('session/set_model', { sessionId: session, modelId: desired });
  }
  const picker = findOption('model');
  const current = picker?.currentValue || offer.models?.currentModelId;
  let offered = choices(picker);
  if (!picker || (route.adapter === 'OpenCode' && !offered.length && !picker.currentValue))
    offered = (offer.models?.availableModels || []).map((m) => ({
      value: m.modelId || m.id,
      name: m.name,
    }));
  if (
    current &&
    (offered.length || route.adapter === 'OpenCode') &&
    !offered.some((m) => m.value === current)
  )
    offered.unshift({ value: current });
  let { model, effort } = route;
  if (route.adapter === 'OpenCode' && route.provider)
    model = selectAcpModel(
      model,
      route.provider,
      offered.map((m) => m.value),
    );
  await apply('model', model);
  await apply('effort', effort);
  return model || findOption('model')?.currentValue || offer.models?.currentModelId;
}
