// Give stock interactive Claude one prompt. Its background review must come back on its own.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { openTerminal, sleep } from './support/terminal.mjs';
import { stop, which } from './support/processes.mjs';
import { writeClaudeProfileShim } from './claude-native.mjs';
import { installFixtureHarnesses } from './fixture-harnesses.mjs';
import { toolDefinitions } from '../plugins/rh/hooks/tool-definitions.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROMPT = 'Have glm review the export API in the background.';
const REPORT = 'GLM 5.3 reported: ';
const carrierFollowUps = new Set(['pane-reply-carrier','message-agent-carrier']);

// A line still being written, without its newline, is read on the next poll.
const events = (path) => (existsSync(path)
  ? readFileSync(path, 'utf8').split('\n').slice(0, -1).filter(Boolean).map((line) => JSON.parse(line))
  : []);
const textOf = (event) => event.output.text ?? '';

async function prepareTrial(base) {
  const trial = realpathSync(mkdtempSync(join(base, 'rh-mod-claude-preview.')));
  const home = join(trial, 'home');
  const profile = join(home, '.claude');
  const repo = join(trial, 'reporting-api');
  const bin = join(trial, 'bin');
  mkdirSync(profile, { recursive: true });
  mkdirSync(repo, { recursive: true });
  await installFixtureHarnesses(bin);
  cpSync(join(ROOT, 'tests', 'fixtures', 'example-repo'), repo, { recursive: true, dereference: true });
  const gitEnv = { HOME: home, PATH: '/usr/bin:/bin' };
  execFileSync('git', ['-C', repo, 'init', '-q'], { env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'add', '.'], { env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['-C', repo, '-c', 'user.name=Walkthrough', '-c', 'user.email=local@invalid', 'commit', '-qm', 'Initial example'],
    { env: gitEnv, stdio: 'pipe' });
  const permissions = { allow: ['Agent', ...toolDefinitions.map(([name]) => 'mcp__rh__' + name)] };
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ permissions }));
  writeFileSync(join(profile, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, theme: 'dark',
    customApiKeyResponses: { approved: ['sk-local-ui-fixture'], rejected: [] },
    projects: { [repo]: { hasTrustDialogAccepted: true } },
  }));
  const installEnv = {
    HOME: home, CLAUDE_CONFIG_DIR: profile, PATH: `${bin}:/usr/bin:/bin`,
    TERM: process.env.TERM || 'xterm-256color', LANG: 'en_US.UTF-8', USER: 'demo', TMPDIR: base,
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    RH_MOD_TEST_AGY_PICKER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_API_KEY: 'sk-local-ui-fixture', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
  };
  const claudeBin = which('claude');
  execFileSync(claudeBin, ['plugin', 'marketplace', 'add', '--scope', 'local', ROOT], { cwd: repo, env: installEnv, stdio: 'pipe', timeout: 40000 });
  execFileSync(claudeBin, ['plugin', 'install', '--scope', 'local', 'rh@rh-mod'], { cwd: repo, env: installEnv, stdio: 'pipe', timeout: 40000 });
  return trial;
}

