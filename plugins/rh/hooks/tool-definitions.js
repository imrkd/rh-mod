import { effortLevels } from '../models.js';
import { namedEfforts } from './named-agent-store.js';

const string = { type: 'string' };
const summary = {type:'string', maxLength:100, description:'Short task title for the live subagent row, e.g. “Check the sandbox boundary”.'};
const agentId = { type: 'string', minLength: 1, description: 'Agent ID returned by an Agent launch or activity.' };
const expectedTurn = { type: 'integer', minimum: 1, description: 'Optional turn_id to guard against acting on a newer turn.' };
const agentReference = { agent_id: agentId };
const agentTurnReference = { ...agentReference, expected_turn: expectedTurn };
export const toolTitles = {
  list_models: 'List available models',
  launch_unlisted_agent: 'Launch an unlisted agent',
  message_agent: 'Message an agent',
  review_agent_permission: 'Review an agent permission',
  answer_agent: 'Answer an agent question',
  stop_agent: 'Stop an agent',
  discard_agent: 'Discard an agent',
  activity: 'Read project activity',
  open_view: 'Open an rh-mod view',
  create_named_agent: 'Create a named agent',
  read_quota: 'Read harness quota',
};
export const toolDefinitions = [
  [
    'list_models',
    'List models this project can reach, with exact harness, model ID and advertised effort levels. Optional name search or harness filter. Use next_offset as offset for another page. Use launch_unlisted_agent for a requested model that has no agent type. Discovery starts no agents.',
    { query: string, harness: string, offset: { type: 'integer', minimum: 0 } },
    [],
  ],
  [
    'launch_unlisted_agent',
    'Launch an rh-mod background agent from the main conversation. Use only for a model with no registered agent type, normally because the person explicitly named it. For a registered type use Agent. Pass the exact harness or account and model ID from list_models. The result returns to this conversation.',
    {
      harness: {type:'string', minLength:1, description:'Harness or saved Claude account from list_models.'},
      model: {type:'string', minLength:1, description:'Exact model ID from list_models, not a shortcut or display name.'},
      effort: {type:'string', enum:effortLevels, description:'Optional effort advertised for the model.'},
      prompt: {type:'string', minLength:1, description:'The assignment to give the agent.'},
      description: {...summary, minLength:1},
      isolation: {type:'string', enum:['worktree'], description:'Use a private harness worktree. Omit to use the project.'},
    },
    ['harness', 'model', 'prompt', 'description'],
  ],
  [
    'message_agent',
    'Use when there is no addressable Claude Code task for this rh-mod agent. Prefer SendMessage when you have its native agentId. This tool uses the rh-mod agent_id and must be called from the assigning main conversation. A live Codex, OpenCode or Antigravity turn can take a correction. A follow-up starts a new background task and can return its native_agent_id. Inspect activity before repeating an uncertain correction.',
    { ...agentReference, message: string, summary },
    ['agent_id', 'message'],
  ],
  [
    'review_agent_permission',
    'Show a waiting agent permission in this Claude chat and return the person’s selection. Call directly when an agent needs permission, including when the person asks to approve or reopen it. The dialog shows the action and offers the approval scopes and Deny. If unanswered, leave it pending until the person asks again.',
    agentReference, [],
  ],
  [
    'answer_agent',
    'Pass an answer to a waiting agent in the assigning chat. Answer from the assignment if it settles the question. Otherwise use AskUserQuestion, name the agent, and keep its options and descriptions. Do not decide for the person. Pass the request ID in question and one answer per individual question ID. Never use this tool for secret questions; have the person answer those in the rh-mod Agents pane. Use review_agent_permission for permissions.',
    {
      question: { type: 'string', description: 'Top-level question request ID from the agent question notice (question.id, not an individual question ID).' },
      answers: {
        type: 'array', minItems: 1,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Individual question ID from question.questions[].id.' },
            answer: string,
          },
          required: ['id', 'answer'],
          additionalProperties: false,
        },
      },
    },
    ['question','answers'],
  ],
  [
    'activity',
    'Use show=agents for this chat’s agents, usage for cumulative harness tokens by model, or summary for an assignment. Pass run to select its ID or exact assignment text. Use events for messages and observed skill access. Filter by agent_id or event kind. With agent_id, get the latest turn (or pass turn_id for an exact turn assigned by this conversation), including longest_silence_seconds when measured. Use show=turns for earlier turns.',
    {
      ...agentReference,
      turn_id: { type: 'integer', minimum: 1, description: 'Optional turn_id with agent_id to read an exact turn assigned by this conversation, including with full_answer.' },
      run: string,
      show: { enum: ['agents', 'summary', 'usage', 'events', 'turns'] },
      scope: { enum: ['chat', 'project'], description: 'For agents and usage. Defaults to this chat.' },
      kind: { enum: ['all', 'skills', 'messages', 'tools', 'permissions'] },
      offset: { type: 'integer', minimum: 0, description: 'With show=turns or show=events, continue at next_offset for an older page.' },
      full_answer: { type: 'boolean', description: 'With agent_id (and optional turn_id), return that turn’s full answer. If it exceeds the inline limit, open the local answer_file to read the complete text.' },
      wait_seconds: { type: 'integer', minimum: 0, maximum: 35 },
    },
    [],
  ],
  [
    'stop_agent',
    'Stop an agent without an addressable Claude Code task using its rh-mod agent_id from the assigning main conversation. Pass expected_turn to refuse stopping if a newer turn has started. For a live Agent task, prefer TaskStop with the native task ID. Independent agents continue. Any isolated edits remain outside the checkout and are recorded as partial work, marked work.incomplete.',
    agentTurnReference,
    ['agent_id'],
  ],
  [
    'discard_agent',
    'Permanently removes a finished or stopped agent’s worktree and branch using agent_id from the assigning main conversation. Pass expected_turn to refuse discarding if a newer turn has started. This cannot be undone. Use it when the person has rejected the agent’s proposal, or when edits were copied or squashed rather than merged into HEAD (merged branches clean up automatically). A branch that was moved or is checked out elsewhere is kept, and branchKept says so. Refused while the agent is running.',
    agentTurnReference,
    ['agent_id'],
  ],
  [
    'open_view',
    'Open a view in the Claude pane. Harnesses shows accounts and allowances. Agents shows current activity and results. With view=agents, agent_id opens that agent and its steps. Settings manages local controls.',
    {
      view: { enum: ['harnesses', 'agents', 'settings'] },
      ...agentReference,
    },
    ['view'],
  ],
  [
    'create_named_agent',
    'Only when the person explicitly asks, name their choice of harness or account, exact model and effort. No assignment starts and no instructions are saved. Use Agent with the returned type when appropriate. Change or delete a named agent in Settings.',
    {
      name: {type:'string', description:'Name the person chose. Spaces become hyphens in the agent type.'},
      harness: {type:'string', description:'Harness or Claude account as shown by list_models.'},
      model: {type:'string', description:'Exact model ID from list_models.'},
      effort: {type:'string', enum:namedEfforts, description:'The chosen effort, or default for the harness default.'},
    },
    ['name', 'harness', 'model', 'effort'],
  ],
  ['read_quota', 'Read reported allowance use, periods and reset times across connected harnesses.', {}, []],
];
