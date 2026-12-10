import { S } from './state.js';
import { agentModelDisplayName, harnessDisplayName } from '../models.js';
import { relativePath } from '../activity-labels.js';
import { color } from './colors.js';
import { ledger, innerWidth, MARGIN } from './ledger.js';
import { openSettings, act, navigate, clearHistory, openHistory, consumeFocus, finishNamedAgentEdit, revokePermissionGrant, setNamedDraft } from './pane-navigation.js';
import { modelEffortChoices } from './named-agent-store.js';
import { deleteNamedAgent, readNamedAgents, saveNamedAgent } from './named-agents.js';

const count = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);

export function drawClearHistory($, ctx) {
  const { e, ui } = ctx;
  const { text, link, dangerLink, section } = ledger(ui, innerWidth(e.props.bodyColumns), e.surface);
  const say = (words, tone = color.dim) => text(words, { color: tone, wrap: 'wrap' });
  const h = S.historyPreview;
  return ui.Box({ flexDirection: 'column', gap: 1, paddingX: MARGIN, children: [
    link('cancel-history', '‹ Settings', () => navigate($, () => openSettings($))),
    section('Clear project history', '', [
      say(h.project, color.body),
      say(h.agents > 0 ? count(h.agents, 'agent') + ' and ' + count(h.turns, 'turn') + ' recorded.' : 'No agents recorded.'),
      h.agents > 0 && say('This removes the saved assignments, replies, events and usage for this project.'),
      h.busy && say('Finish or stop active assignments first.', color.body),
    ]),
    !h.busy && h.agents > 0 && dangerLink('confirm-history', 'Clear this project’s history ›', () => act($, () => clearHistory($))),
  ].filter(Boolean) });
}

function drawNamedAgents($, ctx, {text, link, dangerLink, section, aside, together}) {
  const {ui, field, select} = ctx;
  const data = S.namedAgents;
  const draft = S.namedDraft;
  const change = value => setNamedDraft($, value);
  const quiet = words => text(words, {color:color.dim, wrap:'wrap'});
  if (!data) return section('Named agents', '', [quiet(S.settingsLoading ? 'Loading…' : 'Could not read named agents. Reopen Settings to retry.')]);
  const routeKey = row => row.profileId ? 'account:' + row.profileId : 'harness:' + (row.harness || row.account);
  const options = new Map(data.models.map(row => [routeKey(row), {value:routeKey(row), label:harnessDisplayName(row.harness)}]));
  const rows = data.rows.map(row => {
    if (draft?.original === row.name) return null;
    const summary = [row.account, agentModelDisplayName(row.model), row.effort + ' effort'].filter(Boolean).join(' · ');
    const issue = row.disabled ? 'Disabled' : row.signedOut ? 'Signed out' : !row.available ? 'Unavailable' : row.invalidEffort ? 'Effort not offered — edit to fix' : '';
    const left = ui.Box({flexDirection:'column', children:[
      text(row.name, {weight:'bold', color:color.heading, wrap:'wrap'}),
      issue
        ? text([summary, text(' · ' + issue, {color:row.disabled ? color.dim : color.needsYou})], {color:color.dim, wrap:'wrap'})
        : quiet(summary),
    ]});
    const action = link('named-agent-' + row.name, 'Edit ›', () => change({
      original:row.name, name:row.name, route:routeKey(row), harness:row.account,
      profileId:row.profileId, model:row.model, effort:row.effort, disabled:row.disabled, signedOut:row.signedOut, version:data.version,
    }));
    return aside(left, action, 'flex-start');
  });
  if (draft) {
    const models = data.models.filter(row => routeKey(row) === draft.route);
    const model = models.find(row => row.model === draft.model);
    const effortChoices = modelEffortChoices(model);
    const invalidEffort = Boolean(model && !effortChoices.includes(draft.effort));
    const effortOptions = [
      ...(invalidEffort ? [{value:draft.effort, label:draft.effort + ' (not offered)'}] : []),
      ...effortChoices.map(value => ({value, label:value})),
    ];
    const done = work => act($, async () => {
      await work();
      finishNamedAgentEdit(await readNamedAgents($));
    });
    const save = () => done(() => saveNamedAgent($, draft, draft.original, draft.version));
    const remove = () => done(() => deleteNamedAgent($, draft.original, draft.version));
    const harnessOptions = [
      {value:'', label:'Choose a harness or account'},
      ...(draft.route && !options.has(draft.route) ? [{
        value:draft.route,
        label:(draft.harness ? harnessDisplayName(draft.harness) : 'Saved route') + ' (' + (draft.disabled ? 'disabled' : draft.signedOut ? 'signed out' : 'unavailable') + ')',
      }] : []),
      ...options.values(),
    ];
    const unavailableStatus = draft.disabled ? 'Disabled'
      : draft.signedOut ? 'Signed out'
      : (draft.route && !models.length) || draft.model ? 'Unavailable' : '';
    const editor = [
      field('named-name', 'Name', 'e.g. reviewer', draft.name, value => { draft.name = value; }, undefined, consumeFocus('named-name') ? {autoFocus:true} : {}),
      options.size ? select('named-harness', 'Harness or account', draft.route, harnessOptions, value => {
        const selected = data.models.find(row => routeKey(row) === value);
        const savedRow = !selected && value ? data.rows.find(row => routeKey(row) === value) : undefined;
        const disabled = !selected && Boolean(value && (data.disabled?.includes(value) || savedRow?.disabled));
        const signedOut = !selected && !disabled && value ? (data.signedOutTargets?.[value] || savedRow?.signedOut || '') : '';
        Object.assign(draft, {
          route: value,
          harness: selected?.harness || (!selected && value ? (data.disabledNames?.[value] || savedRow?.account || savedRow?.harness) : undefined),
          profileId: selected?.profileId || savedRow?.profileId,
          model: '',
          effort: 'default',
          disabled,
          signedOut,
        });
      }) : quiet('No available models. Check your harnesses.'),
      models.length ? select('named-model', 'Model', draft.model, [
        {value:'', label:'Choose a model'}, ...models.map(row => ({value:row.model, label:row.name || row.model})),
      ], value => { draft.model = value; draft.effort = 'default'; }) : null,
      invalidEffort && text('“' + draft.effort + '” effort is not offered by this model. Choose ' + effortChoices.join(', ') + '.', {color:color.needsYou, wrap:'wrap'}),
      model ? select('named-effort', 'Effort', draft.effort, effortOptions,
        value => { draft.effort = value; }) : (unavailableStatus && quiet([draft.model && draft.model + ' · ' + draft.effort + ' effort', unavailableStatus].filter(Boolean).join(' · '))),
      draft.confirmDelete ? together(quiet('Delete ' + draft.original + '?'),
        dangerLink('named-confirm-delete', 'Delete', remove),
        link('named-keep', 'Keep', () => change({...draft, confirmDelete:false}))) :
        together(model && link('named-save', 'Save', save), link('named-cancel', 'Cancel', () => change(undefined)),
          draft.original && dangerLink('named-delete', 'Delete…', () => change({...draft, confirmDelete:true}))),
    ];
    rows.push(ui.Box({flexDirection:'column', gap:1, children:editor.filter(Boolean)}));
  } else {
    if (!rows.length) rows.push(quiet('No named agents.'));
    rows.push(link('named-add', 'Add named agent ›', () => change({name:'', route:'', model:'', effort:'default', version:data.version})));
  }
  return section('Named agents', String(data.rows.length), [ui.Box({flexDirection:'column', gap:1, children:rows.filter(Boolean)})]);
}