export async function check(base, working = false, scenario = 'single') {
  const sharedWorktree = ['worktree','worktree-rh-first','slow-worktree'].includes(scenario);
  const monitorBusy = scenario === 'monitor-busy';
  const asking = ['question','question-card','question-stop'].includes(scenario);
  const legacyFollowUp = carrierFollowUps.has(scenario);
  const unlisted = scenario === 'launch-unlisted';
  const typedAsk = scenario === 'typed-ask-carrier';
  const carrier = legacyFollowUp || unlisted || typedAsk;
  const trialEnv = { PATH: process.env.PATH, TMPDIR: base };
  const trial = await prepareTrial(base);
  const profile = join(trial, 'home/.claude');
  const port = join(base, 'model-port'), audit = join(base, 'model-events.jsonl');
  const resumeReturn = join(base, 'resume-native-return');
  const carrierGate = join(base, 'finish-carrier');
  const carrierPrompt = 'Review the export API. fixture:steps fixture:until=' + carrierGate;
  const nextCarrierPrompt = 'Check the other caller. fixture:steps fixture:until=' + carrierGate;
  const answerGate = scenario === 'worktree' ? join(base, 'resume-opencode-answer') : '';
  const caller = join(trial, 'reporting-api/caller.txt');
  writeFileSync(caller, 'The existing caller awaits the export result.');
  if (monitorBusy) writeFileSync(join(trial,'reporting-api/wait-for-return.sh'), `
: > "$RH_MOD_FIXTURE_GATE.started"
for i in $(seq 1 230); do
  if [ -f "$RH_MOD_FIXTURE_GATE" ]; then echo FOREGROUND_TOOL_FINISHED; exit 0; fi
  sleep 0.1
done
exit 7
`);
  if (scenario === 'watchdog') writeFileSync(join(trial,'reporting-api/native-summary-activity.mjs'),
    "import {setTimeout} from 'node:timers/promises'; await setTimeout(36000); console.log('Native fixture checked');\n");
  const server = spawn(process.execPath, [join(ROOT, 'scripts/demo-model.mjs'), port,
    '--record-handoff', audit, '--handoff-case', scenario, ...(carrier ? ['--carrier-gate',carrierGate] : []),
    ...(working ? ['--concurrent-read', caller] : [])],
  { env: trialEnv, stdio: 'inherit' });
  let terminal, otherHost, proxy, undoReload = () => {}, releaseNative = () => {};
  const releaseRows = () => {
    if (answerGate) writeFileSync(answerGate, '');
    releaseNative();
  };
  try {
    for (let i = 0; i < 120; i++) {
      if (existsSync(port) && statSync(port).size) break;
      if (server.exitCode !== null || server.signalCode !== null) throw Error('The loopback model did not start');
      await sleep(50);
    }
    const modelPort = Number.parseInt(readFileSync(port, 'utf8'), 10);
    if (sharedWorktree) {
      // Keep the native agent's second model request open after it has made one
      // request and written its note. Both kinds of row can then be compared.
      const gate = new Promise(resolve => { releaseNative = resolve; });
      proxy = createServer(async (incoming, outgoing) => {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        if (body.includes('Leave a note in your worktree.') && body.includes('helper-note.txt')) await gate;
        if (outgoing.destroyed) return;
        const upstream = request({host:'127.0.0.1',port:modelPort,path:incoming.url,
          method:incoming.method,headers:incoming.headers}, response => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        });
        upstream.on('error', () => { if (!outgoing.destroyed) outgoing.destroy(); });
        upstream.end(body);
      });
      await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    }
    const env = {
      ...trialEnv, HOME: join(trial, 'home'), CLAUDE_CONFIG_DIR: profile,
      TERM: 'xterm-256color', LANG: 'en_US.UTF-8', USER: 'fixture',
      ANTHROPIC_API_KEY: 'sk-local-ui-fixture',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + (proxy ? proxy.address().port : modelPort),
      HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
      GIT_ALLOW_PROTOCOL: 'file',
      PATH: join(trial, 'bin') + ':/usr/bin:/bin',
      RH_MOD_FIXTURE_GATE: resumeReturn,
      RH_MOD_TEST_LOG: join(base,'harness-events.jsonl'),
      ...(unlisted ? {RH_MOD_TEST_OPENCODE_MODELS:'zai/glm-5.3\nfixture/below-fold'} : {}),
      // Keep both live rows available until the layout and usage assertions finish.
      ...(answerGate ? {RH_MOD_TEST_ANSWER_GATE:answerGate} : {
        RH_MOD_TEST_ANSWER_DELAY_MS: {long:'11500',soak:'65000',correction:'8000',watchdog:'75000',
          'worktree-rh-first':'12000','slow-worktree':'13000','monitor-busy':'6000',
          'worktree-crash':'12000','worktree-reopen':'7500'}[scenario] || '3600',
      }),
      // The engine fails a background task that shows no progress for this long (600 s by default).
      ...(scenario === 'watchdog' ? {CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS:'45000'} : {}),
      ...(['send-message','worktree-reopen'].includes(scenario) ? {CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES:'0'} : {}),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL:'1', DISABLE_AUTOUPDATER: '1',
    };
    const prompt = monitorBusy ? '/rh ask glm 5.3 Review the export API.' :
      PROMPT + (working ? ' Meanwhile, read caller.txt yourself.' : '');
    if (sharedWorktree && scenario !== 'worktree') {
      writeFileSync(join(trial,'bin/git'), `#!/bin/sh
case " $* " in
  *" worktree add "*".claude/worktrees/agent-"*)
    if [ "$CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES" = 1 ] && mkdir "$RH_MOD_FIXTURE_GATE.slow" 2>/dev/null; then
      printf '%s\\n' "$*" > "$RH_MOD_FIXTURE_GATE.slow/args"
      ${scenario === 'slow-worktree' ? 'sleep 5.2' : ':'}
      : > "$RH_MOD_FIXTURE_GATE.slow/done"
    fi ;;
esac
exec /usr/bin/git "$@"
`,{mode:0o700});
      // Tool blocks are dispatched together, but catalogue/gateway work can
      // otherwise make the rh-mod block reach spawn second. Let the native
      // call enter the engine only once the relay's real Git invocation starts.
      const hook = join(ROOT,'plugins/rh/hooks/register.js');
      const original = readFileSync(hook,'utf8');
      undoReload = () => writeFileSync(hook,original);
      const wait = `for i in $(seq 1 160); do [ -s "$RH_MOD_FIXTURE_GATE.slow/args" ] && exit 0; sleep 0.05; done; exit 7`;
      writeFileSync(hook,original.replace('  interceptAgent(on);', `  interceptAgent(on);
  on('tool.call', {tool:'Agent', subagent_type:'general-purpose'}, async ($, e, next) => {
    if (e.description === 'Native helper') {
      const witness = await $.process.run(['sh','-c',${JSON.stringify(wait)}]);
      if (witness.exitCode !== 0) return {deny:'The relay never reached its Git worktree invocation.'};
    }
    return next(e);
  });`));
    }
    if (['question','receipt-race','progress-retry'].includes(scenario)) {
      // Leave the real gateway status intact and hold its receipt so the host
      // still paints the row when the poll first reads Done.
      const node = join(trial, 'bin/node');
      env.RH_MOD_TEST_NATIVE_RETURN_GATE = resumeReturn;
      renameSync(node, node + '-fixture');
      const waiter = scenario === 'progress-retry' ? `if [ ! -f "$RH_MOD_TEST_NATIVE_RETURN_GATE" ]; then
  : > "$RH_MOD_TEST_NATIVE_RETURN_GATE"
  printf 'SQLITE_BUSY (fixture)\\n' >&2
  exit 75
fi
exec "$0-fixture" "$@"` : `answer=$("$0-fixture" "$@") || exit "$?"
case "$answer" in *'"receipt"'*)
  : > "$RH_MOD_TEST_NATIVE_RETURN_GATE.held"
  while [ ! -f "$RH_MOD_TEST_NATIVE_RETURN_GATE" ]; do sleep 0.05; done;;
esac
printf '%s\\n' "$answer"`;
      writeFileSync(node, `#!/bin/sh
if [ "$3" != wait-native-progress ]; then exec "$0-fixture" "$@"; fi
${waiter}
`, {mode:0o700});
    }
    if (scenario === 'saved-claude') {
      const work = join(trial,'home/work-claude');
      mkdirSync(work);
      writeClaudeProfileShim(join(trial,'bin/claude'), {
        main:profile, work, address:env.ANTHROPIC_BASE_URL + '/agent',
      });
      const result = JSON.parse(execFileSync(process.execPath,
        [join(ROOT,'plugins/rh/gateway/agents.mjs'),'claude-account'], {
          cwd:join(trial,'reporting-api'), env, encoding:'utf8',
          input:JSON.stringify({action:'add',name:'Work Claude',directory:work,session:randomUUID()}),
        }));
      assert.ok(result.added, JSON.stringify(result));
    }
    if (scenario === 'question-stop') {
      const settings = join(profile, 'settings.json');
      writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), preferredNotifChannel:'terminal_bell' }));
    }
    // The terminal answers capability queries. Scenario prompts use only the composer.
    const allowed = ['Agent','Read','Bash','SendMessage','TaskStop','mcp__rh__stop_agent','mcp__rh__message_agent','mcp__rh__answer_agent','mcp__rh__open_view'];
    if (unlisted) allowed.push('mcp__rh__list_models','mcp__rh__launch_unlisted_agent');
    const openHost = (log,...args) => openTerminal(which('claude'), ['--permission-mode','acceptEdits',
      '--allowedTools',allowed.join(','),'--debug-file', join(base, log),...args],
      { cwd: join(trial, 'reporting-api'), env, cols: 150, rows: 46 });
    // Keep the saved turn in the same conversation, with the gateway receipt
    // the old path wrote but no native address. The application starts its next turn.
    const seedSession = legacyFollowUp ? randomUUID() : undefined;
    let savedAgent;
    if (seedSession) {
      [savedAgent] = JSON.parse(execFileSync(process.execPath,
        [join(ROOT,'plugins/rh/gateway/agents.mjs'),'start'], {
          cwd:join(trial,'reporting-api'),env:{...env,RH_MOD_TEST_ANSWER_DELAY_MS:'0'},encoding:'utf8',timeout:15000,
          input:JSON.stringify({session:seedSession,returnToChat:true,summary:'Start assignment',message:'Read the API.',waitMs:10000,
            route:{harness:'OpenCode',model:'zai/glm-5.3',workspace:'project'}}),
        }));
      assert.equal(savedAgent.state,'done');
    }
    terminal = openHost('native.log',...(seedSession ? ['--session-id',seedSession] : []));
    const dbFile = join(trial, 'home/.rh-mod/activity.sqlite');
    const activityDatabase = () => {
      const db = new DatabaseSync(dbFile);
      db.exec('PRAGMA busy_timeout=3000');
      return db;
    };
    const listWorktrees = () => execFileSync('git',['worktree','list','--porcelain'],{
      cwd:join(trial,'reporting-api'),encoding:'utf8',
    });
    // The engine's own worktrees sit under .claude/worktrees and are checked apart.
    const checkout = () => execFileSync('git',['status','--porcelain','--untracked-files=all'],{
      cwd:join(trial,'reporting-api'),encoding:'utf8',
    }).split('\n').filter(line => !line.startsWith('?? .claude/worktrees/')).join('\n') + execFileSync('git',['rev-parse','HEAD'],{cwd:join(trial,'reporting-api'),encoding:'utf8'});
    const before = checkout();
    const relayId = () => (existsSync(join(base,'native.log')) ? readFileSync(join(base,'native.log'),'utf8') : '')
      .match(/No progress summaries for (\S+):/)?.[1];
    const turns = () => {
      if (!existsSync(dbFile)) return [];
      const db = activityDatabase();
      try { return db.prepare('SELECT agent,state,reply,error,started,ended FROM turns ORDER BY id').all(); }
      finally { db.close(); }
    };
    const readActivity = sql => {
      const db = activityDatabase();
      try { return db.prepare(sql).all(); }
      finally { db.close(); }
    };
    const nativeAddresses = () => existsSync(dbFile) ? readActivity(`SELECT n.native_id AS id,n.turn,n.agent,
      m.turn IS NOT NULL AS viaMonitor FROM native_tasks n LEFT JOIN native_task_monitor_returns m ON m.turn=n.turn`) : [];
    const returnStates = () => readActivity('SELECT state FROM chat_returns ORDER BY rowid').map(r => r.state);
    const logText = () => readFileSync(join(base,'native.log'),'utf8');
    const noCarrierRequests = () => {
      const all = events(audit);
      assert.ok(all.length && all.every(e => !e.agent && e.model === 'claude-opus-5-5'));
      assert.doesNotMatch(JSON.stringify(all.map(e => [e.system,e.input])),/You were started by mistake|Describe your most recent action in 3-5 words/);
      assert.doesNotMatch(logText(),/source=agent:|source=agent_summary/);
      return all;
    };
    const owner = () => {
      const db = activityDatabase();
      try { return db.prepare('SELECT session FROM receipt_owners').get().session; }
      finally { db.close(); }
    };
    const restart = async signal => {
      const session = owner();
      await terminal.kill(signal);
      terminal = openHost('resumed.log','--resume',session);
      await terminal.waitFor(() => existsSync(join(base,'resumed.log')) &&
        readFileSync(join(base,'resumed.log'),'utf8').includes('rh:glm-5-3 listed'),
      {label:'registered assignment agent type after reopening'});
    };
    const reportUsage = async usage => {
      await terminal.waitFor(() => turns().some(t => t.state === 'running'), {label:'a running agent to report usage'});
      const db = activityDatabase();
      try { db.prepare("UPDATE turns SET usage=? WHERE state='running'").run(JSON.stringify(usage)); }
      finally { db.close(); }
    };
    const say = async prompt => {
      terminal.write(prompt);
      await terminal.pump(250);
      terminal.write('\r');
    };
    const captureAgentRow = async (name, route, detail, title = 'Start assignment') => {
      const containsRow = line => line.includes(route + '  ' + title);
      await terminal.waitFor(async () => {
        const frame = await terminal.visible();
        const lastRule = frame.findLastIndex(line => /^─{20,}$/.test(line.trimEnd()));
        const rows = frame.slice(lastRule + 1).filter(containsRow);
        if (lastRule < 0 || !rows.some(line => detail.test(line))) return false;
        assert.equal(rows.length, 1, frame.join('\n'));
        assert.ok(!frame.slice(0,lastRule).some(containsRow), 'Duplicate agent above the composer:\n' + frame.join('\n'));
        writeFileSync(join(base,name + '.txt'), frame.join('\n'));
        return true;
      }, {label:'native AgentRow with ' + detail});
    };
    const click = async label => {
      let x, y;
      await terminal.waitFor(async () => {
        const screen = await terminal.visible();
        y = screen.findIndex(line => line.includes(label));
        if (y < 0) return;
        // Use display columns, not string offsets, across a pane divider or emoji.
        let row = '', columns = [];
        for (let col = 0; col < terminal.cols; col++) {
          const cell = await terminal.cell(col,y);
          if (!cell || cell.getWidth() === 0) continue;
          const chars = cell.getChars() || ' ';
          columns.push(...Array(chars.length).fill(col));
          row += chars;
        }
        x = columns[row.indexOf(label) + 1];
        return true;
      },{label:'visible control ' + label});
      terminal.write(`\x1b[<0;${x+1};${y+1}M`);
      await terminal.pump(90);
      terminal.write(`\x1b[<0;${x+1};${y+1}m`);
    };
    const fillPane = async (key,label,message) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        // The pane can add the steps row just after the first frame.
        await terminal.pump(400);
        await click(label);
        await terminal.pump(150);
        const focus = readFileSync(join(base,'native.log'),'utf8').split('\n')
          .findLast(line => line.includes('ui.focus Pane rh-agents'));
        if (focus?.includes("onto rh's " + key + ':')) {
          await say(message);
          return;
        }
      }
      assert.fail('Could not focus the Agent pane field ' + key);
    };
    // The task's own transcript, as a person opens it below the composer.
    const openTask = async (file, finished) => {
      terminal.write('\x1b');
      await terminal.pump(400);
      if (finished) await say('/tasks');
      else for (const key of ['\x1b[B','\x1b[B']) { terminal.write(key); await terminal.pump(400); }
      await terminal.pump(600);
      writeFileSync(join(base,'list-' + file), await terminal.text());
      terminal.write('\r');
      await terminal.pump(1500);
      writeFileSync(join(base,file), await terminal.text());
      terminal.write('\x1b');
      await terminal.pump(400);
    };
    const hold = ['gateway-stop','native-stop','native-ui-stop','pane-stop'].includes(scenario);
    const reopen = scenario === 'reopen-followup' || scenario === 'worktree-reopen';
    const paneFollow = scenario === 'pane-followup';
    const reload = scenario === 'reload-followup';
    const reopenRunning = scenario === 'reopen-running';
    const follow = scenario === 'send-message' || sharedWorktree || paneFollow || reopen;
    const count = scenario === 'parallel' || follow ? 2 : 1;
    const codex = asking || scenario === 'question-secret' || ['correction','pane-steer','reload-followup','reopen-running'].includes(scenario);
    const reported = e => scenario === 'saved-claude' ?
      !e.agent && textOf(e).includes('reported: Saved Claude fixture answer') :
      textOf(e).startsWith(codex ? 'GPT-6.2-Sol reported:' : REPORT);
    const initial = 'The agent started. You can keep working here.';
    // Two Agent calls in one message share a single launch row.
    const launchRow = /Backgrounded agent|2 background agents launched/;
    let transcript, titleBeforeFollowUp;
    const taskTitle = () => {
      const db = activityDatabase();
      try { return db.prepare("SELECT json_extract(route,'$.taskSummary') AS title FROM agents").get()?.title; }
      finally { db.close(); }
    };
    try {
      await terminal.waitFor(() => existsSync(join(base,'native.log')) &&
        readFileSync(join(base,'native.log'), 'utf8').includes(
          (scenario === 'saved-claude' ? 'rh:work-claude-sonnet' : 'rh:glm-5-3') + ' listed'),
      {label:'registered assignment agent type'});
      if (carrier) {
        const received = () => events(audit).filter(e => !e.agent && /^[^\n]+ reported: /.test(textOf(e)) && !textOf(e).startsWith('rh-mod reported:'));
        const added = legacyFollowUp ? 1 : 0;
        const title = legacyFollowUp ? 'Start assignment' : unlisted ? 'Review with the unlisted model' : 'Review the export API';
        const route = unlisted ? 'OpenCode · fixture/below-fold' : 'OpenCode · GLM 5.3';
        const taskText = id => readdirSync(join(profile,'projects'),{recursive:true})
          .filter(name => name.endsWith('/subagents/agent-' + id + '.jsonl'))
          .map(name => readFileSync(join(profile,'projects',name),'utf8')).join('\n');
        if (legacyFollowUp) {
          await terminal.waitFor(() => received().length === 1 && returnStates()[0] === 'submitted',
            {label:'the older assignment delivered by Monitor'});
          assert.deepEqual(nativeAddresses(),[]);
        }
        const launched = Date.now();
        if (typedAsk) await say('/rh ask glm 5.3 ' + carrierPrompt);
        if (scenario === 'pane-reply-carrier') {
          await say('/rh agents');
          await click('Start assignment');
          await terminal.waitFor('Message GLM 5.3');
          await fillPane('follow-up','Message GLM 5.3',nextCarrierPrompt);
        }
        if (scenario === 'message-agent-carrier') await say('Follow up on the saved agent. Agent ' + savedAgent.id + '.');
        if (unlisted) await say('Start the exact unlisted model.');
        await terminal.waitFor(() => nativeAddresses().length === 1 && turns().at(-1)?.state === 'running',
          {label:'a native address for the new gateway turn'});
        const [address] = nativeAddresses();
        const id = address.id;
        assert.equal(address.viaMonitor,1);
        if (seedSession) assert.equal(address.agent,savedAgent.id);
        await captureAgentRow('carrier-running',route,/\d+s/,title);
        await terminal.waitFor(() => taskText(id).includes('Editing src/agents.ts') && taskText(id).includes('Running npm test -- export'),
          {label:'real steps recorded on the live carrier transcript'});
        assert.equal(turns().at(-1).state,'running');
        assert.match(taskText(id),/fixture:steps/);
        if (typedAsk) {
          const loads = () => logText().match(/hooks module rh@rh-mod loaded/g)?.length ?? 0;
          const before = loads();
          // The engine keeps unchanged modules. Change only a fixture log so
          // this reload really replaces the hook that held the live address.
          const hook = join(ROOT,'plugins/rh/hooks/register.js');
          const original = readFileSync(hook,'utf8');
          undoReload = () => writeFileSync(hook,original);
          writeFileSync(hook,original.replace('const started = startSession',
            "await $.ui.log('Carrier reload fixture', {to:'debug'});\n    const started = startSession"));
          await say('/reload-plugins');
          await terminal.waitFor(() => loads() > before,{label:'the installed hooks reloaded'});
          await captureAgentRow('carrier-reloaded',route,/\d+s/,title);
          assert.deepEqual(nativeAddresses(),[address]);
          await terminal.waitFor(() => Date.now() - launched > 34000,{label:'carrier past the progress-summary interval',timeoutMs:40000});
        }
        if (unlisted) {
          const [opened] = readActivity(`SELECT json_extract(j.route,'$.workspace') AS isolation,
            json_extract(j.route,'$.model') AS model,json_extract(w.space,'$.cwd') AS cwd FROM agents j JOIN agent_worktrees w ON w.agent=j.id`);
          assert.equal(opened?.isolation,'worktree');
          assert.equal(opened?.model,'fixture/below-fold');
          assert.ok(opened?.cwd && opened.cwd !== join(trial,'reporting-api'));
          assert.ok(listWorktrees().includes(opened.cwd));
          assert.doesNotMatch(listWorktrees(),/\.claude\/worktrees/);
          const calls = events(audit);
          const listing = calls.findIndex(e => e.output.name === 'mcp__rh__list_models');
          const launch = calls.findIndex(e => e.output.name === 'mcp__rh__launch_unlisted_agent');
          assert.ok(listing >= 0 && launch > listing);
          assert.ok(calls.slice(listing+1,launch+1).every(e => !e.input.some(m => m.content.some(b => b.text === 'Start the exact unlisted model.'))));
          assert.doesNotMatch(JSON.stringify(calls.map(e => e.system)),/rh:agent\b|rh:fixture-below-fold\b|rh:opencode-fixture-below-fold\b/);
          await terminal.waitFor(() => events(audit).some(e => JSON.stringify(e.input).includes('rh-mod agent ID') && JSON.stringify(e.input).includes(address.agent)),
            {label:'the tool launch note identifies the rh-mod agent'});
        }
        writeFileSync(carrierGate,'');
        await terminal.waitFor(() => received().length >= added+1 && returnStates().every(s => s === 'submitted'),
          {label:'the initial carrier returns by Monitor'});
        assert.equal(received().length,added+1);
        assert.match(textOf(received().at(-1)),/OpenCode fixture answer/);
        assert.doesNotMatch(JSON.stringify(received().at(-1).input),new RegExp(`<task-id>${id}<`));
        assert.match(await terminal.text(),/Monitor event:.*finished/);
        await terminal.waitFor(() => new RegExp(`agent_completion agentId=${id} .*exitPath=completed`).test(logText()),
          {label:'the native carrier is ready to resume'});
        if (scenario === 'pane-reply-carrier') {
          terminal.write('\x1b');
          await terminal.waitFor(async () => !(await terminal.visible()).some(line => line.includes('‹ Agents')),
            {label:'return focus from the Agent pane to the main composer'});
        }
        await say('Send a native follow-up. Task ' + id + '.');
        await terminal.waitFor(() => turns().length === added+2 && turns().at(-1).state === 'running' && nativeAddresses()[0]?.turn > address.turn,
          {label:'SendMessage resumed the same native task'});
        const [resumed] = nativeAddresses();
        assert.equal(resumed.id,id);
        assert.equal(resumed.agent,address.agent);
        assert.equal(resumed.viaMonitor,0);
        await say('Stop the native task. Task ' + id + '.');
        await terminal.waitFor(() => turns().at(-1).state === 'stopped' && received().length >= added+2 && returnStates().every(s => s === 'submitted'),
          {label:'TaskStop stopped the resumed turn and Claude received its result'});
        assert.equal(received().length,added+2);
        assert.equal(received().filter(e => JSON.stringify(e.input).includes('<summary>Monitor event:')).length,added+1);
        assert.match(JSON.stringify(received().at(-1).input),new RegExp(`<task-id>${id}<`));
        if (typedAsk) {
          // Exercise the controls on initial carrier turns too. A stop or
          // correction must address the current turn, not initiate a resume.
          const controls = [
            ['/rh ask Sol Correct this export check. fixture:steps keep waiting','Correct the native task.','done',/Applied Focus on the error path/],
            ['/rh ask glm 5.3 Stop this export check. fixture:steps keep waiting','Stop the native task.','stopped',/reported: stopped/],
          ];
          for (const [start,action,outcome,answer] of controls) {
            const prior = received().length, addresses = new Set(nativeAddresses().map(a => a.id));
            const fresh = () => nativeAddresses().find(a => !addresses.has(a.id));
            await say(start);
            await terminal.waitFor(() => fresh() && turns().at(-1)?.state === 'running' && taskText(fresh().id).includes('Running npm test -- export'),
              {label:'the first carrier turn has live steps and controls'});
            assert.equal(fresh().viaMonitor,1);
            const turnCount = turns().length;
            await say(action + ' Task ' + fresh().id + '.');
            await terminal.waitFor(() => turns().at(-1).state === outcome && received().length >= prior+1 && returnStates().every(s => s === 'submitted'),
              {label:'the control completed the same turn and Monitor returned its result'});
            assert.equal(turns().length,turnCount);
            assert.equal(received().length,prior+1);
            assert.match(textOf(received().at(-1)),answer);
            assert.match(JSON.stringify(received().at(-1).input),/<summary>Monitor event:/);
          }
        }
        const all = noCarrierRequests();
        assert.ok(all.some(e => e.output.name === 'SendMessage' && e.output.input.to === id));
        assert.ok(all.some(e => e.output.name === 'TaskStop' && e.output.input.task_id === id));
        if (scenario === 'message-agent-carrier') assert.ok(all.some(e => e.output.name === 'mcp__rh__message_agent'));
        console.log('PASS · ' + scenario + ' has a native row, live steps, one Monitor return and a native SendMessage/TaskStop resume with no carrier model request.');
        return;
      }
      if (monitorBusy) {
        await say('Run the foreground hold.');
        await terminal.waitFor(() => existsSync(resumeReturn + '.started'),{label:'the shell tool is actually running'});
      }
      await say(prompt);
      const asked = Date.now();
      if (monitorBusy) {
        const disposition = () => {
          const db = activityDatabase();
          try { return db.prepare('SELECT state FROM chat_returns').get()?.state; }
          finally { db.close(); }
        };
        await terminal.waitFor(() => nativeAddresses().length === 1 && turns()[0]?.state === 'running',
          {label:'the shorthand starts a native task while the foreground tool is held'});
        await captureAgentRow('carrier-busy','OpenCode · GLM 5.3',/\d+s/,'Review the export API');
        await terminal.waitFor(() => turns()[0]?.state === 'done' && disposition() !== 'pending',
          {label:'the result is offered while the shell tool is held'});
        await terminal.pump(6100);
        const whileBusy = disposition();
        assert.ok(!events(audit).some(reported),'The foreground call is still holding the turn');
        writeFileSync(resumeReturn,'');
        await terminal.waitFor(() => events(audit).some(e => JSON.stringify(e.input).includes('FOREGROUND_TOOL_FINISHED')),
          {label:'the shell tool returned and Claude can hear the queued notification'});
        assert.equal(whileBusy,'offering','Waiting for a busy conversation is not a failed Monitor delivery');
        await terminal.waitFor(() => events(audit).some(reported) && disposition() === 'submitted',
          {label:'Claude saw the queued Monitor findings and the hook acknowledged its entry'});
        assert.equal(disposition(),'submitted');
        const all = noCarrierRequests();
        assert.equal(all.filter(reported).length,1);
        assert.doesNotMatch(JSON.stringify(all.map(e => e.input)),/rh-mod-return-[\da-f-]+/);
        assert.match(await terminal.text(),/Monitor event:.*finished/);
        console.log('PASS · monitor-busy through a held foreground shell tool in the installed Claude binary.');
        return;
      }
      if (!working) {
        await terminal.waitFor(view => view.includes(initial) && launchRow.test(view),
          {label:'native Agent launch'});
        if (scenario === 'single') {
          await terminal.waitFor(view => view.includes('● GLM 5.3 · OpenCode(Start assignment)'),
            {label:'the Agent launch names its model and harness'});
          const launch = await terminal.text();
          assert.doesNotMatch(launch, /● rh:glm-5-3\(Start assignment\)/);
          assert.match(launch, /⎿\s+Backgrounded agent \(↓ to manage · ctrl\+o to expand\)/);
        }
        writeFileSync(join(base,'launch.txt'), await terminal.text());
      }
      if (scenario === 'long') {
        await reportUsage({input:140,cached:40,output:25});
        await captureAgentRow('running', 'OpenCode · GLM 5.3', /Awaiting answer +[1-9]\d*s · ↓ 165 tok$/);
        await click('OpenCode · GLM 5.3  Start assignment');
        await terminal.waitFor(view => view.includes('‹ Agents') &&
          view.includes('OpenCode · GLM 5.3'), {label:'pressing the native row opens its Agent screen'});
        writeFileSync(join(base,'agent-pane.txt'), await terminal.text());
      }
      if (sharedWorktree) {
        await terminal.waitFor(() => relayId() && listWorktrees().includes('.rh-mod/worktrees/') &&
          listWorktrees().split('.claude/worktrees/').length === 3,
          {label:'the gateway makes the harness worktree and both native tasks start'});
        const active = listWorktrees();
        writeFileSync(join(base,'worktrees.txt'),active);
        assert.equal(active.split('.rh-mod/worktrees/').length - 1,1,active);
        assert.match(active,new RegExp('agent-' + relayId()));
        assert.equal(active.split('.claude/worktrees/').length - 1,2,active);
        if (scenario === 'worktree') {
          const path = join(trial, 'reporting-api/.claude/worktrees/agent-' + relayId());
          const entry = active.split('\n\n').find(entry => entry.startsWith('worktree ' + path + '\n'));
          if (!entry.split('\n').some(line => /^locked(?: |$)/.test(line)))
            execFileSync('git',['worktree','lock',path],{cwd:join(trial,'reporting-api')});
        }
        await reportUsage({input:120000,cached:40000,output:7400});
        const modTokenSuffix = /· ↓ [\d.,]+k? tok$/;
        for (const width of [150, 80]) {
          terminal.resize(width, 46);
          await terminal.waitFor(async () => {
            const frame = await terminal.visible();
            const native = frame.find(line => line.includes('general-purpose') && line.includes('Native helper'));
            const mod = frame.find(line => line.includes('OpenCode · GLM 5.3') && line.includes('Start assignment'));
            if (!native || !mod || native.length !== width - 2 || mod.length !== width - 2 ||
              !/· ↓ [\d.,]+k? tokens$/.test(native) || !modTokenSuffix.test(mod)) return false;
            console.log(`Rows at ${width} columns:\n${native}\n${mod}`);
            assert.equal(native.length, mod.length, frame.join('\n'));
            assert.match(native, /\d+s · ↓ [\d.,]+k? tokens$/);
            assert.match(mod, /\d+s · ↓ 127k tok$/);
            const style = async (line, word) => {
              const cell = await terminal.cell(line.indexOf(word), frame.indexOf(line));
              return [cell.getFgColorMode(), cell.getFgColor(), cell.isBold(), cell.isDim()];
            };
            assert.deepEqual(await style(mod, 'OpenCode'), await style(native, 'general-purpose'));
            assert.deepEqual(await style(mod, 'Start assignment'), await style(native, 'Native helper'));
            return true;
          }, {label:`native and mod rows at ${width} columns`});
        }
        // The host measures terminal cells, not JavaScript characters. Wide and
        // combining characters must not push the figure past the native edge.
        const db = activityDatabase();
        try {
          db.prepare("UPDATE agents SET route=json_set(route, '$.taskSummary', ?)")
            .run('Review 漢字 🧪 cafe\u0301');
        } finally { db.close(); }
        await terminal.waitFor(async () => {
          const frame = await terminal.visible();
          const y = frame.findIndex(line => line.includes('OpenCode · GLM 5.3') && line.includes('漢字'));
          if (y < 0) return false;
          const line = frame[y];
          assert.match(line, /↓ 127k tok$/, line);
          assert.equal((await terminal.cell(77, y)).getChars(), 'k', line);
          return true;
        }, {label:'a wide task name with aligned figures'});
        await reportUsage({input:1900,cached:100,output:1700});
        await terminal.waitFor(async () => {
          const frame = await terminal.visible();
          const y = frame.findIndex(line => line.includes('OpenCode · GLM 5.3') && line.includes('漢字'));
          if (y < 0 || !/↓ 3\.6k tok$/.test(frame[y])) return false;
          assert.equal((await terminal.cell(77, y)).getChars(), 'k', frame[y]);
          return true;
        }, {label:'updated usage on the existing poll'});
        terminal.resize(150, 46);
        releaseRows();
      }
      if (scenario === 'worktree-reopen') {
        const active = listWorktrees();
        assert.ok(relayId(), 'The first native task started');
        assert.match(active,new RegExp('agent-' + relayId()), 'The first task got a Claude Code copy before reopening');
      }
      if (scenario === 'worktree-crash') {
        await terminal.waitFor(() => turns()[0]?.state === 'running' && relayId() &&
          readdirSync(join(profile,'projects'),{recursive:true}).some(name =>
            name.endsWith('/subagents/agent-' + relayId() + '.jsonl') &&
            readFileSync(join(profile,'projects',name),'utf8').includes('Reading src/agents.ts')),
        {label:'the running worktree task has a persisted transcript before abrupt exit'});
        const id = relayId();
        writeFileSync(join(base,'worktrees-before-crash.txt'),listWorktrees());
        await restart('SIGKILL');
        const afterCrash = listWorktrees();
        writeFileSync(join(base,'worktrees-after-crash.txt'),afterCrash);
        assert.ok(afterCrash.includes('.claude/worktrees/agent-' + id),'The interrupted engine copy has no cleanup pass');
        assert.ok(afterCrash.includes('.rh-mod/worktrees/'),'The harness still owns a separate worktree');
        assert.equal(checkout(),before,'The crash did not change the main checkout');
        await terminal.waitFor(() => turns()[0]?.state === 'done',{label:'first harness turn finishes after the crash'});
        await terminal.waitFor(() => events(audit).some(reported),{label:'Monitor recovers the first result'});
        await terminal.waitFor(() => !listWorktrees().includes('.claude/worktrees/agent-' + id),
          {label:'recovering the result retires the abandoned native copy'});
        const title = taskTitle();
        await say('Send a native follow-up. Task ' + id + '.');
        await terminal.waitFor(() => events(audit).flatMap(e => [e.output].flat()).some(e => e.name === 'SendMessage'),
          {label:'model tried the recorded native address'});
        await terminal.waitFor(() => events(audit).some(e => e.input.some(m => m.content.some(b =>
          b.type === 'tool_result' && /Delivered by a plugin hook/i.test(JSON.stringify(b))))),
        {label:'SendMessage continues the bound harness without the retired native copy'});
        await terminal.waitFor(() => events(audit).filter(reported).length === 2,
          {label:'the resumed agent delivers its result through Monitor',timeoutMs:23000});
        assert.equal(taskTitle(),title);
      } else if (scenario === 'receipt-race') {
        await terminal.waitFor(() => existsSync(resumeReturn + '.held'),{label:'the native waiter holds the finished receipt'});
        otherHost = openHost('competing.log','--resume',owner());
        await otherHost.waitFor(view => {
          if (!view.includes('Monitor event:') || !view.includes(REPORT + 'OpenCode fixture answer')) return false;
          // The prompt can render before the hook's finally block has recorded its receipt.
          const db = activityDatabase();
          try { return db.prepare('SELECT state FROM chat_returns').get()?.state === 'submitted'; }
          finally { db.close(); }
        }, {label:'the second process delivers and durably acknowledges the same receipt'});
        writeFileSync(join(base,'competing-terminal.txt'),await otherHost.text());
        writeFileSync(resumeReturn,'');
        await terminal.waitFor(() => readFileSync(join(base,'native.log'),'utf8').includes('agent.report settled'),
          {label:'the original task tries native delivery after Monitor'});
      } else if (reload || reopenRunning) {
        const route = 'Codex · GPT-6.2-Sol';
        const twoRows = async name => {
          await captureAgentRow(name,route,/(?:Awaiting|Running|test)/i);
          await terminal.waitFor(async () => (await terminal.visible()).some(l => l.includes(route + '  Second live assignment')),
            {label:`the second live rh-mod row ${name}`});
          writeFileSync(join(base,name + '.txt'),await terminal.text());
        };
        const handles = () => {
          const db = activityDatabase();
          try {return db.prepare(`SELECT n.native_id AS id,n.agent,json_extract(j.route,'$.taskSummary') AS name
            FROM native_tasks n JOIN agents j ON j.id=n.agent`).all();}
          finally {db.close();}
        };
        await terminal.waitFor(() => turns().length === 2 && turns().every(t => t.state === 'running') && handles().length === 2,
          {label:'two durable native task addresses for running harness turns'});
        const firstBinding = handles().find(t => t.name === 'Start assignment');
        const first = firstBinding.id;
        const secondBinding = handles().find(t => t.name === 'Second live assignment');
        const second = secondBinding.id;
        await twoRows('before-reload');
        const transcriptFor = id => readdirSync(join(profile,'projects'),{recursive:true}).find(n => n.endsWith('/subagents/agent-' + id + '.jsonl'));
        const recorded = id => {
          const path = transcriptFor(id);
          return path ? readFileSync(join(profile,'projects',path),'utf8') : '';
        };
        await terminal.waitFor(() => [first,second].every(id => recorded(id).includes('Reading src/agents.ts')),
          {label:'both original native tasks show their real harness steps'});
        if (reopenRunning) {
          await restart('SIGKILL');
          assert.deepEqual(turns().map(t => t.state),['running','running']);
          await say('/rh agents');
          await terminal.waitFor('Second live assignment',{label:'both live agents are available in the reopened pane'});
          await say('Open the saved Agent pane. Agent ' + firstBinding.agent + '.');
          await terminal.waitFor(view => view.includes('‹ Agents') &&
            view.includes('Tell GPT-6.2-Sol') && /Now +Running npm test -- export/.test(view),
            {label:'Agent pane shows live controls for an agent whose original host exited'});
          writeFileSync(join(base,'pane-after-reopen.txt'),await terminal.text());
          await say('Correct the native task. Task ' + first + '.');
          await terminal.waitFor(() => turns().some(t => t.agent === firstBinding.agent && /Applied Focus on the error path/.test(t.reply)),
            {label:'the old native address corrects the same harness turn in the reopened conversation'});
          assert.ok(events(join(base,'harness-events.jsonl')).some(e => e.method === 'turn/steer' &&
            e.params.input?.[0]?.text === 'Focus on the error path.'));
          await say('Stop the native task. Task ' + second + '.');
          await terminal.waitFor(() => turns().some(t => t.agent === secondBinding.agent && t.state === 'stopped'),
            {label:'the other saved native address stops its still-running harness'});
          assert.equal(turns().length,2);
          assert.doesNotMatch(readFileSync(join(base,'resumed.log'),'utf8'),/source=agent:|source=agent_summary/);
          console.log('PASS · reopen-running restores the Agent pane and uses both saved native addresses without a provider call.');
          return;
        }
        const hook = join(ROOT,'plugins/rh/hooks/register.js');
        const original = readFileSync(hook,'utf8');
        undoReload = () => writeFileSync(hook,original);
        const loads = () => readFileSync(join(base,'native.log'),'utf8').match(/hooks module rh@rh-mod loaded/g)?.length ?? 0;
        const initialLoads = loads();
        // Withhold the new catalogue so a later real resume is forced through the engine's fallback type.
        writeFileSync(hook,original
          .replace('types = registerAgentTypes($)', 'types = Promise.resolve()')
          .replace('  interceptAgent(on);', `  on('agent.spawn', {subagentType:'general-purpose'}, async ($, e, next) => {
    if (e.resume) await $.ui.log('reload fixture resolved ' + e.subagentType + ' for ' + e.resume.agentId, {to:'debug'});
    return next(e);
  });
  interceptAgent(on);`));
        await say('/reload-plugins');
        await terminal.waitFor(() => loads() > initialLoads,{label:'the live hooks were replaced',timeoutMs:10000});
        await twoRows('after-reload');
        await click(route + '  Start assignment');
        await terminal.waitFor(view => view.includes('‹ Agents') && view.includes(route),
          {label:'the recovered native row opens the right Agent pane'});
        writeFileSync(join(base,'pane-after-reload.txt'),await terminal.text());
        const pane = await terminal.text();
        assert.match(pane,/Start assignment/);
        assert.ok(recorded(first).includes('Reading src/agents.ts'));
        await say('Correct the native task. Task ' + first + '.');
        await terminal.waitFor(() => events(join(base,'harness-events.jsonl')).some(e => e.method === 'turn/steer' &&
          e.params.input?.[0]?.text === 'Focus on the error path.'),{label:'the live harness received the correction after reload'});
        await terminal.waitFor(() => turns().some(t => t.agent === firstBinding.agent && /Applied Focus on the error path/.test(t.reply)),
          {label:'the correction completed the same gateway turn'});
        await terminal.waitFor(() => events(audit).some(e => reported(e) && /Applied Focus/.test(textOf(e))),
          {label:'the corrected result reaches Claude before the next launch'});
        assert.match(recorded(first),/Checking the corrected error path\./,'New live rows still join the original native transcript after reload');
        assert.equal(turns().length,2,'No follow-up was created by the correction');
        assert.doesNotMatch(await terminal.text(),/\b1 queued\b/i);
        const auditRows = events(audit);
        const correction = auditRows.flatMap(e => [e.output].flat()).find(b => b.name === 'SendMessage' && b.input.to === first);
        assert.ok(correction,'The model actually called SendMessage for the running task');
        const reply = auditRows.flatMap(e => e.input).flatMap(m => m.content).find(b => b.tool_use_id === correction.id);
        assert.match(JSON.stringify(reply),/Delivered by a plugin hook; nothing else was sent/);
        await say('Stop the native task. Task ' + second + '.');
        await terminal.waitFor(() => turns().some(t => t.agent === secondBinding.agent && t.state === 'stopped'),
          {label:'TaskStop after reload stops the exact second harness turn'});
        await say('Send a native follow-up. Task ' + first + '.');
        await terminal.waitFor(() => turns().length === 3 && turns()[2].state === 'done' &&
          events(audit).some(e => reported(e) && textOf(e).includes('Codex fixture answer')),
          {label:'the corrected first task can be resumed after reload'});
        const log = readFileSync(join(base,'native.log'),'utf8');
        assert.match(log,new RegExp('reload fixture resolved general-purpose for ' + first));
        assert.equal([...log.matchAll(/No progress summaries for (\S+):/g)].filter(m => m[1] === first).length,2);
        assert.doesNotMatch(log,/source=agent:|source=agent_summary/);
        console.log('PASS · reload-followup restores both live rows, correction, stop, pane and the retyped resume.');
        return;
      } else if (hold) {
        if (scenario === 'native-ui-stop') {
          await say('/tasks');
          await terminal.waitFor(view => view.includes('GLM 5.3 · Start assignment') && view.includes('x to stop'),
            {label:'native task manager shows a stop action'});
          writeFileSync(join(base,'tasks.txt'), await terminal.text());
          terminal.write('x');
        } else if (scenario === 'pane-stop') {
          await say('/rh agents');
          await click('● Start assignment');
          await terminal.waitFor('‹ Agents');
          await terminal.waitFor('Tell GLM 5.3 what to change');
          await terminal.pump(500);
          writeFileSync(join(base,'agent-pane.txt'), await terminal.text());
          await click('Stop');
        } else {
          await say(scenario === 'native-stop' ? 'Stop the native task.' : 'Stop the rh-mod agent.');
        }
        await terminal.waitFor(() => turns().length === 1 && turns()[0].state === 'stopped',
          {label:'gateway persisted stop'});
        await terminal.waitFor(view => /Agent ".*" was stopped/.test(view), {label:'native stop result'});
      } else {
        if (follow) {
          await terminal.waitFor(() => events(audit).some(reported), {label:'first automatic reply'});
          titleBeforeFollowUp = taskTitle();
          if (reopen) {
            await terminal.waitFor(view => view.includes(REPORT),{label:'first reply recorded before restart'});
            writeFileSync(join(base,'before-restart.txt'), await terminal.text());
            await restart('SIGHUP');
          }
          if (paneFollow) {
            await say('/rh agents');
            await click('✓ Start assignment');
            await terminal.waitFor('Message GLM 5.3');
            writeFileSync(join(base,'agent-pane.txt'), await terminal.text());
            await fillPane('follow-up','Message GLM 5.3','Check the other caller.');
          } else await say('Send a native follow-up.');
          if (scenario === 'send-message') {
            await terminal.waitFor(() => turns().length === 2 && turns()[1].state === 'running',
              {label:'the second turn is running'});
            await captureAgentRow('resumed-row', 'OpenCode · GLM 5.3', /\b[123]s(?: · ↓ ≥?[\d.,]+k? tok)?$/);
          }
        }
        if (scenario === 'watchdog') {
          // Open the task's own transcript while the agent works, past the stall limit.
          await terminal.waitFor(() => Date.now() - asked > 55000,
            {label:'the agent works past the stall limit', timeoutMs:70000});
          await openTask('task-running.txt');
        }
        if (scenario === 'correction') await say('Correct the native task.');
        if (scenario === 'pane-steer') {
          await say('/rh agents');
          await click('● Start assignment');
          await terminal.waitFor('Tell GPT-6.2-Sol what to change');
          await fillPane('steer-agent','Tell GPT-6.2-Sol what to change','Focus on the error path.');
        }
        if (scenario === 'permission') {
          await terminal.waitFor('Allow once',{label:'harness permission in the parent conversation'});
          writeFileSync(join(base,'request.txt'),await terminal.text());
          await terminal.pump(400); // The dialog binds its handler just after drawing.
          terminal.write('\r');
        }
        if (scenario === 'question-secret') {
          const secretValue = 'ghp_InstalledSecretToken42';
          await terminal.waitFor('An agent is waiting for a secret answer in the rh-mod pane.',
            { label:'secret question notice reaches the parent without question text' });
          await terminal.waitFor(view => view.includes('‹ Agents') && view.includes('Enter the deployment token.') && view.includes('Type secret answer'),
            { label:'secret answer pane opens automatically for the person' });
          writeFileSync(join(base, 'secret-pane.txt'), await terminal.text());
          await fillPane('answer-0', 'Type secret answer', secretValue);
          await terminal.waitFor(() => events(audit).some(reported),
            { label:'agent completes after secret answer is entered in pane', timeoutMs:30000 });
          await terminal.waitFor('Secret answered', { label:'agent detail screen shows Secret answered' });
          writeFileSync(join(base, 'secret-answered.txt'), await terminal.text());
          assert.equal(turns()[0].reply, 'Authenticated with secret (' + secretValue.length + ' chars)');
          const harnessResults = events(join(base, 'harness-events.jsonl')).filter(e => e.method === 'question-result');
          assert.deepEqual(harnessResults.map(e => e.params), [{ answers: { token: { answers: [secretValue] } } }]);
          // Secret value and question text never pass through Claude or answer_agent.
          const auditRaw = readFileSync(audit, 'utf8');
          assert.equal(auditRaw.includes(secretValue), false, 'Secret leaked into Claude API traffic');
          assert.equal(auditRaw.includes('Enter the deployment token.'), false, 'Secret question text leaked to Claude');
          assert.equal(events(audit).some(e => ['AskUserQuestion', 'mcp__rh__answer_agent'].includes(e.output?.name)), false);
          // Secret never appears in Claude transcripts, debug logs, or activity.sqlite.
          const sessionTranscripts = readdirSync(join(profile, 'projects'), { recursive: true })
            .filter(name => name.endsWith('.jsonl'))
            .map(name => readFileSync(join(profile, 'projects', name), 'utf8')).join('\n');
          assert.equal(sessionTranscripts.includes(secretValue), false, 'Secret leaked into Claude transcript');
          assert.equal(logText().includes(secretValue), false, 'Secret leaked into Claude debug log');
          for (const suffix of ['', '-wal', '-shm']) {
            if (existsSync(dbFile + suffix))
              assert.equal(readFileSync(dbFile + suffix).includes(secretValue), false, 'Secret leaked into ' + dbFile + suffix);
          }
          const qRow = readActivity('SELECT answers, closed FROM agent_questions')[0];
          assert.equal(qRow.closed, 1);
          assert.equal(JSON.parse(qRow.answers).token.answered, true);
          assert.equal(JSON.parse(qRow.answers).token.secret, true);
          const obs = readActivity("SELECT kind, body FROM observations WHERE kind='secret-answered'");
          assert.equal(obs.length, 1);
          assert.equal(obs[0].body.includes(secretValue), false);
          console.log('PASS · question-secret opens the pane directly, delivers only to Codex, and keeps the secret out of Claude, transcripts, logs, and SQLite.');
          return;
        }
        if (asking) {
          await terminal.waitFor('An agent has a question about its assignment.',{label:'harness question reaches the parent'});
          if (scenario === 'question-card') {
            await terminal.waitFor('Start assignment (Codex · gpt-6.2-sol) asks: What format should I use?');
            await terminal.waitFor('Use Markdown for the release note.');
            await terminal.pump(250);
            terminal.write('\r');
          } else {
            await captureAgentRow('request', 'Codex · GPT-6.2-Sol', /▲ Codex · GPT-6\.2-Sol  Start assignment .* Needs answer +\d+s(?: · ↓ ≥?[\d.,]+k? tok)?$/);
            await terminal.waitFor('Asks: What format should I use?', { label:'full question in the native agent row' });
            if (scenario === 'question-stop') {
              terminal.write('\x1b[O'); // Report losing focus after the terminal is fully drawn.
              await terminal.waitFor(() => readActivity('SELECT id FROM agent_block_notices').length === 1,
                { label:'one alert for a blocked agent while the terminal is blurred' });
              terminal.write('\x1b[I');
              await say('Stop the native task.');
              await terminal.waitFor(() => turns()[0]?.state === 'stopped', { label:'question agent stopped' });
              await terminal.waitFor(() => readActivity('SELECT announced FROM agent_questions')[0]?.announced === 2,
                { label:'rh-mod withdrew the relayed question' });
              await say('Give the agent Markdown.');
              await terminal.waitFor(() => events(audit).some(e => JSON.stringify(e.input).includes('This agent is no longer waiting for an answer.')),
                { label:'Claude sees the late answer refusal' });
              assert.deepEqual(readActivity('SELECT answers,closed FROM agent_questions').map(row => [row.answers,row.closed]), [[null,1]]);
              assert.deepEqual(readActivity('SELECT cleared FROM agent_block_notices').map(row => row.cleared), [1]);
              assert.ok(events(audit).some(e => JSON.stringify(e.input).includes('Do not ask or answer it.')));
              console.log('PASS · question-stop withdraws the question and refuses a late tool answer.');
              return;
            }
            await say('Give the agent Markdown.');
            await captureAgentRow('finished', 'Codex · GPT-6.2-Sol', /✓ Codex · GPT-6\.2-Sol  Start assignment .* Done +\d+s(?: · ↓ (?:\?|≥?[\d.,]+k?) tok)?$/);
            assert.ok(existsSync(resumeReturn + '.held'), 'The native return was held while the row read Done');
            writeFileSync(resumeReturn, '');
          }
        }
        await terminal.waitFor(() => events(audit).filter(reported)
          .reduce((total,e) => total + (scenario === 'parallel' ? textOf(e).split('\n').filter(line => line.startsWith(REPORT)).length : 1),0) >= count,
          {label:'all automatic replies',timeoutMs:scenario === 'soak' ? 90000 : scenario === 'watchdog' ? 60000 : 30000});
        if (scenario === 'question-card') {
          await say('Give the agent Markdown.');
          await terminal.waitFor(() => events(audit).some(e => JSON.stringify(e.input).includes('This agent question already has an answer.')),
            { label:'Claude sees the duplicate answer refusal' });
          assert.equal(events(join(base,'harness-events.jsonl')).filter(e => e.method === 'question-result').length, 1);
        }
        if (scenario === 'watchdog') {
          await terminal.pump(800);
          await openTask('task-finished.txt', true);
          await say('Start the native helper after the watchdog.');
          await terminal.waitFor('The native helper started.');
          await terminal.waitFor('Checking the native fixture',
            {label:'the later native subagent displays its model-generated summary',timeoutMs:42000});
        }
      }
      await terminal.pump(300);
    } finally {
      // Each native task's own transcript, as evidence beside the terminal.
      if (existsSync(join(profile,'projects')))
        for (const name of readdirSync(join(profile,'projects'),{recursive:true}).filter(name => /subagents\/.*\.jsonl$/.test(name)))
          copyFileSync(join(profile,'projects',name),join(base,'task-' + name.split('/').pop()));
      writeFileSync(join(base, 'terminal.raw'), terminal.raw());
      transcript = await terminal.text();
      writeFileSync(join(base, 'terminal.txt'), transcript);
    }
    const all = events(audit);
    const messages = all.filter(e => !e.agent && (scenario !== 'watchdog' || e.stream));
    assert.ok(messages.length && messages.every(e => e.model === 'claude-opus-5-5'),
      'The carrier must not make a Claude model request');
    assert.ok(!all.some(e => JSON.stringify(e.system ?? '').includes('You were started by mistake. Use no tool.')),
      'The real carrier system prompt reached the model.');
    if (!sharedWorktree && scenario !== 'watchdog') {
      const logs = [readFileSync(join(base,'native.log'),'utf8'),
        ...(existsSync(join(base,'resumed.log')) ? [readFileSync(join(base,'resumed.log'),'utf8')] : [])].join('\n');
      assert.doesNotMatch(logs,/source=agent:/,'A relay must not call Claude even if the engine retypes it');
    }
    assert.equal(all.filter(e => e.agent).length, scenario === 'saved-claude' ? 1 : 0);
    if (!asking) assert.doesNotMatch(transcript, /Prompt from the rh plugin|plugin sent a message/i);
    assert.match(working ? transcript : readFileSync(join(base,'launch.txt'),'utf8'), launchRow);
    if (scenario === 'receipt-race') {
      assert.deepEqual(turns().map(t => t.state),['done']);
      assert.equal(messages.filter(reported).length,1);
      assert.doesNotMatch(transcript,/No assistant messages found|The result was already claimed|could not read the agent result|Agent ".*" failed/i);
      assert.match(readFileSync(join(base,'native.log'),'utf8'),/agent_completion.*exitPath=completed/);
      console.log('PASS · receipt-race through the installed Claude binary.');
      return;
    }
    if (scenario === 'worktree-crash') {
      assert.deepEqual(turns().map(t => t.state),['done','done']);
      assert.equal(new Set(turns().map(t => t.agent)).size,1,'SendMessage resumed the same harness agent');
      const resumed = readFileSync(join(base,'resumed.log'),'utf8');
      assert.doesNotMatch(resumed,/rh-mod native: answered/);
      assert.doesNotMatch(resumed,/source=agent_summary/);
      const paths = listWorktrees();
      writeFileSync(join(base,'worktrees-after-resume.txt'),paths);
      assert.equal(checkout(),before,'A resumed finish did not change the main checkout');
      assert.doesNotMatch(paths,/\.claude\/worktrees\//);
      console.log('PASS · worktree-crash through the installed Claude binary.');
      return;
    }
    assert.doesNotMatch(transcript, /Prompt dropped by a hook/);
    if (asking) {
      assert.match(transcript, /Monitor event: An agent has a question about its assignment\. · Agent question/);
      assert.doesNotMatch(transcript, /Monitor event:(?! An agent has a question about its assignment\. · Agent question)/);
    } else {
      assert.doesNotMatch(transcript, /Monitor event:/);
    }
    const requests = messages.flatMap(e => e.input).flatMap(m => m.content);
    // The worktree case also starts a native Claude subagent, and question scenarios relay their prompt via Monitor.
    const notices = requests.filter(b => b.text?.includes('<task-notification>') && !b.text.includes('Native helper') &&
      !(asking && b.text.includes('An agent has a question about its assignment.')));
    const ids = new Set(notices.flatMap(b => [...b.text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map(m => m[1])));
    if (scenario !== 'single') {
      const state = hold ? 'stopped' : scenario === 'failed' ? 'failed' : 'done';
      assert.deepEqual(turns().map(row => row.state), Array(count).fill(state));
      if (!hold) {
        assert.equal(ids.size, scenario === 'parallel' ? 2 : 1);
        assert.equal(notices.length, count);
        if (scenario === 'parallel') {
          const dispatch = all.find(e => Array.isArray(e.output) && e.output.filter(b => b.name === 'Agent').length === 2);
          assert.ok(dispatch,'Two Agent calls must come from the same assistant message');
          assert.match(notices.find(b => b.text.includes('Second assignment')).text,/Second OpenCode fixture answer/);
          assert.doesNotMatch(notices.find(b => b.text.includes('Start assignment')).text,/Second OpenCode fixture answer/);
          assert.ok(Math.max(...turns().map(t => t.started)) < Math.min(...turns().map(t => t.ended)),
            'Both agents must be running at the same time');
        }
        if (scenario === 'failed') {
          assert.match(transcript, /Agent ".*" failed: Fixture agent failed/);
          assert.doesNotMatch(transcript, /No assistant messages found/);
          assert.match(JSON.stringify(notices), /Fixture agent failed/);
        } else assert.match(transcript, /Agent ".*" finished/);
      }
      if (scenario === 'long' || scenario === 'soak') {
        const log = readFileSync(join(base,'native.log'), 'utf8');
        const wait = log.match(/rh-mod native: answered \S+ at step 0 after (\d+)ms budget=(\d+)→(\d+)/);
        assert.ok(wait && Number(wait[1]) >= (scenario === 'soak' ? 65000 : 11500) &&
          Number(wait[2])-Number(wait[3]) < 100, wait?.[0]);
        assert.equal(messages.length,3,'Only the parent launch, response and finish may call Claude');
      }
      if (sharedWorktree) {
        const dispatch = all.find(e => Array.isArray(e.output) && e.output.filter(b => b.name === 'Agent').length === 2);
        assert.deepEqual(dispatch?.output.map(b => b.input.isolation),['worktree','worktree']);
        assert.equal(dispatch.output[0].input.prompt,dispatch.output[1].input.prompt);
        assert.equal(dispatch.output[scenario === 'worktree' ? 0 : 1].input.subagent_type,'general-purpose');
        if (scenario !== 'worktree') {
          assert.ok(existsSync(resumeReturn + '.slow/done'),'The relay got to worktree creation before the native task');
          assert.match(readFileSync(resumeReturn + '.slow/args','utf8'),new RegExp('agent-' + relayId()),
            'The delayed worktree belonged to the rh-mod task');
        }
        // The engine keeps the native subagent's edited copy and removes the
        // relay's empty one. Both were present while the assignments ran.
        const paths = listWorktrees().split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9));
        const engine = paths.filter(p => /\.claude\/worktrees\//.test(p));
        assert.equal(engine.length,1,listWorktrees());
        assert.equal(readFileSync(join(engine[0],'helper-note.txt'),'utf8'),'Native helper note.\n');
        assert.ok(!engine[0].endsWith('agent-' + relayId()));
        // The engine removed the empty relay worktree and kept the native edit.
        assert.equal(checkout(),before,'The project checkout changed');
        assert.match(transcript,/Native helper/);
        const db = activityDatabase();
        try { assert.equal(db.prepare("SELECT json_extract(route,'$.workspace') AS workspace FROM agents").get().workspace,'worktree'); }
        finally { db.close(); }
      }
      // The task's own transcript, as Claude Code stores it: its first row is the assignment.
      const taskRows = () => readdirSync(join(profile,'projects'),{recursive:true})
        .filter(name => [...ids].some(id => name.endsWith('/subagents/agent-' + id + '.jsonl')))
        .map(name => readFileSync(join(profile,'projects',name),'utf8'));
      if (scenario === 'watchdog') {
        const log = readFileSync(join(base,'native.log'),'utf8');
        // The task outlived the stall limit on its own progress, and no model
        // was asked to summarise it.
        assert.ok(Number(log.match(/answered \S+ at step 0 after (\d+)ms/)[1]) > 45000);
        assert.doesNotMatch(log,/stall watchdog fired/);
        assert.match(log,/No progress summaries for/);
        const summaryRequests = [...log.matchAll(/Timer fired for agent (\S+)/g)];
        assert.equal(summaryRequests.length,1);
        assert.notEqual(summaryRequests[0][1],relayId());
        assert.ok(log.indexOf('source=agent_summary') > log.indexOf('rh-mod native: answered'),
          'Only the native helper after the watchdog should request a summary');
        assert.doesNotMatch(transcript,/stalled/);
        assert.equal(messages.findIndex(e => JSON.stringify(e.input).includes('Start the native helper after the watchdog.')),
          3,'Only the parent launch, response and finish may call Claude before the native helper');
        const running = readFileSync(join(base,'task-running.txt'),'utf8');
        const finished = readFileSync(join(base,'task-finished.txt'),'utf8');
        for (const view of [running, finished]) {
          assert.match(view,/❯ Have glm review the export API in the background\. fixture:steps/);
          for (const step of ['Reading src/agents.ts','Editing src/agents.ts','Running npm test -- export'])
            assert.ok(view.includes('● ' + step), step + '\n' + view);
        }
        assert.match(finished,/OpenCode fixture answer/);
        assert.doesNotMatch(finished,/Resume the assignment you started/);
        const [rows] = taskRows();
        const first = rows.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(row => row.type === 'user');
        assert.match(JSON.stringify(first.message.content),/Have glm review the export API/);
        // Only the findings reach the parent, not the steps.
        assert.doesNotMatch(JSON.stringify(notices),/Reading src\/agents\.ts/);
      }
      if (scenario === 'worktree-reopen') {
        // The first task's empty copy has been released. The follow-up kept
        // the same task ID and left no second copy behind.
        assert.doesNotMatch(listWorktrees(),/\.claude[\/]worktrees/);
        assert.equal(checkout(),before,'The project checkout changed');
      }
      if (scenario === 'progress-retry') assert.ok(existsSync(resumeReturn),'The waiter fault actually ran');
      if (follow) {
        const logs = [readFileSync(join(base,'native.log'),'utf8'), ...(reopen ? [readFileSync(join(base,'resumed.log'),'utf8')] : [])].join('\n');
        const [id] = ids;
        assert.equal([...logs.matchAll(/No progress summaries for (\S+):/g)].filter(m => m[1] === id).length,2);
        assert.ok([...logs.matchAll(/classic.SubagentStart settled/g)].length >= 2);
        assert.equal(taskTitle(),titleBeforeFollowUp,'The follow-up must keep the task title');
      }
      if (scenario === 'saved-claude') {
        const db = activityDatabase();
        try {
          const row = db.prepare("SELECT json_extract(route,'$.adapter') AS adapter, json_extract(route,'$.harness') AS account, json_extract(route,'$.profileId') AS profile FROM agents").get();
          assert.equal(row.adapter, 'Claude');
          assert.equal(row.account, 'Work Claude');
          assert.ok(row.profile);
        } finally { db.close(); }
      }
      if (scenario === 'correction' || scenario === 'pane-steer') {
        const db = activityDatabase();
        try {
          const rows = db.prepare("SELECT message,state FROM turn_instructions").all();
          assert.equal(rows.length,1);
          assert.match(rows[0].message, /error path/);
          assert.equal(rows[0].state,'accepted');
        } finally { db.close(); }
      }
      if (scenario === 'permission') assert.equal(turns()[0].reply,'Permission fixture answer');
      if (asking) {
        assert.equal(turns()[0].reply,'Agent used Markdown');
        const input = JSON.stringify(messages.flatMap(event => event.input));
        assert.match(input,/Otherwise use AskUserQuestion, name the agent, and keep its options and descriptions\./);
        assert.equal(messages.filter(event => event.output.name === 'AskUserQuestion').length, scenario === 'question-card' ? 1 : 0);
        assert.equal(messages.filter(event => event.output.name === 'mcp__rh__answer_agent').length, scenario === 'question-card' ? 2 : 1);
      }
      console.log('PASS · ' + scenario + ' through the installed Claude binary.');
      return;
    }
    const tools = messages.map((e) => e.output).filter((output) => output.type === 'tool_use');
    const launched = tools.filter((tool) => tool.name !== 'Read');
    assert.ok(launched.length === 1 && launched[0].name === 'Agent', JSON.stringify(launched));
    assert.equal(launched[0].input.subagent_type, 'rh:glm-5-3', JSON.stringify(launched));
    const queued = messages.filter((e) => textOf(e).includes('You can keep working here.'));
    const returned = messages.filter((e) => textOf(e).startsWith(REPORT));
    assert.ok(queued.length === (working ? 0 : 1) && returned.length === 1, JSON.stringify(messages.map((e) => e.output)));
    if (working) {
      const reads = tools.filter((tool) => tool.name === 'Read');
      assert.equal(reads.length, 1);
      const sameStep = JSON.stringify(returned[0].input);
      assert.doesNotMatch(sameStep, /plugin sent a message while you were working|This is how Claude Code surfaces prompts/);
      assert.ok(sameStep.includes(reads[0].id) && sameStep.includes(readFileSync(caller, 'utf8')), sameStep);
    }
    const db = new DatabaseSync(join(trial, 'home/.rh-mod/activity.sqlite'));
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('PRAGMA busy_timeout=5000');
    let answer;
    try {
      const done = db.prepare("SELECT state,reply FROM turns WHERE state='done'").all();
      assert.equal(done.length, 1);
      answer = done[0].reply;
      assert.equal(db.prepare('SELECT count(*) AS turns FROM turns').get().turns, 1);
    } finally {
      db.close();
    }
    assert.equal(answer, 'OpenCode fixture answer');
    assert.equal(returned[0].output.text, REPORT + answer);
    assert.match(transcript, /Agent "GLM 5.3 · Start assignment" finished/);
    assert.match(JSON.stringify(returned[0].input), /<task-notification>/);
    assert.ok(JSON.stringify(returned[0].input).includes(answer));
    const transcripts = readdirSync(join(profile, 'projects'), { recursive: true })
      .filter((name) => name.endsWith('.jsonl')).map((name) => join(profile, 'projects', name));
    const visible = transcripts.flatMap(events).filter((message) => message.type === 'assistant');
    assert.ok(visible.some((m) => m.message.content.some((block) => block.text === REPORT + answer)),
      'Claude did not record the returned answer in the conversation');
    const where = working ? 'at the next step of a busy Claude turn' : 'in the idle Claude conversation';
    console.log(`PASS · One person prompt, one GLM delegation, one automatic reply ${where}, `
      + "with the agent's actual finding. Stock interactive CLI, loopback parent, local ACP agent fixture.");
  } finally {
    releaseRows();
    undoReload();
    if (['question','receipt-race'].includes(scenario)) writeFileSync(resumeReturn, '');
    if (otherHost) await otherHost.kill('SIGHUP');
    if (terminal) await terminal.kill('SIGHUP');
    if (proxy) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); }
    await stop(server);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length > 2) {
    const output = resolve(process.argv[2]);
    mkdirSync(dirname(output), { recursive: true });
    mkdirSync(output); // Refuse to reuse a folder that holds an earlier run.
    const args = process.argv.slice(3);
    // Live SQLite and harness state stay on the container's native filesystem.
    // Only the evidence goes through the Docker bind mount.
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mod-claude-return-')));
    try {
      await check(directory, args.includes('--busy'), args.find(a => !a.startsWith('--')));
    } finally {
      for (const file of readdirSync(directory).filter(name => /\.(txt|raw|log|jsonl)$/.test(name)))
        copyFileSync(join(directory,file),join(output,file));
      rmSync(directory,{recursive:true,force:true,maxRetries:3});
    }
  } else {
    for (const [working, scenario] of [[false,'single'],[true,'single'],[false,'parallel'],[false,'failed'],
      [false,'gateway-stop'],[false,'native-stop'],[false,'send-message'],[false,'correction'],[false,'long'],[false,'worktree'],
      [false,'saved-claude'],[false,'reopen-followup'],[false,'worktree-reopen'],[false,'native-ui-stop'],[false,'pane-followup'],
      [false,'permission'],[false,'question'],[false,'question-card'],[false,'question-stop'],[false,'question-secret'],
      [false,'typed-ask-carrier'],[false,'pane-reply-carrier'],[false,'message-agent-carrier'],[false,'launch-unlisted'],
      [false,'receipt-race'],[false,'progress-retry'],[false,'worktree-crash'],[false,'reload-followup'],[false,'watchdog'],
      [false,'monitor-busy'],[false,'worktree-rh-first'],[false,'slow-worktree'],[false,'reopen-running']]) {
      const directory = mkdtempSync(join(tmpdir(), 'rh-mod-claude-return-'));
      try {
        await check(realpathSync(directory), working, scenario);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
}
