// One agent, in any state: what it is doing or what it replied, the work it did, and the
// actions its state calls for. `agentView` reads the gateway's agent and events, `agentPane`
// only draws, and `drawAgent` connects them to the pane.
import { activityKinds } from '../activity-kinds.js';
import { clipActivity, status } from '../activity-labels.js';
import { color } from './colors.js';
import { cells, elapsed, wrapLines } from './meter.js';
import { ledger, innerWidth, MARGIN } from './ledger.js';
import { carrier } from './run-reading.js';
import { agentModelDisplayName } from '../models.js';
import { agentTask } from './agent-row.js';
import { agentPhase, phaseLabel, phaseGlyph, plural } from './agent-outcome.js';
import { notePersonAction } from './person-actions.js';
import { PANE, S, setNotice } from './state.js';
import { earlierAgentActivity, sessionAction, refresh, updateAgentView } from './pane-data.js';
import { act, consumeFocus, markAgentFollowUpSent, navigate, openAgents, reviewPermission, toggleAgentReply, toggleAgentSteps } from './pane-navigation.js';
import { followUpAgent } from './native-task-controls.js';
import { tokenCells, tokenLabels, tokenTotal, unsplitNote } from './usage-format.js';

// A message longer than this many lines is folded, with a link to the rest.
export const REPLY_LINES = 40;
const two = (n) => String(n).padStart(2, '0');
const clock = (at) => { const d = new Date(at); return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()); };
const oneLine = (value) => String(value || '').replace(/\s+/g, ' ').trim();


const took = (ms) => (ms < 1000 ? '<1s' : elapsed(ms));
const changed = (lines) => (Number.isFinite(lines?.added) && Number.isFinite(lines?.removed) ? { added: '+' + lines.added, removed: '−' + lines.removed } : {});

// The gateway's totals as short rows. A row is drawn only for work the agent did, and a
// figure only when the gateway sent it: the harness did not report what is missing.
function tally(summary, outcomeFiles, multiTurn = false) {
  const did = (...actions) => actions.reduce((n, action) => n + (summary?.actions?.[action] || 0), 0);
  const files = multiTurn ? (summary?.filesEdited || outcomeFiles || 0) : (outcomeFiles || summary?.filesEdited || 0);
  const reads = did('read'), edits = did('edit', 'write', 'delete', 'move'), lines = changed(summary);
  return [
    (summary?.filesRead || reads) && { label: 'Read', value: summary?.filesRead ? plural(summary.filesRead, 'file') : plural(reads, 'time') },
    (files || edits || lines.added) && { label: 'Edited', value: files ? plural(files, 'file') : edits ? plural(edits, 'time') : '', ...lines },
    did('run', 'install') && { label: 'Ran', value: plural(did('run', 'install'), 'command') },
    did('search', 'list', 'web') && { label: 'Searched', value: plural(did('search', 'list', 'web'), 'time') },
    did('fetch') && { label: 'Fetched', value: plural(did('fetch'), 'page') },
    did('delegate', 'skill', 'plan', 'wait', 'tool', 'think') && { label: 'Other', value: plural(did('delegate', 'skill', 'plan', 'wait', 'tool', 'think'), 'step') },
  ].filter(Boolean);
}

