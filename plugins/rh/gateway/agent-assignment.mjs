import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { asyncTransaction, parseJson as json, transaction } from './database.mjs';
import { findAgent, insertAgent, setAgentTaskSummary } from './agent-store.mjs';
import {
  claimInlineQuestion,
  countAgentTurns,
  failQueuedBatch,
  getLatestTurn,
  insertQueuedTurn,
  isTerminalState as terminal,
} from './turn-store.mjs';
import {
  deleteRunOwner,
  getLaunchReceipt,
  getReceipt,
  insertReceipt,
  insertRunBase,
  isClearedReceipt,
  markChatReturnInline,
} from './receipt-store.mjs';
import { getStoredSpace } from './worktree-store.mjs';
import { discardedAgent, projectLock, reportCleanup, tidy, tidyMergedProject, tidyProject, worktreeBusy, worktreeLock } from './agent-worktree.mjs';
import { followupSessionRefusal, needed, requireFollowupState } from './agent-eligibility.mjs';
import { agentView, batchAgents, waitForAgents } from './agent-views.mjs';
import { builtins, installedHarnesses } from './installed.mjs';
import { recheckSignedOutHarness } from './model-list.mjs';
import { isSecretQuestion, turnOwner } from './steering.mjs';
import { processStart } from './turn-lifecycle.mjs';
import { startingPoint } from './worktrees.mjs';
import { routeStep } from '../models.js';
import { signedOutMessage } from '../signed-out.js';

const now = () => Date.now();

export async function agentStartStatus(ctx, { requestId, session, acceptBefore }) {
  const { db, root } = ctx;
  const read = () => {
    const receipt = getReceipt(db, root, requestId);
    if (!receipt || receipt.batch === 'cleared') return null;
    if ((receipt.session || '') !== (session || '')) throw Error('This request belongs to another Claude conversation.');
    return getLaunchReceipt(db, receipt.batch);
  };
  const committed = read();
  if (committed) return committed;
  // A missing receipt is definitive only once no new start can commit. If the
  // sender may still be alive, wait past its cutoff, then fence any in-flight
  // write: either we see its commit or it checks the cutoff under the lock.
  while (now() < acceptBefore) await delay(acceptBefore - now());
  return transaction(db, read);
}

async function requireSignedIn(ctx, route, directory) {
  const { accounts, auth } = ctx;
  if (route.profileId) {
    const profile = accounts.lookup(route.profileId);
    if (profile?.state === 'needs sign-in') throw Error(signedOutMessage(profile.name, { savedClaude: true }));
    return;
  }
  const adapter = route.adapter || route.harness;
  if (!Object.hasOwn(builtins, adapter) || !auth?.isSignedOut(adapter)) return;
  if (await recheckSignedOutHarness(adapter, { accounts, root: directory || ctx.root, auth })) {
    throw Error(signedOutMessage(adapter));
  }
}

async function routeFor(ctx, step, installed) {
  const { accounts, disabled } = ctx;
  if (!step || typeof step !== 'object' || Array.isArray(step)) throw Error('Choose a harness.');
  const named = (!step.adapter || step.adapter === 'Claude') && accounts.lookup(step.harness);
  if (named || step.profileId) {
    if (step.adapter && step.adapter !== 'Claude')
      throw Error('A Claude account must run through Claude Code.');
    step = { ...step, adapter: 'Claude', profileId: step.profileId || named.id };
  }
  disabled.requireEnabled(step);
  needed(step.model, 'model from list_models');
  const selectedModel = step.model;
  step = routeStep(step);
  const model = (step.exactModel ? selectedModel : step.model).trim();
  const workspace = step.workspace ?? 'project';
  if (!['project', 'worktree'].includes(workspace)) throw Error('Choose the project directory or a private worktree.');
  if (step.autoHarness && step.provider === 'openai' && step.adapter === 'Codex') {
    if (
      !installed.find((h) => h.name === 'Codex')?.found &&
      installed.find((h) => h.name === 'OpenCode')?.found
    )
      step = { ...step, adapter: 'OpenCode' };
  }
  disabled.requireEnabled(step);
  const adapter = step.adapter || step.harness;
  if (!Object.hasOwn(builtins, adapter)) throw Error('Unknown harness.');
  const args = builtins[adapter];
  if (!installed.some((h) => h.name === adapter && h.found))
    throw Error('Install ' + args[0] + ' and sign in with its CLI, then try again.');
  const routed = {
    harness: needed(step.harness, 'harness'),
    adapter,
    ...(adapter === 'Claude' ? accounts.route(step) : {}),
    model,
    effort: step.effort,
    provider: step.provider,
    workspace,
  };
  await requireSignedIn(ctx, routed);
  return routed;
}

