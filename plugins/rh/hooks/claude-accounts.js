// What the Add account and Account screens share: the Add account form, and the help offered
// when Claude's sign-in page did not open.
import { color } from './colors.js';
import { ledger, innerWidth, MARGIN } from './ledger.js';

// What to do once sign-in has started. `control` is the link on the screen that shows this.
export const signInNotice = control => 'Finish sign-in in your browser, then choose ' + control + '.';

// The command that starts sign-in by hand, kept folded until asked for.
export function manualSignIn(draft, { text, link }, actions) {
  if (!draft.manual) return [];
  return [
    link('claude-login-help', 'Browser didn’t open? ›', actions.help),
    draft.showManual && text(draft.manual, { color: color.body, wrap: 'wrap' }),
    draft.showManual && link('claude-copy-login', 'Copy command ›', actions.copy),
  ];
}

export function addAccountPane(draft, { ui, field, width, surface }, actions) {
  const drawing = ledger(ui, innerWidth(width), surface);
  const { text, section, link, together } = drawing;
  const { submit } = actions;
  const step = draft.linking ? '' : draft.attempt ? 'Step 2 of 2' : 'Step 1 of 2';
  const next = draft.attempt ? 'Check sign-in' : draft.linking ? 'Link folder' : 'Sign in with Claude';
  return ui.Box({ flexDirection: 'column', gap: 1, paddingX: MARGIN, children: [
    link('claude-back', '‹ Harnesses', actions.back),
    section(draft.linking ? 'Link a Claude account' : 'Add account', step, [
      field('claude-name', 'Account name', 'e.g. Work', draft.name, value => { draft.name = value; },
        draft.linking ? undefined : submit),
      draft.linking && field('claude-directory', 'Claude profile folder', '~/.claude-work', draft.directory,
        value => { draft.directory = value; }, submit),
      draft.attempt && text(signInNotice('Check sign-in'), { color: color.dim, wrap: 'wrap' }),
      together(link('claude-connect', next + ' ›', submit), link('claude-cancel', 'Cancel', actions.back)),
      ...manualSignIn(draft, drawing, actions),
    ]),
    !draft.attempt && link('claude-existing', (draft.linking ? 'Use a new sign-in' : 'Use an existing folder') + ' ›', actions.alternate),
  ].filter(Boolean) });
}