export function agentView(agent, events = [], total = events.length, now = Date.now(), summary = null, turns = [], messages = new Map(), expanded = new Set()) {
  const phase = agentPhase(agent);
  const active = ['running', 'answer', 'permission'].includes(phase);
  const steps = events.filter(e => e.kind === 'tool-call');
  // The step still running is the newest one the gateway has no duration for.
  const running = active ? steps.findLast(e => e.step && e.step.ms === undefined && Number.isFinite(e.at)) : undefined;
  const doing = oneLine(agent.activity) || phaseLabel(agent);
  const outcomeFiles = Number.isFinite(agent.outcome?.files) && agent.outcome.files > 0 ? agent.outcome.files : 0;
  const ownedHere = agent.inSession !== false;
  const last = agent.turns?.at(-1);
  const model = agentModelDisplayName(agent.model);
  const headings = new Map(turns.map(turn => [turn.turnId, turn]));
  const seen = new Set();
  const log = [];
  const fullText = (id, body) => {
    const saved = messages.get(id);
    return expanded.has(id) && saved && saved.prefix === body ? saved.text : body;
  };
  for (const e of events) {
    const heading = headings.get(e.turnId);
    if (heading && !seen.has(e.turnId)) {
      seen.add(e.turnId);
      const id = 'turn-' + e.turnId;
      log.push({ id, kind: activityKinds[heading.kind] || heading.kind, body: fullText(id, heading.body),
        preview: heading.body, more: heading.more, message: heading.message, heading: true });
    }
    if (heading && ['assignment', 'follow-up'].includes(e.kind)) continue;
    log.push(e.kind === 'tool-call' ? {
      id: e.id, time: Number.isFinite(e.at) ? clock(e.at) : '',
      step: String(fullText(e.id, e.body) || ''), preview: e.body, more: e.more, message: e.message, running: e === running,
      took: e === running ? elapsed(now - e.at) : Number.isFinite(e.step?.ms) ? took(e.step.ms) : '',
      failed: e.step?.failed === true, ...changed(e.step),
      ...(e.step?.outputOmittedBytes ? {
        outputNote: 'Output was too large to show (' + e.step.outputOmittedBytes.toLocaleString('en-US') + ' bytes).',
      } : {}),
    } : {
      id: e.id, time: Number.isFinite(e.at) ? clock(e.at) : '',
      kind: activityKinds[e.kind] || e.kind, body: String(fullText(e.id, e.body) || ''),
      preview: e.body, more: e.more, message: e.message,
    });
  }
  return {
    id: agent.id,
    turnId: agent.turnId,
    phase,
    // The drawings mark an agent that needs the developer, and one that has ended.
    glyph: phase === 'running' ? '' : phaseGlyph(agent),
    title: agentTask(agent),
    // An agent on a saved Claude account says which.
    facts: [agent.account ? 'Claude · ' + agent.account : carrier(agent), model, phaseLabel(agent),
      elapsed(agent.elapsedMs),
      agent.turnCount > 1 && plural(agent.turnCount, 'turn')].filter(Boolean),
    tokens: agent.usageTotal && [tokenTotal(agent.usageTotal),
      ...tokenCells(agent.usageTotal).map((value, i) => value + ' ' + tokenLabels[i])].join(' · '),
    unsplitInput: agent.usageTotal?.unsplitInput,
    ownedHere,
    active,
    model,
    carrier: carrier(agent),
    // The gateway delivers a correction only to a live turn on these harnesses.
    steerable: phase === 'running' && agent.state === 'running' && ['Codex', 'OpenCode', 'agy'].includes(agent.adapter || agent.harness),
    question: phase === 'answer' && agent.question?.questions?.length
      ? {
          id: agent.question.id,
          isSecret: agent.question.questions.some(q => q.isSecret === true),
          items: agent.question.questions.map(q => {
            const options = Array.isArray(q.options)
              ? q.options
                  .filter(o => typeof o?.label === 'string' && o.label)
                  .map(o => ({ label: o.label, description: String(o.description || '') }))
              : [];
            return {
              id: q.id,
              ...(q.header ? { header: q.header } : {}),
              text: q.question,
              isSecret: q.isSecret === true,
              options,
              acceptsFreeText: q.acceptsFreeText ?? !options.length,
            };
          }),
        }
      : null,
    wants: phase === 'permission' ? oneLine(agent.wants) : '',
    now: phase === 'running' ? { label: doing, since: running && running.body.slice(0, 240) === doing ? elapsed(now - running.at) : '' } : null,
    reply: active ? '' : String(last?.reply || '').trim(),
    replyCut: !active && Boolean(last?.truncated || agent.partialOutputTruncated),
    // The whole of a reply cut at the size limit is in a local file, once the turn is done.
    replyFile: !active && phase === 'done' && last?.truncated ? last.turnId : undefined,
    // A turn of unknown outcome may have said something before the gateway lost it.
    partialOutput: phase === 'unknown' ? String(agent.partialOutput || '').trim() : '',
    // The result was not confirmed as delivered to the chat, so this screen is where it is.
    undelivered: !active && ['offering', 'saved'].includes(agent.returnState),
    // Why a turn ended without a result.
    ended: ['failed', 'stopped', 'unknown'].includes(phase)
      ? { label: phaseLabel(agent), error: oneLine(agent.error), failed: ['failed', 'unknown'].includes(phase) } : null,
    // The gateway also checks the agent's route, session and worktree.
    followUp: agent.canFollowUp === true,
    showWork: !agent.removalRequestedAt,
    steps: summary?.steps ?? steps.length,
    tally: tally(summary, outcomeFiles, agent.turnCount > 1),
    partial: total > events.length ? { shown: events.length, total } : null,
    reasoning: active ? oneLine(events.findLast(e => e.kind === 'commentary')?.body) : '',
    log,
  };
}

