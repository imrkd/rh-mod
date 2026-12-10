import { clipActivity } from '../activity-labels.js';
import { color } from './colors.js';
import { cells, clip, elapsed, wrapLines } from './meter.js';
import { ledger, innerWidth, MARGIN } from './ledger.js';
import { agentRoute } from './run-reading.js';
import { isSecretQuestion } from './question-handoff.js';
import { agentTask } from './agent-row.js';
import { agentPhase, phaseGlyph, phaseLabel, finishedLine, ago } from './agent-outcome.js';
import { agentHandles, byAttention, waiting } from './agent-handles.js';
import { tokenTotal, turnsText } from './usage-format.js';
import { S } from './state.js';
import { bold, code } from './markdown.js';
import { navigate, openAgent, toggleEarlierAgents } from './pane-navigation.js';

export const NO_AGENTS = 'No agents yet. Ask Claude to start an agent.';
const tones = {permission:color.needsYou, answer:color.needsYou, running:color.working, done:color.done, failed:color.failed};
const actionsText = {answer:'Answer ›', review:'Review ›'};
const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim();

function agentRow(agent, handle, now) {
  const phase = agentPhase(agent), mine = agent.inSession !== false;
  const active = phase === 'running' || waiting(agent);
  const status = phaseLabel(agent);
  const secret = phase === 'answer' && Boolean(agent.awaitingSecretAnswer || isSecretQuestion(agent.question));
  const request = phase === 'answer'
    ? (agent.asks || agent.question?.questions?.map(q => q.question).join('\n\n') || '').trim()
    : oneLine(agent.wants);
  const block = waiting(agent) && (request ? (phase === 'answer' ? 'Asks: ' : 'Wants: ') + request : status);
  return {
    id:agent.id, handle, phase, active, block, secret, status,
    glyph:phaseGlyph(agent), title:agentTask(agent), route:agentRoute(agent), shortRoute:agentRoute(agent, true),
    time:active ? (agent.elapsedMs > 0 ? elapsed(agent.elapsedMs) : '') : ago(now - (agent.ended || agent.created)),
    tokens:tokenTotal(agent.usageTotal, '?'),
    activity:phase === 'running' ? (agent.state === 'running' && oneLine(agent.activity) || status) : '',
    outcome:active ? null : finishedLine(agent),
    action:mine && (phase === 'answer' ? 'answer' : phase === 'permission' ? 'review' : ''),
  };
}

export function agentsView(agents = [], now = Date.now(), usage) {
  const mine = agents.filter(agent => agent.inSession !== false);
  const handles = agentHandles(mine);
  const rows = mine.map(agent => agentRow(agent, handles.get(agent.id), now));
  const active = new Map(rows.filter(row => row.active).map(row => [row.id, row]));
  return {
    active:mine.filter(agent => active.has(agent.id)).sort(byAttention).map(agent => active.get(agent.id)),
    finished:rows.filter(row => !row.active),
    earlier:agents.filter(agent => agent.inSession === false).map(agent => agentRow(agent, '', now)),
    usage,
  };
}

const chatTotal = (usage, width = Infinity) => {
  if (!usage?.turns) return '';
  const base = 'This chat · ' + tokenTotal(usage, '? tok');
  const turns = base + ' · ' + turnsText(usage.turns);
  const detailed = turns + ' · /rh usage for models';
  return [detailed, turns, base].find(line => cells(line) <= width) || base;
};
const sentence = item => item.block || item.activity ||
  [item.outcome.lead, item.outcome.reason, item.outcome.tail].join('');

