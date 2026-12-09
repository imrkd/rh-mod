// Shared display state for this Claude session. Nothing here is durable.
//
// Each group of fields has one owning module that writes it. Other modules may
// read S to render screens or summaries, and call the owning module's operations
// (or setNotice below) to change state. Operational state such as timers,
// request counters, in-flight load maps and focus tracking lives privately in
// its owning module rather than in S.
//
// Ownership of S fields:
//   state.js            notice (via setNotice)
//   pane-navigation.js  screen, paneVisible, panePending, busy,
//                       showEarlierAgents, agentView (created/cleared; activity
//                       pages merged by pane-data.js; local fold/draft fields
//                       updated by screen-agent.js), agentStepsOpen, replyOpen,
//                       agentDraft, historyPreview, accountDraft (form fields
//                       edited by screen-accounts.js), permissionSettings,
//                       namedAgents, namedDraft, settingsLoading
//   pane-data.js        installed, configuredModels, agents, loopAgents,
//                       agentRefreshFailed, chatUsage, usageSample,
//                       claudeAccounts, currentAccountName

// Claude retains this placement ID when a pane is already open during a plugin reload.
export const PANE = 'rh-agents';
export const paneTabs = () => ['home', 'agents', 'settings'];

export const S = {
  // Navigation and chrome (pane-navigation.js; notice via state.js)
  screen: 'home',
  paneVisible: false,
  panePending: false,
  notice: '',
  busy: false,
  // Catalog (pane-data.js)
  installed: [],
  configuredModels: [],
  // Agents and active loop (pane-data.js; showEarlierAgents in pane-navigation.js)
  agents: [],
  showEarlierAgents: false,
  loopAgents: [],
  agentRefreshFailed: false,
  // The open agent: its record and steps, what is unfolded, and what is being typed to it (pane-navigation.js)
  agentView: undefined,
  agentStepsOpen: false,
  replyOpen: false,
  agentDraft: { answers: {}, steer: '', followUp: '' },
  // Usage, allowances and Claude accounts (pane-data.js)
  chatUsage: undefined,
  usageSample: { session: '', readings: [], at: 0 },
  claudeAccounts: [],
  currentAccountName: '',
  // Account, history and settings screens (pane-navigation.js)
  historyPreview: undefined,
  accountDraft: undefined,
  permissionSettings: undefined,
  namedAgents: undefined,
  namedDraft: undefined,
  settingsLoading: false,
};

export function setNotice(text) {
  S.notice = text || '';
}

export function redraw($) {
  return $.ui.invalidate('ui.render');
}