// Measure whether text exceeds REPLY_LINES at the given width without pre-wrapping what is drawn.
// When folded, trim excessive raw paragraphs or characters while letting the surface wrap natively.
function foldText(raw, width, open) {
  const source = String(raw || '').replace(/\r/g, '');
  if (!source) return { text: '', long: false, folded: false };
  const long = wrapLines(source, Math.max(8, width), REPLY_LINES + 1).length > REPLY_LINES;
  if (!long || open) return { text: source, long, folded: false };
  const paragraphs = source.split('\n');
  let clipped = paragraphs.length > REPLY_LINES ? paragraphs.slice(0, REPLY_LINES).join('\n') : source;
  const maxChars = Math.max(4000, REPLY_LINES * Math.max(80, width * 2));
  if (clipped.length > maxChars) clipped = clipped.slice(0, maxChars);
  return { text: clipped, long: true, folded: true };
}

// `fields` holds the inputs the caller built for this state: `answers` (one per question),
// `steer` and `followUp`. A missing one is not drawn.
export function agentPane(ui, view, actions, { width: paneWidth = 58, surface = 'terminal', stepsOpen = false, replyOpen = false,
  fields = {}, expanded = new Set() } = {}) {
  const width = innerWidth(paneWidth);
  const terminal = surface === 'terminal';
  const { Box } = ui;
  const { text, link, aside } = ledger(ui, width, surface);
  const block = (...parts) => Box({ flexDirection: 'column', children: parts.flat().filter(Boolean) });
  const indented = (value, props) => Box({ paddingLeft: 2, children: [text(value, { wrap: 'wrap', ...props })] });
  const tone = { permission: color.needsYou, answer: color.needsYou, done: color.done, failed: color.failed }[view.phase] || color.dim;
  const children = [link('back-to-agents', '‹ Agents', actions.back)];

  children.push(block(
    Box({ flexDirection: 'row', alignItems: 'flex-start', children: [
      view.glyph && Box({ flexShrink: 0, children: [text(view.glyph + ' ', { color: tone, weight: 'bold' })] }),
      Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [
        text(view.title, { size: 'heading', weight: 'bold', color: color.heading, wrap: 'wrap', maxLines: 2 }),
      ] }),
    ].filter(Boolean) }),
    text(view.facts.join(' · '), { color: color.dim, wrap: 'wrap', tabular: true }),
    view.tokens && text(view.tokens, { color: color.dim, wrap: 'wrap', tabular: true }),
    view.unsplitInput && text(unsplitNote, { color: color.dim, wrap: 'wrap' }),
    !view.ownedHere && text('Assigned from another chat.', { color: color.dim, wrap: 'wrap' }),
  ));

  // The subject of the screen: what it is doing, what it asks, what it wants, or how it ended.
  if (view.now) {
    const label = terminal
      ? clipActivity(view.now.label, Math.max(8, width - 5 - (view.now.since ? cells(view.now.since) + 2 : 0)))
      : view.now.label;
    children.push(Box({ flexDirection: 'row', gap: 2, alignItems: 'flex-start', children: [
      Box({ flexShrink: 0, children: [text('Now', { color: color.working, weight: 'bold' })] }),
      Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [text(label, { color: color.body, wrap: terminal ? 'truncate-end' : 'wrap' })] }),
      view.now.since && Box({ flexShrink: 0, children: [text(view.now.since, { color: color.working, tabular: true })] }),
    ].filter(Boolean) }));
  }
  if (view.phase === 'answer') {
    const hasChoices = view.question?.items.some(item => !item.isSecret && item.options?.length > 0);
    children.push(block(
      view.question?.isSecret && text('Secret answer — sent directly to the agent, never shared with Claude or stored.', { color: color.dim, wrap: 'wrap' }),
      view.question ? view.question.items.flatMap((item, i) => [
        text('“' + item.text + '”', { color: color.body, wrap: 'wrap' }),
        ...(!item.isSecret && item.options?.length ? item.options.map(option => indented(
          option.description
            ? [text(option.label, { color: color.body, weight: 'bold' }), text(' — ' + option.description, { color: color.dim })]
            : option.label,
          { color: color.body },
        )) : []),
        ...(Array.isArray(fields.answers?.[i]) ? fields.answers[i] : [fields.answers?.[i]]),
      ]) : text(status.answer + '.', { color: color.body, wrap: 'wrap' }),
      view.question && (!terminal || view.question.items.length > 1 || hasChoices) && fields.answers &&
        link('send-answers', view.question.items.length > 1 ? 'Send answers' : 'Send answer', actions.answer),
    ));
  }
  if (view.phase === 'permission')
    children.push(block(
      text(view.wants ? 'Wants: ' + view.wants : status.permission + '.', { color: color.body, wrap: 'wrap', maxLines: 4 }),
      view.ownedHere && link('review-permission', 'Review ›', actions.reviewPermission),
    ));
  if (view.ended && (view.ended.error || view.ended.failed))
    children.push(block(
      text(view.ended.label, { color: view.ended.failed ? color.failed : color.dim, weight: 'bold', wrap: 'wrap' }),
      view.ended.error && indented(view.ended.error, { color: view.ended.failed ? color.failed : color.body, maxLines: 4 }),
    ));
  if (!view.active && (view.reply || view.partialOutput || view.phase === 'done')) {
    const said = view.reply || view.partialOutput;
    const body = foldText(said, width - 2, replyOpen);
    children.push(block(
      text(view.reply || !view.partialOutput ? 'Reply' : 'Partial output', { color: color.dim }),
      said
        ? indented(body.text, { color: color.body, ...(body.folded ? { maxLines: REPLY_LINES } : {}) })
        : indented('No reply.', { color: color.dim }),
      view.replyCut && (!body.long || replyOpen) && indented('The full reply appears in the log.', { color: color.dim }),
      (body.long || view.replyFile !== undefined) && Box({ flexDirection: 'row', gap: 3, flexWrap: 'wrap', children: [
        body.long && link('agent-reply', replyOpen ? 'Show less ‹' : 'Show all ›', actions.toggleReply),
        view.replyFile !== undefined && link('copy-reply', 'Copy full reply file path', actions.copyReply),
      ].filter(Boolean) }),
    ));
  }
  if (view.undelivered)
    children.push(text('Chat delivery unconfirmed. The result is on this screen.', { color: color.stale, wrap: 'wrap' }));

  if (view.showWork) {
    const named = Math.max(0, ...view.tally.map(row => cells(row.label)));
    children.push(block(
      Box({ flexDirection: 'row', gap: 2, alignItems: 'center', children: [
        text(view.active ? 'So far' : 'Work', { color: color.dim }),
        view.steps > 0 && text(plural(view.steps, 'step'), { color: color.dim, tabular: true }),
      ].filter(Boolean) }),
      view.steps || view.tally.length || view.reasoning ? null
        : indented(view.active ? 'Waiting for the first step…' : 'No steps were recorded.', { color: color.dim }),
      view.tally.map(row => Box({ flexDirection: 'row', gap: 2, paddingLeft: 2, alignItems: 'center', children: [
        Box({ ...(terminal ? { width: named } : {}), flexShrink: 0, children: [text(row.label, { color: color.dim })] }),
        row.value && Box({ flexShrink: 0, children: [text(row.value, { color: color.body, tabular: true })] }),
        (row.added || row.removed) && Box({ flexDirection: 'row', gap: 1, flexShrink: 0, children: [
          row.added && text(row.added, { color: color.added, tabular: true }),
          row.removed && text(row.removed, { color: color.removed, tabular: true }),
        ].filter(Boolean) }),
      ].filter(Boolean) })),
      view.reasoning && indented('“' + view.reasoning + '”', { color: color.dim, italic: true, maxLines: 2 }),
      view.log.length > 0 && link('agent-steps', stepsOpen ? 'Hide steps ‹' : 'Show every step ›', actions.toggleSteps),
    ));
  }
  if (view.log.length && (stepsOpen || !view.showWork)) {
    // Narrow panes drop the clock, so the step and the time it took keep their room.
    const clocked = width >= 48;
    const clockWidth = 8;
    const lines = (entry) => (entry.added ? entry.added + ' ' + entry.removed : entry.failed ? 'failed' : '');
    const linesWidth = Math.max(0, ...view.log.map(entry => cells(lines(entry))));
    const tookWidth = Math.max(0, ...view.log.map(entry => cells(entry.took || '')));
    const linesCell = linesWidth ? linesWidth + (terminal ? 0 : 1) : 0;
    const tookCell = tookWidth ? tookWidth + (terminal ? 0 : 1) : 0;
    const stepRoom = Math.max(8, width - (clocked ? clockWidth + 2 : 0) - (linesCell ? linesCell + 2 : 0) - (tookCell ? tookCell + 2 : 0));
    const expand = (entry, long) => (long || entry.more) && link('message-' + entry.id,
      expanded.has(entry.id) ? 'Show less ‹' : 'Show all ›', () => actions.toggleMessage(entry));
    children.push(block(
      view.partial && link('earlier-activity', 'Show earlier ›', actions.earlier),
      view.log.map(entry => {
        if (entry.step === undefined) {
          const body = foldText(entry.body, width - 2, expanded.has(entry.id));
          return block(
            Box({ flexDirection: 'row', gap: 2, alignItems: 'center', children: [
              !entry.heading && clocked && entry.time && Box({ ...(terminal ? { width: clockWidth } : {}), flexShrink: 0,
                children: [text(entry.time, { color: color.dim, tabular: true })] }),
              text(entry.kind, { color: color.dim }),
            ].filter(Boolean) }),
            body.text && indented(body.text, { color: color.body, ...(body.folded ? { maxLines: REPLY_LINES } : {}) }),
            expand(entry, body.long),
          );
        }
        const step = foldText(entry.step, stepRoom, expanded.has(entry.id));
        return block(
          Box({ flexDirection: 'row', gap: 2, alignItems: 'flex-start', children: [
            clocked && (terminal || entry.time) && Box({ ...(terminal ? { width: clockWidth } : {}), flexShrink: 0,
              children: [entry.time ? text(entry.time, { color: color.dim, tabular: true }) : null].filter(Boolean) }),
            Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [
              text(step.text, { color: color.body, wrap: 'wrap', ...(step.folded ? { maxLines: REPLY_LINES } : {}) }),
            ] }),
            (terminal ? linesCell > 0 : Boolean(entry.added || entry.failed)) && Box({ flexDirection: 'row', ...(terminal ? { width: linesCell, justifyContent: 'flex-end' } : {}), flexShrink: 0, gap: 1, children: [
              entry.added ? text(entry.added, { color: color.added, tabular: true }) : entry.failed ? text('failed', { color: color.failed }) : null,
              entry.added ? text(entry.removed, { color: color.removed, tabular: true }) : null,
            ].filter(Boolean) }),
            (terminal ? tookCell > 0 : Boolean(entry.took)) && Box({ flexDirection: 'row', ...(terminal ? { width: tookCell, justifyContent: 'flex-end' } : {}), flexShrink: 0, children: [
              entry.took ? text(entry.took, { color: entry.running ? color.working : color.dim, tabular: true }) : null,
            ].filter(Boolean) }),
          ].filter(Boolean) }),
          entry.outputNote && indented(entry.outputNote, { color: color.dim }),
          expand(entry, step.long),
        );
      }),
    ));
  }

  const steerControl = fields.steer && (terminal ? fields.steer : aside(fields.steer, link('send-steer', 'Send', actions.steer)));
  const followUpControl = fields.followUp && (terminal ? fields.followUp : aside(fields.followUp, link('send-follow-up', 'Send', actions.followUp)));
  const footer = [
    view.phase === 'running' && view.ownedHere && (steerControl || text(
      view.steerable
        ? 'To steer this agent, tell Claude in this chat.'
        : 'Wait for the turn to finish, then follow up, or stop it.',
      { color: color.dim, wrap: 'wrap' },
    )),
    view.followUp && followUpControl,
    view.active && view.ownedHere && link('stop-agent', 'Stop', actions.stop),
  ].filter(Boolean);
  if (footer.length) children.push(block(footer));
  return Box({ flexDirection: 'column', gap: 1, paddingX: MARGIN, children });
}