// The gateway labels a grant made under a harness's own profile “Default Codex profile” and so
// on (gateway/agent-permissions.mjs). That label says nothing the harness name has not.
const defaultProfile = label => /^Default \S+ profile$/.test(label || '');
// Which harness and profile a grant covers, and where. A folder inside the project is named from the project root.
export function grantLine(grant, project) {
  const who = [...new Set([harnessDisplayName(grant.adapter), defaultProfile(grant.label) ? '' : grant.label].filter(Boolean))];
  return [...who, 'every request', grant.project === project ? 'this project' : relativePath(grant.project, project)].join(' · ');
}

export function drawSettings($, ctx) {
  const { e, ui } = ctx;
  const width = innerWidth(e.props.bodyColumns);
  const drawing = ledger(ui, width, e.surface);
  const { text, link, dangerLink, section, aside } = drawing;
  const quiet = words => text(words, { color: color.dim, wrap: 'wrap' });
  const permissions = S.permissionSettings;
  const grants = (permissions?.grants || []).map(grant =>
    aside(
      text(grantLine(grant, permissions.project), { color: color.body, wrap: 'wrap' }),
      link('revoke-' + grant.id, 'Revoke ›', () => act($, () => revokePermissionGrant($, permissions, grant.id))),
    ));
  const historyCaption = quiet('Saved assignments, replies and usage for this project.');
  const historyAction = dangerLink('project-history-settings', 'Clear project history…', () => act($, () => openHistory($)));
  return ui.Box({ flexDirection: 'column', gap: 1, paddingX: MARGIN, children: [
    drawNamedAgents($, ctx, drawing),
    section('Standing permissions', permissions ? String(permissions.grants.length) : '', [
      grants.length ? ui.Box({ flexDirection: 'column', gap: 1, children: grants }) : null,
      permissions && !permissions.grants.length && quiet('No standing permissions.'),
      !permissions && quiet(S.settingsLoading ? 'Loading…' : 'Could not read standing permissions. Reopen Settings to retry.'),
    ]),
    section('Project history', '', width >= 72
      ? [aside(historyCaption, historyAction)]
      : [historyCaption, historyAction]),
  ] });
}
