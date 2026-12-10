import { clipActivity } from '../activity-labels.js';
import { agentForNativeTask } from './native-tasks.js';
import { color } from './colors.js';
import { agentRowElapsed, cells as rowCells, clip as rowClip } from './meter.js';
import { navigate, openPane, showAgent } from './pane-navigation.js';
import { updateAgentView } from './pane-data.js';
import { agentRoute, carrier, pending } from './run-reading.js';
import { S } from './state.js';
import { outcomeGlyph, outcomeLabel, outcomeState } from '../agent-status.js';
import { inProgressLabels } from './agent-outcome.js';
import { tokenTotal } from './usage-format.js';

const needsDeveloper = agent => agent.awaitingPermission ? 'Needs permission' : agent.awaitingAnswer ? 'Needs answer' : '';
const agentStatus = agent => needsDeveloper(agent) || inProgressLabels[outcomeState(agent.state)] || outcomeLabel(agent.state);
const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
export const agentTask = agent => clean(agent.summary) || rowClip(clean(agent.brief), 100);
// The host already draws a bullet. Use an additional glyph for a distinct state.
const agentGlyph = agent => needsDeveloper(agent) ? '▲' : outcomeGlyph(agent.state);
const agentDoing = agent => needsDeveloper(agent) || (agent.state === 'running' && clean(agent.activity)) || agentStatus(agent);

// AgentRow reports the top-level body width. Keep the parents of all native
// rows as they are rendered so every connector level can be subtracted.
const rowParents = new Map();
export function resetAgentRows() {
  rowParents.clear();
}
function rowDepth({id, parentId, rowIds}) {
  if (Array.isArray(rowIds)) {
    const live = new Set(rowIds);
    for (const existing of rowParents.keys()) if (!live.has(existing)) rowParents.delete(existing);
  }
  rowParents.set(id, parentId);
  const seen = new Set([id]);
  let depth = 0, parent = parentId;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    depth++;
    parent = rowParents.get(parent);
  }
  return depth;
}