// The inputs an agent's state calls for, built with the pane's own field so that each keeps
// the surface's look. `focusAnswer` puts the cursor in the first answer.
export function agentFields(view, field, draft, handlers, focusAnswer = false, select = undefined) {
  return {
    answers: view.phase === 'answer' && view.ownedHere && view.question
      ? view.question.items.map((item, i, items) => {
          const focus = focusAnswer && i === 0 ? { autoFocus: true } : {};
          const submit = i === items.length - 1 ? handlers.answer : undefined;
          const submitMeta = items.length === 1 ? { submitLabel: 'send' } : {};
          if (!item.isSecret && item.options?.length) {
            const current = draft.answers[item.id] || '';
            const isOption = item.options.some(option => option.label === current);
            const entries = [
              { value: '', label: 'Choose an option' },
              ...item.options.map(option => ({ value: option.label, label: option.label })),
            ];
            const choice = select
              ? select('answer-' + i, item.header || 'Answer', isOption ? current : '', entries,
                  (v) => { draft.answers[item.id] = v; }, focus)
              : null;
            if (!item.acceptsFreeText) return choice;
            const other = field('answer-other-' + i, 'Other', 'Or type your own answer', isOption ? '' : current,
              (v) => {
                if (v || !item.options.some(option => option.label === (draft.answers[item.id] || '')))
                  draft.answers[item.id] = v;
              }, submit, submitMeta);
            return [choice, other].filter(Boolean);
          }
          return field('answer-' + i, item.isSecret ? 'Secret' : 'Answer',
            item.isSecret ? 'Type secret answer' : 'Type your answer', draft.answers[item.id] || '',
            (v) => { draft.answers[item.id] = v; }, submit, { ...submitMeta, ...focus });
        })
      : null,
    steer: view.steerable && view.ownedHere
      ? field('steer-agent', 'Steer', 'Tell ' + (view.model || 'the agent') + ' what to change', draft.steer, (v) => { draft.steer = v; }, handlers.steer, { submitLabel: 'send' })
      : null,
    followUp: view.followUp
      ? field('follow-up', 'Follow up', 'Message ' + (view.model || 'the agent'), draft.followUp, (v) => { draft.followUp = v; }, handlers.followUp, { submitLabel: 'send' })
      : null,
  };
}

