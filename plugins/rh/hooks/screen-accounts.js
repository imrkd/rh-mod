import { addAccountPane, manualSignIn } from './claude-accounts.js';
import { color } from './colors.js';
import { ledger, innerWidth, MARGIN } from './ledger.js';
import { S, redraw, setNotice } from './state.js';
import { act, navigate, leaveAccountForm, updateAccount, saveCurrentAccountName, removeCurrentAccountName, submitAccount, toggleHarness } from './pane-navigation.js';

async function copySignIn($, command, surface) {
  const result = await $.ui.copy({ text: command, surface });
  setNotice(result.isCopied ? 'Sign-in command copied.' : 'Select and copy the sign-in command above.');
}
function toggleManual($, draft) {
  draft.showManual = !draft.showManual;
  redraw($);
}

export function drawAddAccount($, ctx) {
  const { e, ui, field } = ctx;
  const draft = S.accountDraft;
  return addAccountPane(draft, { ui, field, width: e.props.bodyColumns, surface: e.surface }, {
    submit: () => act($, () => submitAccount($, draft)),
    back: () => navigate($, () => leaveAccountForm($, draft)),
    help: () => toggleManual($, draft),
    copy: press => act($, () => copySignIn($, draft.manual, press.surface)),
    alternate: () => { draft.linking = !draft.linking; setNotice(''); redraw($); },
  });
}

export function drawAccount($, ctx) {
  const { e, ui, field } = ctx;
  const { Box } = ui;
  const drawing = ledger(ui, innerWidth(e.props.bodyColumns), e.surface);
  const { text, section, link, dangerLink, aside, together } = drawing;
  const quiet = words => text(words, { color: color.dim, wrap: 'wrap' });
  const draft = S.accountDraft, account = draft.account;
  const update = action => () => act($, () => updateAccount($, draft, action));
  const save = draft.current ? () => act($, () => saveCurrentAccountName($, draft)) : update('rename');
  const confirm = value => {
    draft.confirmRemove = value;
    setNotice('');
    redraw($);
  };
  const disabled = Boolean(account?.disabled);
  const ready = account?.state === 'ready', changed = account?.state === 'login changed';
  return Box({ paddingX: MARGIN, flexDirection: 'column', gap: 1, children: [
    link('claude-back', '‹ Harnesses', () => navigate($, () => leaveAccountForm($, draft))),
    section(account?.name || S.currentAccountName || 'Current account', '', [
      aside(
        field('claude-name', 'Name', 'e.g. Work', draft.name, value => { draft.name = value; }, save),
        link('claude-save-name', 'Save', save),
      ),
      draft.current && S.currentAccountName && link('claude-remove-name', 'Remove name',
        () => act($, () => removeCurrentAccountName($, draft))),
      // The state, then the action that state calls for.
      account && (disabled
        ? together(
            text('Disabled', { color: color.dim }),
            link('claude-enable-' + account.id, 'Enable', () => act($, () => toggleHarness($, account))),
          )
        : together(
            ready ? text('Sign-in verified', { color: color.dim })
              : text(changed ? 'Sign-in changed' : 'Needs sign-in', { color: color.needsYou, weight: 'bold' }),
            !ready && link('claude-login-' + account.id, 'Sign in with Claude ›', update('login')),
            link('claude-check-' + account.id, 'Check again ›', update('check')),
          )),
      !disabled && changed && quiet('Sign back into the original account to use its saved assignments.'),
      ...(!disabled ? manualSignIn(draft, drawing, {
        help: () => toggleManual($, draft),
        copy: press => act($, () => copySignIn($, draft.manual, press.surface)),
      }) : []),
    ]),
    account && (draft.confirmRemove
      ? Box({ flexDirection: 'column', gap: 1, children: [
          Box({ flexDirection: 'column', children: [
            text('Remove ' + account.name + ' from Harnesses?', { color: color.heading, weight: 'bold', wrap: 'wrap' }),
            quiet('Running agents keep going and the Claude login stays on this computer.'),
          ] }),
          together(dangerLink('claude-confirm-remove', 'Remove account', update('forget')),
            link('claude-cancel-edit', 'Cancel', () => confirm(false))),
        ] })
      : dangerLink('claude-remove', 'Remove account…', () => confirm(true))),
  ].filter(Boolean) });
}