function requestDigest(action, input, message) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        action,
        action === 'followup' ? input.agentId : '',
        input.route ?? null,
        message,
        ...(input.summary ? [{ summary: input.summary }] : []),
        ...(input.directory ? [input.directory] : []),
      ]),
    )
    .digest('hex');
}

export function renameTask(db, agentId, summary) {
  if (summary) setAgentTaskSummary(db, agentId, needed(summary, 'task summary').slice(0, 100));
}

async function schedule(ctx, action, input, project = ctx.root, expectedTurn) {
  const { db, root, disabled, locks, entryPath } = ctx;
  const message = needed(input.message, 'message'),
    requestId = input.requestId || randomUUID(),
    digest = requestDigest(action, input, message);
  function existing() {
    const row = getReceipt(db, project, requestId);
    if (row?.session && row.session !== input.session)
      throw Error('This request belongs to another Claude conversation.');
    if (row && row.digest !== digest) throw Error('This request ID already names a different assignment.');
    if (row?.batch === 'cleared') throw Error('The history for that request was cleared.');
    return row?.batch;
  }
  const prior = existing();
  if (prior) return prior;
  const timedAgentStart = action === 'start' && input.agentLaunch === true;
  if (timedAgentStart && !Number.isSafeInteger(input.acceptBefore)) throw Error('An Agent launch needs a deadline.');
  const ownerPid = process.ppid > 1 ? process.ppid : null;
  const ownerStart = ownerPid ? await processStart(ownerPid) : null;
  const route = action === 'start' ? await routeFor(ctx, input.route, await installedHarnesses()) : null;
  const batch = randomUUID();
  let directory = project, restart = false;
  if (action === 'start' && input.directory) {
    directory = await realpath(resolve(root, needed(input.directory, 'project directory')));
    const within = relative(root, directory);
    if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within))
      throw Error('Choose a project inside this Claude workspace.');
    route.directory = directory;
  }
  const checkCutoff = () => {
    if (input.acceptBefore !== undefined && now() >= input.acceptBefore)
      throw Error('The gateway could not confirm the agent start in time.');
  };
  let origin = null;
  let accepted;

  const commitReservation = async () => {
    const record = () => {
      checkCutoff();
      const existingBatch = existing();
      if (existingBatch) return existingBatch;
      let agentId;
      if (action === 'followup') {
        const agent = findAgent(db, root, input.agentId, input.session),
          current = agentView(ctx, agent.id, false, input.session);
        const savedRoute = json(agent.route);
        if (savedRoute.discarded) throw Error(discardedAgent);
        disabled.requireEnabled(savedRoute);
        requireFollowupState(db, agent, getLatestTurn(db, agent.id), expectedTurn);
        const mixed = agent.root !== root && countAgentTurns(db, agent.id) !== current.turnCount;
        const sessionRefusal = followupSessionRefusal(agent, turnOwner(db, current.turnId), input.session, mixed);
        if (sessionRefusal) throw Error(sessionRefusal);
        if (locks.present(worktreeLock(agent.id))) throw Error(worktreeBusy);
        if (restart !== Boolean(getStoredSpace(db, agent.id)?.removed))
          throw Error('This agent’s worktree was removed while the follow-up was being prepared. Send it again.');
        renameTask(db, agent.id, input.summary);
        agentId = agent.id;
      } else {
        disabled.requireEnabled(route);
        if (input.summary) route.taskSummary = needed(input.summary, 'task summary').slice(0, 100);
        agentId = randomUUID();
        insertAgent(db, { id: agentId, root, brief: message, route });
      }
      if (origin) insertRunBase(db, batch, origin);
      const createdAt = now();
      insertQueuedTurn(db, { agentId, batch, input: message, at: createdAt });
      insertReceipt(db, {
        project, requestId, digest, batch,
        session: input.session, returnToChat: input.returnToChat, at: createdAt,
        ownerPid, ownerStart,
      });
      return batch;
    };
    if (timedAgentStart) {
      return asyncTransaction(db, async () => {
        const reserved = record();
        // The child must update run_owners before doing any work. That write
        // waits for this transaction and finds no owner if spawn failed, we
        // reached the cutoff, or this gateway was killed before committing.
        if (reserved === batch) {
          await spawnRunner(batch, project, entryPath);
          checkCutoff();
        }
        return reserved;
      });
    }
    return transaction(db, record);
  };

  // Hold projectLock through DB turn reservation so clearHistory cannot interleave with admission.
  accepted = await locks.hold(projectLock(project), async () => {
    const already = existing();
    if (already) return already;

    if (action === 'followup') {
      const agent = findAgent(db, root, input.agentId, input.session);
      const savedRoute = json(agent.route);
      if (savedRoute.discarded) throw Error(discardedAgent);
      disabled.requireEnabled(savedRoute);
      directory = savedRoute.directory || project;
      await requireSignedIn(ctx, savedRoute, directory);
      if (expectedTurn !== undefined) requireFollowupState(db, agent, getLatestTurn(db, agent.id), expectedTurn);
      if (await locks.held(worktreeLock(agent.id))) {
        if (expectedTurn !== undefined) requireFollowupState(db, agent, getLatestTurn(db, agent.id), expectedTurn);
        throw Error(worktreeBusy);
      }
      // Merged work is already in the checkout. Its worktree goes, and this turn starts from HEAD.
      await tidy(ctx, agent.id).catch((error) => {
        throw Error('The worktree of the merged edits could not be removed, so this follow-up cannot start fresh. ' + error.message);
      });
      restart = Boolean(getStoredSpace(db, agent.id)?.removed);
      if (restart) origin = await startingPoint(directory);
      return commitReservation();
    }

    if (route?.workspace === 'worktree') {
      origin = await startingPoint(directory);
    }

    return commitReservation();
  }, { busy: 'Project history is being cleared or another assignment is starting. Try again.' });

  if (!timedAgentStart && accepted === batch) await launchRunner(ctx, batch, project);
  return accepted;
}