async function sendAnswer($, view) {
  const answers = view.question.items.map(item => {
    const raw = S.agentDraft.answers[item.id] || '';
    const exact = !item.isSecret && item.options?.some(option => option.label === raw);
    return { id: item.id, answer: exact ? raw : raw.trim() };
  });
  if (answers.some(item => !item.answer)) {
    const single = view.question.items.length === 1 ? view.question.items[0] : null;
    const message = answers.length > 1
      ? 'Answer each question.'
      : single && !single.isSecret && single.options?.length
        ? (single.acceptsFreeText ? 'Choose an option or type an answer.' : 'Choose an option.')
        : 'Type an answer.';
    throw Error(message);
  }
  const secret = view.question.isSecret === true;
  if (secret) S.agentDraft.answers = {};
  // Secret answers bypass answer_agent and SQLite, going straight to the runner's in-memory channel.
  await sessionAction($, secret ? 'answer-secret' : 'answer-agent', { question: view.question.id, answers });
  await notePersonAction($, view, 'Answered a question from', secret ? 'a secret answer, not shown' : answers.map(item => item.answer).join(' · '));
  S.agentDraft.answers = {};
  consumeFocus('answer-0');
  await refresh($);
  setNotice(secret ? 'Secret answer sent to ' + view.carrier + ' (not stored).' : 'Answer sent to ' + view.carrier + '.');
}
async function sendSteer($, view) {
  const message = S.agentDraft.steer.trim();
  if (!message) throw Error('Write what the agent should change.');
  const receipt = await sessionAction($, 'steer', { agentId: view.id, message });
  if (receipt.state === 'accepted') {
    S.agentDraft.steer = '';
    await notePersonAction($, view, 'Steered', message);
    setNotice('Sent to ' + view.carrier + '.');
    return;
  }
  if (receipt.state === 'inactive') {
    await refresh($);
    if (S.agentView?.agent?.canFollowUp && !S.agentDraft.followUp.trim()) {
      S.agentDraft.followUp = message;
      S.agentDraft.steer = '';
    }
    setNotice(receipt.detail || 'The turn had already finished. Send a follow-up instead.');
    return;
  }
  setNotice(receipt.detail || (
    ['pending', 'sending'].includes(receipt.state)
      ? 'Not confirmed by ' + view.carrier + ' yet. Check activity before sending again.'
      : 'Could not confirm delivery to ' + view.carrier + '.'
  ));
}
async function sendFollowUp($, view) {
  const message = S.agentDraft.followUp.trim();
  if (!message) throw Error('Enter a follow-up.');
  await followUpAgent($,view.id,message);
  await notePersonAction($, view, 'Sent a follow-up to', message);
  markAgentFollowUpSent(view.id);
  await updateAgentView($);
}
async function copyReplyPath($, view, surface) {
  const { path } = await sessionAction($, 'reply-file', { agentId: view.id, turnId: view.replyFile });
  const result = await $.ui.copy({ text: path, surface });
  setNotice(result.isCopied ? 'Full reply file path copied.' : path);
}

