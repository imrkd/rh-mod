import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, transaction } from './database.mjs';
import {
  finishNativeAttachCleanup,
  finishRecoveredNativeCleanup,
  reconcileAtStart,
  recordUnfinished,
  releaseNativeWorktree,
  reportCleanup,
  tidyMergedProject,
  tidyProject,
} from './agent-worktree.mjs';
import { work } from './agent-runner.mjs';
import {
  activeLoop,
  activityMessage,
  activityView,
  chatSummary,
  listAgents,
  readAgentStatus,
  readReplyFile,
  turnHistory,
} from './agent-views.mjs';
import { agentStartStatus, submit } from './agent-assignment.mjs';
import { claimQuestion, messageAgent, steerAgent, stop, stopSession } from './agent-steering.mjs';
import { clearHistory, discard } from './agent-landing.mjs';
import { nextCompletion, waitForNative } from './agent-completions.mjs';
import { agentBlocks } from './agent-blocks.mjs';
import { decidePermission, permissionSettings, revokeApproval } from './agent-permissions.mjs';
import { chatReturn, nativeTask } from './chat-returns.mjs';
import { accountRegistry } from './claude-accounts.mjs';
import { gatewayCodeRevision } from './code-revision.mjs';
import { catalog } from './context.mjs';
import { dataFolder } from './data-folder.mjs';
import { disabledHarnesses } from './disabled-harnesses.mjs';
import { harnessAuth } from './harness-auth.mjs';
import { accountTarget, harnessTarget } from '../disabled-harnesses.js';
import { signedOutMessage } from '../signed-out.js';
import { listModels } from './model-list.mjs';
import { priceCatalog, schedulePriceRefresh } from './model-prices.mjs';
import { scoreCatalog, scheduleScoreRefresh } from './model-scores.mjs';
import { conversationRunRoot, projectUsage, projectView } from './project.mjs';
import { quotaReadings } from './quota-readings.mjs';
import { answerAgent, answerSecret } from './steering.mjs';
import { storeLocks } from './store-locks.mjs';
import { reconcileRunners } from './turn-lifecycle.mjs';

// A runner reports the gateway code it loaded at boot.
const runnerRevision = process.argv[2] === 'work' ? gatewayCodeRevision() : null;
const root = await realpath(process.cwd());
const rawHome = dataFolder();
await mkdir(rawHome, { recursive: true, mode: 0o700 });
const home = await realpath(rawHome);
const db = await openDatabase(join(home, 'activity.sqlite')).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
const disabled = disabledHarnesses(db);
const auth = harnessAuth(db);
const accounts = accountRegistry(db, disabled, auth);
const locks = storeLocks(db);
const ctx = {
  db, root, home, disabled, auth, accounts, locks,
  runnerRevision, entryPath: fileURLToPath(import.meta.url),
};

function storedSignedOutTargets() {
  const targets = {};
  for (const harness of auth.listSignedOut()) {
    if (disabled.isHarnessDisabled(harness)) continue;
    const key = harnessTarget(harness);
    if (key) targets[key] = signedOutMessage(harness);
  }
  for (const profile of accounts.view().profiles) {
    if (profile.disabled || profile.state !== 'needs sign-in') continue;
    targets[accountTarget(profile.id)] = signedOutMessage(profile.name, { savedClaude: true });
  }
  return targets;
}