async function spawnRunner(batch, project, entryPath) {
  const child = spawn(
    process.execPath,
    ['--no-warnings', entryPath, 'work', batch],
    { cwd: project, detached: true, stdio: 'ignore', env: process.env },
  );
  await new Promise((ok, fail) => {
    child.once('spawn', ok);
    child.once('error', fail);
  });
  child.unref();
}

async function launchRunner(ctx, batch, project = ctx.root) {
  try {
    await spawnRunner(batch, project, ctx.entryPath);
  } catch (e) {
    transaction(ctx.db, () => {
      failQueuedBatch(ctx.db, batch, e.message, now());
      deleteRunOwner(ctx.db, batch);
    });
  }
}

export async function submit(ctx, action, input, expectedTurn) {
  const { db, root } = ctx;
  if (action === 'start' && input.agentLaunch === true) {
    let batch;
    try { batch = await schedule(ctx, action, input); }
    catch (error) { return { refused: String(error.message).slice(0, 4000) }; }
    // A lost or unreadable response is not a refusal. The hook can recover
    // it from the committed receipt even if reading this view now fails.
    return getLaunchReceipt(db, batch);
  }
  if (action === 'followup' && input.requestId &&
      isClearedReceipt(db, root, input.requestId, requestDigest(action, input, needed(input.message, 'message'))))
    throw Error('The history for that request was cleared.');
  const project = action === 'followup' ? findAgent(db, root, input.agentId, input.session).root : root;
  const batch = await schedule(ctx, action, input, project, expectedTurn);
  await tidyProject(ctx, project, [], 0).catch(reportCleanup('tidyProject'));
  await tidyMergedProject(ctx, project).catch(reportCleanup('tidyMergedProject'));
  const agents = await waitForAgents(ctx, () => batchAgents(ctx, batch, true, input.session, input.latestOnly === true), input.waitMs, project);
  return finishInline(db, batch, input, agents, project);
}

function finishInline(db, batch, input, agents, project) {
  if (input.inlineResult && input.session) {
    for (const agent of agents) {
      if (!agent.question || isSecretQuestion(agent.question)) continue;
      if (!claimInlineQuestion(db, agent.question.id, agent.turnId)) delete agent.question;
    }
  }
  if (input.inlineResult && input.session && agents.every((agent) => agent.ended && terminal(agent.state))) {
    markChatReturnInline(db, batch, project, input.session);
  }
  return agents;
}