export function agentsPane(ui, view, actions, {width:paneWidth = 58, surface = 'terminal', placement = 'dock', viewport, showEarlier = false} = {}) {
  const width = innerWidth(paneWidth);
  const terminal = surface === 'terminal';
  const {Box, Button} = ui;
  const {text, section, link, aside} = ledger(ui, width, surface);
  const all = [...view.active, ...view.finished, ...(showEarlier ? view.earlier : [])];
  const wide = terminal ? paneWidth >= 102 : placement === 'full' && paneWidth >= 102;
  const timeWidth = Math.max(0, ...all.map(row => cells(row.time)));
  const tokenWidth = wide ? Math.max(0, ...all.map(row => cells(row.tokens))) : 0;
  const titleWidth = Math.min(30, Math.max(0, ...all.map(row => cells(row.title))));
  const routeWidth = Math.min(28, Math.max(0, ...all.map(row => cells(row.route))));
  const pad = n => ' '.repeat(Math.max(0, n));
  function draw(item) {
    const tone = tones[item.phase] || color.dim;
    const detailWidth = width - 2;
    if (!terminal) {
      const button = Button({key:'agent-' + item.id, plain:true, label:[item.title, item.route, item.status].filter(Boolean).join(', '),
        onPress:() => actions.open(item.id), children:[
          text(item.glyph + ' ', {color:tone}), text(item.title, {weight:'bold', color:color.heading}),
        ]});
      const route = wide ? item.route : placement !== 'widget' ? item.shortRoute : '';
      const trailing = [
        wide && item.tokens && text(item.tokens, {color:color.dim, tabular:true}),
        item.time && text(item.time, {color:color.dim, tabular:true}),
      ].filter(Boolean);
      const heading = wide
        ? Box({flexDirection:'row', gap:2, alignItems:'flex-start', children:[
            Box({flexGrow:1, flexShrink:1, minWidth:0, children:[button]}),
            route && Box({flexShrink:1, minWidth:0, children:[text(route, {color:color.dim})]}),
            trailing.length && Box({flexDirection:'row', gap:2, flexShrink:0, alignItems:'center', children:trailing}),
          ].filter(Boolean)})
        : trailing.length
          ? aside(button, Box({flexDirection:'row', gap:2, alignItems:'center', children:trailing}), 'flex-start')
          : button;
      const routeRow = !wide && route && Box({paddingLeft:2, children:[text(route, {color:color.dim})]});
      if (item.block) {
        const action = item.action ? actionsText[item.action] : '';
        const body = action
          ? aside(text(item.block, {color:color.body, wrap:'wrap'}),
              link(item.action + '-' + item.id, action, () => actions[item.action](item.id)), 'flex-start')
          : text(item.block, {color:color.body, wrap:'wrap'});
        return Box({flexDirection:'column', children:[heading, routeRow, Box({paddingLeft:2, children:[body]})].filter(Boolean)});
      }
      if (item.outcome) {
        const {lead, reason, tail} = item.outcome;
        return Box({flexDirection:'column', children:[heading, routeRow,
          Box({paddingLeft:2, children:[text([lead.trimEnd() + (reason ? ' ' + reason : ''), tail].join(''),
            {color:item.phase === 'failed' ? tone : color.dim, wrap:'wrap'})]})].filter(Boolean)});
      }
      return Box({flexDirection:'column', children:[heading, routeRow,
        item.activity && placement !== 'widget' && Box({paddingLeft:2, children:[text(item.activity, {color:color.body, wrap:'wrap'})]}),
      ].filter(Boolean)});
    }
    const last = [tokenWidth ? pad(tokenWidth - cells(item.tokens)) + item.tokens : '',
      timeWidth ? pad(timeWidth - cells(item.time)) + item.time : ''].filter(Boolean).join('  ');
    const room = width - 2 - (last ? cells(last) + 2 : 0);
    const route = wide ? clip(item.route, routeWidth) :
      paneWidth >= 40 ? clip(item.shortRoute, Math.max(0, room - Math.min(10, cells(item.title)) - 2)) : '';
    const titleRoom = wide ? titleWidth : Math.max(1, room - (route ? cells(route) + 2 : 0));
    const title = clip(item.title, titleRoom);
    const gap = pad(titleRoom - cells(title) + 2);
    const detailRoom = Math.max(0, room - titleWidth - routeWidth - 4);
    const inline = wide && !item.block && cells(sentence(item)) <= detailRoom ? sentence(item) : '';
    const heading = Button({key:'agent-' + item.id, plain:true, label:[item.title, item.route, item.status].filter(Boolean).join(', '),
      onPress:() => actions.open(item.id), children:[
        text(item.glyph + ' ', {color:tone}), text(title, {weight:'bold', color:color.heading}),
        (route || wide) && text(gap + route, {color:color.dim}),
        wide && text(pad(routeWidth - cells(route) + 2) + inline + pad(detailRoom - cells(inline)), {color:item.phase === 'failed' ? tone : item.activity ? color.body : color.dim}),
        last && text((route || wide ? '  ' : gap) + last, {color:color.dim}),
      ].filter(Boolean)});

    if (inline) return heading;
    if (item.block) {
      const lines = wrapLines(item.block, detailWidth);
      const action = item.action ? actionsText[item.action] : '';
      if (action && cells(lines.at(-1)) + 2 + cells(action) > detailWidth) lines.push('');
      return Box({flexDirection:'column', children:[heading, ...lines.map((line, i) => {
        const button = action && i === lines.length - 1;
        return Box({paddingLeft:2, flexDirection:'row', children:[
          text((line + (button ? pad(detailWidth - cells(line) - cells(action)) : '')) || ' ', {color:color.body}),
          button && link(item.action + '-' + item.id, action, () => actions[item.action](item.id)),
        ].filter(Boolean)});
      })]});
    }
    if (item.outcome) {
      const {lead, reason, tail} = item.outcome;
      const shortReason = reason && cells(lead + reason + (tail || '')) > detailWidth
        ? clip(reason, Math.max(0, detailWidth - cells(lead + (tail || '')))) : reason;
      return Box({flexDirection:'column', children:[heading,
        Box({paddingLeft:2, children:[text([lead.trimEnd() + (shortReason ? ' ' + shortReason : ''), tail].join(''),
          {color:item.phase === 'failed' ? tone : color.dim, wrap:'wrap'})]})]});
    }
    return Box({flexDirection:'column', children:[heading,
      item.activity && paneWidth >= 32 && text('  ' + clip(clipActivity(item.activity, detailWidth), detailWidth), {color:color.body}),
    ].filter(Boolean)});
  }
  const total = chatTotal(view.usage, terminal ? width : Infinity);
  const children = [
    view.active.length && section('Active', String(view.active.length), view.active.map(draw)),
    view.finished.length && section('Finished', String(view.finished.length), view.finished.map(draw)),
    !view.active.length && !view.finished.length && text(NO_AGENTS, {color:color.dim, wrap:'wrap'}),
    total && text(total, {color:color.dim, wrap:'wrap', tabular:true}),
    view.earlier.length && Box({flexDirection:'column', children:[
      link('earlier-agents', showEarlier ? 'Hide earlier project work ‹' : 'Show earlier project work ›', actions.toggleEarlier),
      ...(showEarlier ? view.earlier.map(draw) : []),
    ]}),
  ].filter(Boolean);
  return Box({flexDirection:'column', gap:1, paddingX:MARGIN, children});
}