async function toggleLogMessage($, selected, entry) {
  if (selected.expanded.has(entry.id)) { selected.expanded.delete(entry.id); return; }
  if (entry.more && selected.messages.get(entry.id)?.prefix !== entry.preview) {
    let offset = entry.more;
    const pieces = [entry.preview];
    const { id, run } = selected.agent;
    do {
      const part = await sessionAction($, 'activity-message', { agentId: id, run: run || id, message: entry.message, offset });
      if (S.agentView !== selected) return;
      pieces.push(part.body);
      offset = part.next_offset;
    } while (offset !== undefined);
    selected.messages.set(entry.id, { prefix: entry.preview, text: pieces.join('') });
  }
  selected.expanded.add(entry.id);
}
async function stopAgent($, view) {
  await sessionAction($, 'stop', { agentId: view.id });
  await notePersonAction($, view, 'Stopped');
  await refresh($);
}

export function drawAgent($, ctx) {
  const { e, ui, field, select } = ctx;
  const selected = S.agentView;
  const { agent, events, turns, total, summary } = selected;
  const view = agentView(agent, events, total, Date.now(), summary, turns, selected.messages, selected.expanded);
  if (selected.scrollPending) {
    selected.scrollPending = false;
    $.clock.after(50, () => {
      if (S.screen === 'agent' && S.agentView === selected && selected.follow)
        return $.ui.scroll({ in: PANE, to: 'end' });
    });
  }
  if (selected.scrollEarlierPending) {
    selected.scrollEarlierPending = false;
    $.clock.after(50, () => {
      if (S.screen === 'agent' && S.agentView === selected && !selected.follow)
        return $.ui.scroll({ in: PANE, to: 'start' });
    });
  }
  if (view.phase !== 'answer') consumeFocus('answer-0');
  const fields = agentFields(view, field, S.agentDraft, {
    answer: () => act($, () => sendAnswer($, view)),
    steer: () => act($, () => sendSteer($, view)),
    followUp: () => act($, () => sendFollowUp($, view)),
  }, Boolean(view.phase === 'answer' && view.ownedHere && view.question) && consumeFocus('answer-0'), select);
  return agentPane(ui, view, {
    back: () => navigate($, () => openAgents($)),
    answer: () => act($, () => sendAnswer($, view)),
    steer: () => act($, () => sendSteer($, view)),
    followUp: () => act($, () => sendFollowUp($, view)),
    reviewPermission: () => navigate($, () => reviewPermission($, view.id)),
    toggleSteps: () => toggleAgentSteps($),
    earlier: () => { selected.follow = false; selected.scrollPending = false; return act($, () => earlierAgentActivity($)); },
    toggleMessage: entry => act($, () => toggleLogMessage($, selected, entry)),
    toggleReply: () => toggleAgentReply($),
    copyReply: (press) => act($, () => copyReplyPath($, view, press.surface)),
    stop: () => act($, () => stopAgent($, view)),
  }, { width: e.props.bodyColumns, surface: e.surface, stepsOpen: S.agentStepsOpen, replyOpen: S.replyOpen,
    fields, expanded: selected.expanded });
}
