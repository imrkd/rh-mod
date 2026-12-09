// Observe how the installed engine arbitrates native permission and model question dialogs.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTerminal } from './support/terminal.mjs';
import { which } from './support/processes.mjs';
import { startProbeModel } from './support/permission-probe-model.mjs';

const base = mkdtempSync(join(tmpdir(), 'rh-permission-dialogs-'));
const model = await startProbeModel({ requests: join(base, 'model.jsonl') });
try {
  for (const scenario of ['permissions', 'claude']) {
    const home = join(base, scenario), project = join(home, 'project'), plugin = join(home, 'probe');
    const log = join(home, 'asks.jsonl');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(project);
    mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
    mkdirSync(join(plugin, 'hooks'));
    writeFileSync(join(home, '.claude/.claude.json'), JSON.stringify({ hasCompletedOnboarding: true,
      customApiKeyResponses: { approved: ['sk-local-ui-fixture'], rejected: [] },
      projects: { [project]: { hasTrustDialogAccepted: true } },
    }));
    writeFileSync(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'probe', version: '1.0.0' }));
    writeFileSync(join(plugin, 'hooks/hooks.json'), JSON.stringify({ modules: ['./probe.js'] }));
    writeFileSync(join(plugin, 'hooks/probe.js'), `
const log = ($, name, outcome) => $.process.run(['node', '-e',
  'require("fs").appendFileSync(process.argv[1], process.argv[2]+"\\\\n")', ${JSON.stringify(log)}, JSON.stringify({name, outcome})]);
const ask = async ($, name) => {
  await log($, name, 'started');
  let outcome;
  try {
    outcome = await $.ui.ask('Permission ' + name + ': May the agent read the guide?', {
      header: 'Permission', options: ['Allow once', 'Allow for this assignment', 'Always allow for this project', 'Deny'],
    });
  } catch (error) { outcome = String(error); }
  await log($, name, outcome);
};
export function register(on) {
  ${scenario === 'permissions' ? `let started = false;
  on('turn.start', ($, e, next) => {
    if (!started) {
      started = true;
      $.clock.after(400, () => { void ask($, 'ONE'); });
      $.clock.after(2100, () => { void ask($, 'TWO'); });
    }
    return next(e);
  });` : `on('tool.call', {tool:'AskUserQuestion'}, async ($, e, next) => {
    const model = e.questions?.[0]?.question === 'Claude question: which format?';
    if (model) {
      await log($, 'CLAUDE', 'started');
      $.clock.after(1400, () => { void ask($, 'TWO'); });
    }
    const result = await next(e);
    if (model) await log($, 'CLAUDE', result);
    return result;
  });`}
}`);
    const tty = openTerminal(which('claude'), ['--plugin-dir', plugin, scenario === 'permissions' ? 'PROBE_PARENT' : 'PROBE_ASK'], {
      cwd: project, cols: 120, rows: 42, env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_API_KEY: 'sk-local-ui-fixture', ANTHROPIC_BASE_URL: model.url,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', DISABLE_AUTOUPDATER: '1',
      },
    });
    const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const visible = async () => (await tty.visible()).join('\n');
    try {
      const first = scenario === 'permissions' ? 'Permission ONE:' : 'Claude question:';
      await tty.waitFor(() => visible().then(text => text.includes(first)), { label: first });
      await tty.waitFor(() => events().some(e => e.name === 'TWO' && e.outcome === 'started'), { label:'second ask invoked' });
      await tty.pump(250);
      assert.ok((await visible()).includes(first));
      assert.ok(!(await visible()).includes('Permission TWO:'));
      assert.equal(events().length, 2);
      tty.write('\r');
      await tty.waitFor(() => visible().then(text => text.includes('Permission TWO:')), { label:'second dialog reaches the front' });
      await tty.pump(400); // The native picker binds its keyboard input after its first frame.
      tty.write('\r');
      await tty.waitFor(() => events().some(e => e.name === 'TWO' && e.outcome === 'Allow once'), { label:'second answer recorded' });
      const firstAnswer = events().find(e => e.name === (scenario === 'permissions' ? 'ONE' : 'CLAUDE') && e.outcome !== 'started');
      assert.equal(scenario === 'permissions' ? firstAnswer.outcome : firstAnswer.outcome.result.answers['Claude question: which format?'],
        scenario === 'permissions' ? 'Allow once' : 'Markdown');
      console.log(scenario + ': both asks started, only the first drew, then the permission drew and received its own answer.');
    } finally {
      await tty.kill();
    }
  }
} finally {
  await model.close();
  rmSync(base, { recursive: true, force: true });
}