export function agentsSummary(view, {markdown = false} = {}) {
  const parts = [];
  const waiting = view.active.filter(item => item.phase === 'answer' || item.phase === 'permission');
  const running = view.active.filter(item => item.phase === 'running');
  const formatRow = item => {
    const detail = item.secret ? 'Waiting for a secret answer (open /rh agents to answer in the pane)' : sentence(item);
    if (!markdown)
      return [item.glyph + ' ' + item.title, item.route, detail, item.time, item.handle].filter(Boolean).join(' · ');
    const head = '- ' + [item.glyph + ' ' + bold(item.title), code(item.handle), item.route, item.time].filter(Boolean).join(' · ');
    return detail ? head + '\n  ' + detail : head;
  };
  if (markdown) {
    for (const [name, rows] of [['Waiting', waiting], ['Running', running], ['Finished', view.finished]]) {
      if (!rows.length) continue;
      parts.push(bold(name + ' (' + rows.length + ')') + '\n' + rows.map(formatRow).join('\n'));
    }
  } else {
    for (const [name, rows] of [['Active', view.active], ['Finished', view.finished]]) {
      if (!rows.length) continue;
      parts.push(name + ' (' + rows.length + ')\n' + rows.map(formatRow).join('\n'));
    }
  }
  if (!parts.length) parts.push(NO_AGENTS);
  const total = chatTotal(view.usage);
  if (total) parts.push(total);
  if (view.active.length) parts.push((markdown ? code('/rh stop <handle>') : '/rh stop <handle>') +
    ' stops an agent. Use ' + (markdown ? code('/rh permissions') : '/rh permissions') + ' to review requests or reply in chat to answer.');
  return parts.join('\n\n');
}

// The Agents list as text, for a host that does not place the pane.
export const readAgentsSummary = () => agentsSummary(agentsView(S.agents, Date.now(), S.chatUsage));

export function drawAgents($, ctx) {
  const {e, ui} = ctx;
  return agentsPane(ui, agentsView(S.agents, Date.now(), S.chatUsage), {
    open:id => navigate($, () => openAgent($, id)),
    answer:id => navigate($, () => openAgent($, id, 'answer')),
    review:id => navigate($, () => openAgent($, id, 'review')),
    toggleEarlier:() => toggleEarlierAgents($),
  }, {width:e.props.bodyColumns, surface:e.surface, placement:e.props.placement, viewport:e.viewport, showEarlier:S.showEarlierAgents});
}