async function run(action, input) {
  if (action === 'agent-models') {
    schedulePriceRefresh(db, home);
    scheduleScoreRefresh(db, home);
    const listed = await listModels({}, accounts, {
      registration: true, knownOnly: input.knownOnly, prices: priceCatalog(db), scores: scoreCatalog(db), disabled, auth,
    });
    const signedOutTargets = { ...storedSignedOutTargets(), ...(listed.signedOutTargets || {}) };
    return {
      ...listed,
      disabled: disabled.list(),
      disabledNames: disabled.labels(),
      ...(Object.keys(signedOutTargets).length ? { signedOutTargets } : {}),
    };
  }
  if (action === 'disabled-harnesses') {
    db.exec('PRAGMA busy_timeout=200');
    const signedOutTargets = storedSignedOutTargets();
    return {
      disabled: disabled.list(),
      disabledNames: disabled.labels(),
      ...(Object.keys(signedOutTargets).length ? { signedOutTargets } : {}),
    };
  }
  if (action === 'tidy-merged') {
    db.exec('PRAGMA busy_timeout=200');
    await tidyProject(ctx, root, [], 0).catch(reportCleanup('tidyProject'));
    const removed = await tidyMergedProject(ctx, root).catch((error) => {
      reportCleanup('tidyMergedProject')(error);
      return [];
    });
    return { removed };
  }
  if (action === 'stop-session') {
    db.exec('PRAGMA busy_timeout=500');
    return stopSession(ctx, input.session);
  }
  if (action === 'agent-start-status') return agentStartStatus(ctx, input);
  if (action === 'wait-native-return' || action === 'wait-native-progress') return waitForNative(ctx, action, input);
  if (action === 'chat-return' || action === 'native-task') {
    db.exec('PRAGMA busy_timeout=200');
    if (action === 'chat-return') {
      const result = chatReturn(db, root, input);
      // Native reporting precedes the engine's release hook. Only a receipt
      // settled by Monitor has no native release to acknowledge the removal.
      if (result?.recorded && !input.nativeReport && ['submitted', 'saved'].includes(input.action))
        await finishRecoveredNativeCleanup(ctx, input).catch(reportCleanup('finishRecoveredNativeCleanup'));
      return result;
    }
    if (input.action === 'release-worktree') return releaseNativeWorktree(ctx, input);
    const binding = input.action === 'attach' ? transaction(db, () => nativeTask(db, root, input)) : nativeTask(db, root, input);
    await finishNativeAttachCleanup(ctx, binding, input);
    return binding;
  }
  reconcileRunners(db, root);
  await recordUnfinished(ctx, root, input.session || '');
  await reconcileAtStart(ctx, input.session);
  if (action === 'project-history') return clearHistory(ctx, input);
  if (action === 'turns') return turnHistory(ctx, input);
  if (action === 'claude-account') return accounts.manage(input);
  if (action === 'set-harness-disabled') return { ...disabled.setDisabled(input), profiles: accounts.view().profiles };
  if (action === 'claude-session-allowance') return accounts.sessionAllowance(input);
  if (action === 'chat-summary') return chatSummary(ctx, input);
  if (action === 'quota-reading') {
    const force = input.refresh === true;
    const budget = Number.isSafeInteger(input.readBudgetMs) && input.readBudgetMs > 0
      ? Math.min(input.readBudgetMs, 5500) : undefined;
    const [external, claude] = await Promise.all([
      quotaReadings(db, root, input.session || '', force, budget, disabled, auth),
      accounts.planReadings(force, budget),
    ]);
    const readings = [...external.readings, ...claude.readings];
    const samples = [...external.samples, ...claude.samples];
    return {
      readings, samples,
      ...(input.includeProfiles ? { profiles: accounts.view().profiles, claudeCheckedAt: claude.checkedAt } : {}),
    };
  }
  if (action === 'accounts') return accounts.view();
  if (action === 'list-models') {
    schedulePriceRefresh(db, home);
    scheduleScoreRefresh(db, home);
    return listModels(input, accounts, { prices: priceCatalog(db), scores: scoreCatalog(db), disabled, auth });
  }
  if (action === 'catalog') return catalog(accounts.view().profiles, input.agyPicker === true, disabled, auth);
  if (action === 'activity-message') return activityMessage(ctx, input);
  if (action === 'activity') return activityView(ctx, input);
  if (action === 'usage') return projectUsage(projectView(db, conversationRunRoot(db, root, input.session, input.run) || root, {
    session: input.session || '', runId: input.run || '', chatOnly: input.scope === 'chat',
  }), Boolean(input.run));
  if (action === 'active-loop') return activeLoop(ctx, input);
  if (action === 'list') return listAgents(ctx, input);
  if (action === 'completion') return nextCompletion(ctx, input);
  if (action === 'agent-blocks') return agentBlocks(db, root, input);
  if (action === 'permission-answer') return decidePermission(db, root, input);
  if (action === 'permissions') {
    if (input.revoke) revokeApproval(db, root, input.revoke);
    return permissionSettings(db, root, input.session || '');
  }
  if (action === 'reply-file') return readReplyFile(ctx, input);
  if (action === 'status') return readAgentStatus(ctx, input);
  if (action === 'steer') return steerAgent(ctx, input);
  if (action === 'message-agent') return messageAgent(ctx, input);
  if (action === 'claim-question') return claimQuestion(ctx, input);
  if (action === 'answer-agent') return answerAgent(db, root, input);
  if (action === 'answer-secret') return answerSecret(ctx, input);
  if (action === 'stop') return stop(ctx, input.agentId, input.session, input.expectedTurn);
  if (action === 'discard') return discard(ctx, input);
  if (action === 'start' || action === 'followup') return submit(ctx, action, input);
  throw Error('Unknown action.');
}

try {
  const action = process.argv[2];
  if (action === 'work') {
    await work(ctx, process.argv[3]);
  } else {
    const chunks = [];
    let bytes = 0;
    for await (const part of process.stdin) {
      bytes += part.length;
      if (bytes <= 400000) chunks.push(part);
    }
    if (bytes > 400000)
      throw Error('The ' + String(action || 'gateway').slice(0, 80) + ' gateway request was too large (' + bytes + ' bytes).');
    const data = Buffer.concat(chunks).toString('utf8');
    console.log(JSON.stringify(await run(action, data ? JSON.parse(data) : {})));
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  db.close();
}
