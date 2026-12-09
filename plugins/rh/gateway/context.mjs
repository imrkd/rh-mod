import { realpath } from 'node:fs/promises';
import { installedHarnesses } from './installed.mjs';
import { namedModels } from '../models.js';
import { agyPicker, openCodeConfig, codexCache } from './model-list.mjs';
const root = await realpath(process.cwd());
export async function catalog(profiles = [], includeAgyPicker = false, disabled, auth) {
  const entries = (await installedHarnesses()).map((entry) => {
    const off = Boolean(disabled?.isHarnessDisabled(entry.name));
    const signedOut = !off && Boolean(entry.found && auth?.isSignedOut(entry.name));
    return {
      ...entry,
      ...(off ? { disabled: true } : {}),
      ...(signedOut ? { signedOut: true } : {}),
    };
  });
  const claude = entries.find((h) => h.name === 'Claude');
  for (const p of profiles) {
    const off = Boolean(p.disabled || disabled?.isAccountDisabled(p.id));
    if (p.state === 'ready' || p.state === 'needs sign-in' || off)
      entries.push({
        name: p.name,
        adapter: 'Claude',
        profileId: p.id,
        found: p.state === 'ready' && !!claude?.found,
        ...(off ? { disabled: true } : {}),
        ...(!off && p.state === 'needs sign-in' ? { signedOut: true } : {}),
      });
  }
  const models = ['sonnet', 'opus', 'haiku', 'fable'].map((model) => ({
    adapter: 'Claude',
    model,
  }));
  if (!disabled?.isHarnessDisabled('agy') && !auth?.isSignedOut('agy')) {
    for (const { id, harness } of namedModels.filter((entry) => entry.harness === 'agy'))
      models.push({ adapter: harness, model: id });
  }
  const [openCode, codex] = await Promise.all([
    disabled?.isHarnessDisabled('OpenCode') || auth?.isSignedOut('OpenCode') ? [] : openCodeConfig(root),
    disabled?.isHarnessDisabled('Codex') || auth?.isSignedOut('Codex') ? [] : codexCache(),
  ]);
  for (const row of openCode) models.push({ adapter: 'OpenCode', model: row.model });
  for (const row of codex) models.push({ adapter: 'Codex', model: row.model });
  const data = { harnesses: entries, models };
  if (
    includeAgyPicker &&
    !disabled?.isHarnessDisabled('agy') &&
    entries.some((entry) => entry.name === 'agy' && entry.found)
  ) {
    data.agyPicker = await agyPicker();
    if (data.agyPicker.signedOut) auth?.set('agy', 'signed out');
    else if (data.agyPicker.models?.length) auth?.set('agy', 'ready');
  }
  return data;
}