export function drawAgentRow($, event, next) {
  const depth = rowDepth(event.props);
  const snapshot = agentForNativeTask(event.props.id);
  if (!snapshot) return next(event);
  // The same agent can have a newer turn on a different native task. Only
  // a poll of this exact turn can update this row.
  const matches = j => j.id === snapshot.id && j.turnId === snapshot.turnId;
  const live = S.loopAgents.find(matches), listed = S.agents.find(matches);
  const current = live || listed;
  const agent = pending(snapshot.state) ? { ...snapshot, ...current, awaitingAnswer: (current || snapshot).awaitingAnswer }
    : { ...snapshot, ...(current?.summary ? {summary:current.summary} : {}),
      ...(Number.isFinite(current?.usageTotal?.tokens) && !Number.isFinite(snapshot.usageTotal?.tokens) ? {usageTotal:current.usageTotal} : {}) };
  const ui = $.ui.resolve(event);
  const task = agentTask(agent), route = agentRoute(agent), detail = agentDoing(agent);
  let chosenRoute = route;
  const time = agentRowElapsed(pending(agent.state) && Number.isFinite(agent.started)
    ? Math.max(agent.elapsedMs ?? 0, Date.now() - agent.started) : agent.elapsedMs);
  const glyph = agentGlyph(agent);
  const pressable = event.surface === 'terminal';
  const count = tokenTotal(agent.usageTotal, pending(agent.state) ? '' : '? tok');
  let right = time + (count && count !== '–' ? ' · ↓ ' + count : '');
  const loud = Boolean(needsDeveloper(agent)) || agent.state === 'failed';
  const tone = needsDeveloper(agent) ? color.needsYou : agent.state === 'failed' ? color.failed
    : agent.state === 'done' ? color.done : color.dim;
  const text = (children, style) => ui.Text({children, ...style});
  const question = agent.state === 'running' && agent.awaitingAnswer && agent.asks ? 'Asks: ' + agent.asks : '';
  if (!pressable) {
    const lead = (glyph || route) && ui.Box({
      flexDirection:'row', gap:1, flexShrink:1, minWidth:0, alignItems:'center',
      children:[
        glyph && ui.Box({flexShrink:0, children:[text(glyph, {color:tone})]}),
        route && ui.Box({flexShrink:1, minWidth:0, children:[text(route, {color:color.dim, wrap:'truncate-end'})]}),
      ].filter(Boolean),
    });
    const row = ui.Box({
      flexDirection:'row', gap:2, alignItems:'center',
      children:[
        ui.Box({
          flexDirection:'row', gap:2, flexGrow:1, flexShrink:1, minWidth:0, alignItems:'center',
          children:[
            lead,
            task && ui.Box({flexShrink:1, minWidth:0, children:[text(task, {color:color.dim, wrap:'truncate-end'})]}),
            detail && ui.Box({flexShrink:loud ? 0 : 1, minWidth:0, children:[
              text(detail, {...(loud ? {weight:'bold', color:tone} : {color:color.body}), wrap:'truncate-end'}),
            ]}),
          ].filter(Boolean),
        }),
        right && ui.Box({flexShrink:0, children:[text(right, {color:color.dim, tabular:true})]}),
      ].filter(Boolean),
    });
    return question ? ui.Box({flexDirection:'column', children:[
      row, text(question, {wrap:'wrap', color:color.needsYou}),
    ]}) : row;
  }
  // Width is the top-level body width. The host clips at the edge and takes two cells
  // per nesting level for the connector.
  const room = Math.max(0, (event.props.columns ?? Infinity) - 2 * depth);
  let taskWidth = Math.min(rowCells(task), 40), routeWidth = Math.min(rowCells(route), 30);
  let detailWidth = Math.min(rowCells(detail), 34);
  let showGlyph = Boolean(glyph);
  const left = () => {
    const fields = [];
    if (showGlyph) fields.push({value:glyph, style:{color:tone}});
    const add = (value, style) => {
      if (!value) return;
      const separator = fields.length ? (fields.length === 1 && showGlyph ? ' ' : '  ') : '';
      fields.push({value:separator + value, style});
    };
    add(rowClip(chosenRoute, routeWidth), {color:color.dim});
    add(rowClip(task, taskWidth), {color:color.dim});
    add(rowClip(clipActivity(detail, detailWidth), detailWidth), loud ? {weight:'bold', color:tone} : {color:color.body});
    return fields;
  };
  const used = () => {
    const length = left().reduce((sum, field) => sum + rowCells(field.value), 0);
    return length + (length && right ? 2 : 0) + rowCells(right);
  };
  if (used() > room) right = rowClip(time, room);
  if (used() > room) {
    const name = carrier(agent);
    chosenRoute = {OpenCode:'OpenCd', Antigravity:'Agy'}[name] || name;
    routeWidth = Math.min(rowCells(chosenRoute), 12);
  }
  while (taskWidth > 10 && used() > room) taskWidth--;
  while (!needsDeveloper(agent) && detailWidth > 0 && used() > room) detailWidth--;
  if (used() > room) routeWidth = 0;
  while (taskWidth > 0 && used() > room) taskWidth--;
  while (detailWidth > 0 && used() > room) detailWidth--;
  if (used() > room) showGlyph = false;

  const fields = left();
  const leftSize = fields.reduce((sum, field) => sum + rowCells(field.value), 0);
  const pad = Number.isFinite(room) ? Math.max(0, room - leftSize - rowCells(right)) : (leftSize && right ? 2 : 0);
  const parts = [...fields.map(field => text(field.value, field.style)),
    right ? text(' '.repeat(pad) + right, {color:color.dim}) : null].filter(Boolean);
  const row = ui.Button({
    key:'open-agent-' + event.props.id, plain:true,
    label:[task, route, question || agentStatus(agent)].filter(Boolean).join(', '),
    children:parts,
    onPress:() => navigate($, async () => {
      showAgent($, agent, agent.awaitingAnswer ? 'answer' : '');
      await openPane($, true);
      await updateAgentView($);
    }),
  });
  return question ? ui.Box({flexDirection:'column', children:[
    row, text(question, {wrap:'wrap', color:color.needsYou}),
  ]}) : row;
}
