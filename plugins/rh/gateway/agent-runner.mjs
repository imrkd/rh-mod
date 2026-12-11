import { relative } from 'node:path';
import { stat } from 'node:fs/promises';
import { parseJson as json, transaction } from './database.mjs';
import {
  recordSessionCost,
  setAgentAccountIdentity,
  updateAgentThread,
} from './agent-store.mjs';
import {
  closePendingTurnPermissions,
  failQueuedTurn,
  finishTurn,
  getTurnForRunner,
  getTurnState,
  recordObservation,
  requestStopTurn,
  saveTurnReply,
  setTurnActivity,
  setTurnContext,
  setTurnUsage,
  startQueuedTurn,
  touchTurnHeartbeat,
} from './turn-store.mjs';
import { claimRunOwner, deleteRunOwner, getRunBase, getRunOwner } from './receipt-store.mjs';
import {
  getPreviousTurnWithEvidence,
  getStoredSpace,
  insertWorktree,
  markTurnEvidenceIncomplete,
  markWorktreeCaptureFailed,
  setWorktreePreparation,
  storeSpace,
} from './worktree-store.mjs';
import {
  recordEdits,
  reportCleanup,
  retireUnedited,
  tidyMergedProject,
  tidyProject,
  worktreeLock,
} from './agent-worktree.mjs';
import { awaitPermission, hasAgentApproval, permissionTarget } from './agent-permissions.mjs';
import { stepLog } from './agent-steps.mjs';
import { runHarness } from './harnesses.mjs';
import { askAgentQuestion, instructionDelivery } from './steering.mjs';
import { ownerProcessAlive, UnknownOutcome } from './turn-lifecycle.mjs';
import { prepareWorkspace } from './worktree-preparation.mjs';
import { createWorkspace, recordIncludedFiles, verifyWorkspace } from './worktrees.mjs';
import { revisionRetired } from './worktree-edits.mjs';
import { disabledMessage } from '../disabled-harnesses.js';

const now = () => Date.now();

// What an agent is told on its first turn in a worktree. Git shares more with the developer's
// repository than the files suggest.
const missingFolderNote = folder => 'The folder ' + folder + ' is not in this worktree, because it is not committed on the branch ' +
  'the worktree started from. You are starting at the top of the worktree, and the files from that folder are not here.';
const linkedWorktreeNote = 'You are working in a linked Git worktree on your own branch of the developer’s repository. The files in it are yours to change. ' +
  'Stashes, branches, tags and Git configuration are shared with the developer’s repository, so a stash you make or drop, or another branch you move or delete, is the developer’s too.';

// What a follow-up is told when the agent's previous turn in this worktree was cut off.
function unfinishedNote(db, agentId, turn, space) {
  const last = getPreviousTurnWithEvidence(db, agentId, turn);
  const work = json(last?.data);
  if (!work?.incomplete || revisionRetired(space, last.id)) return '';
  const ending = { stopped: 'it was stopped', failed: 'it failed' }[last.state] || 'it was interrupted';
  return 'Your previous turn in this worktree ended before it finished: ' + ending + '. The files it had changed are still here: ' +
    work.files.map((file) => JSON.stringify(file)).join(', ') + (work.fileCount > work.files.length ? ' and more' : '') +
    '. Check them and continue from there.';
}

export async function work(ctx, batch) {
  const { db, root } = ctx;
  if (!claimRunOwner(db, batch, root, process.pid)) return;
  const owner = getRunOwner(db, batch);
  const row = getTurnForRunner(db, batch, root);
  if (row) await runTurn(ctx, row, getRunBase(db, batch), owner);
  deleteRunOwner(db, batch, process.pid);
}

async function runTurn(ctx, row, origin, owner) {
  const { db, root, home, disabled, accounts, locks, runnerRevision } = ctx;
  const r = json(row.route);
  const projectRoot = r.directory || root;
  let profile;
  let model = (row.thread && row.model ? row.model : r.model) || '';
  const input = row.input;
  if (owner?.ownerPid && !(await ownerProcessAlive(owner.ownerPid, owner.ownerStart))) {
    requestStopTurn(db, row.id, now());
    return null;
  }
  const started = transaction(db, () => {
    const blocked = disabled.disabledRoute(r);
    if (blocked) {
      failQueuedTurn(db, row.id, disabledMessage(blocked.label), now());
      return 0;
    }
    return startQueuedTurn(db, row.id, now(), runnerRevision);
  });
  if (!started) return null;
  const ctl = new AbortController();
  const instructions = instructionDelivery(db, row.id);
  let ownerGone = false;
  let checkingOwner = false;
  const ownerCheck = owner?.ownerPid ? setInterval(async () => {
    if (checkingOwner || ownerGone || ctl.signal.aborted) return;
    checkingOwner = true;
    try {
      if (!(await ownerProcessAlive(owner.ownerPid, owner.ownerStart))) {
        ownerGone = true;
        try { requestStopTurn(db, row.id, now()); } catch { /* ctl.abort still stops the turn */ }
        ctl.abort();
      }
    } finally {
      checkingOwner = false;
    }
  }, 2000) : null;
  const tick = setInterval(() => {
    try {
      const state = getTurnState(db, row.id);
      if (state === 'stopping') {
        touchTurnHeartbeat(db, row.id, now());
        ctl.abort();
      } else if (state === 'running') {
        touchTurnHeartbeat(db, row.id, now());
        instructions.poll();
      }
    } catch { /* Retry on the next tick rather than crashing the runner on transient SQLite contention. */ }
  }, 300);
  const record = (kind, key, body) => recordObservation(db, row.id, kind, key, body, now());
  const finish = (state, error = null) => transaction(db, () =>
    finishTurn(db, row.id, { state, error, at: now() }),
  );
  const events = {
    record,
    steering: (handler) => instructions.attach(handler),
    question: (questions, withdrawn) =>
      askAgentQuestion(db, row.id, questions, AbortSignal.any([ctl.signal, withdrawn]), { home, record }),
    dispatching: () => record('dispatching', 'prompt', ''),
    hasAgentApproval: () => hasAgentApproval(db, permissionTarget(projectRoot, r, profile?.dir), row.id),
    permission: (spec, withdrawn, choices) => awaitPermission(db, permissionTarget(projectRoot, r, profile?.dir), row.id, spec,
      withdrawn ? AbortSignal.any([ctl.signal, withdrawn]) : ctl.signal, record, choices),
    sessionCost: (amount, currency) => recordSessionCost(db, row.agentId, amount, currency),
    accepted: () => record('accepted', 'prompt', ''),
    thread: (s, m, provider) => {
      model = m || model;
      updateAgentThread(db, row.agentId, { thread: s, model, provider: provider || r.observedProvider || '' });
    },
    activity: (s) => setTurnActivity(db, row.id, s),
    steps: stepLog(db, row.id),
    usage: (u) => setTurnUsage(db, row.id, u),
    context: (c) => setTurnContext(db, row.id, c),
  };
  let space, evidence, ready = false, created = false;
  const writer = r.workspace === 'worktree';
  const capture = async (incomplete = false) => {
    evidence = await recordEdits(ctx, row.agentId, row.id, incomplete);
  };
  try {
    let result;
    // The worktree is read, and made when it has to be, under its lock: a landing or a cleanup
    // that another process had begun has finished by the time this sees the record.
    await locks.hold(worktreeLock(row.agentId), async () => {
      space = getStoredSpace(db, row.agentId);
      if (space?.removed) {
        if (!origin) throw Error('This agent’s worktree was removed after its last turn. Send the follow-up again.');
        events.activity('Preparing worktree');
        space = { ...(await createWorkspace(home, row.agentId, origin, { isRestart: true })), firstTurn: row.id };
        storeSpace(db, row.agentId, space);
        created = true;
      } else if (space) await verifyWorkspace(space);
      else if (writer) {
        if (!origin)
          throw Error(
            'This earlier agent used the project checkout. Start a new assignment to give it an isolated worktree.',
          );
        events.activity('Preparing worktree');
        space = await createWorkspace(home, row.agentId, origin);
        insertWorktree(db, row.agentId, space);
        created = true;
      }
    }, { waitMs: 40000 });
    // A worktree is prepared once, in the runner, before the first turn starts there.
    // A preparation that was stopped is not recorded, so the next turn there prepares again.
    if (space && !space.preparation) {
      const prepared = await prepareWorkspace(space, { settingsRoot: root });
      if (prepared.includedFiles > 0) await recordIncludedFiles(space).catch(() => {});
      if (!ctl.signal.aborted) {
        space = { ...space, preparation: { turn: row.id, ...prepared } };
        setWorktreePreparation(db, row.agentId, space.preparation);
      }
    }
    if (getTurnState(db, row.id) === 'stopping') ctl.abort();
    ctl.signal.throwIfAborted();
    disabled.requireEnabled(r);
    // Like Claude Code's worktree sessions, an agent whose folder is not in its
    // worktree (not committed yet, or moved) starts at the worktree's top and is told so.
    const folderMissing = Boolean(space && space.cwd !== space.worktree &&
      !await stat(space.cwd).then((st) => st.isDirectory(), () => false));
    const workdir = space ? (folderMissing ? space.worktree : space.cwd) : projectRoot;
    const envelope = [
      space?.preparation?.turn === row.id && space.preparation.note,
      folderMissing && missingFolderNote(relative(space.worktree, space.cwd)),
      space && (created || !row.thread) && linkedWorktreeNote,
      space && unfinishedNote(db, row.agentId, row.id, space),
      space &&
        input.includes(root) &&
        'Use paths relative to your assigned working directory, ' +
          workdir +
          ', for project edits.',
      input,
    ]
      .filter(Boolean)
      .join('\n\n');
    if (r.adapter === 'Claude') {
      profile = await accounts.agent(r, ctl.signal);
      r.accountIdentity = profile.identity;
      setAgentAccountIdentity(db, row.agentId, profile.identity);
      disabled.requireEnabled(r);
    }
    ready = true;
    result = await runHarness(
      { ...r, model },
      {
        root: workdir,
        projectRoot,
        repoRoot: space?.repo,
        worktreeRoot: space?.worktree,
        thread: row.thread,
        message: envelope,
        profileDir: profile?.dir,
      },
      events,
      ctl.signal,
    );
    // The harness answer survives even if the runner exits before recording edits.
    saveTurnReply(db, row.id, result.reply, result.usage);
    if (writer && space) {
      events.activity('Recording edits');
      await capture();
      // A worktree the agent changed nothing in goes now, before the result is read.
      await retireUnedited(ctx, row.agentId, true).catch(reportCleanup('retireUnedited'));
    }
    // Reclaim any OTHER already-merged worktrees BEFORE marking this turn done, so once callers
    // observe `done` this runner holds no store_locks and performs no background Git work.
    await tidyProject(ctx, projectRoot, [], 0).catch(reportCleanup('tidyProject'));
    await tidyMergedProject(ctx, projectRoot, { exclude: [row.agentId] }).catch(reportCleanup('tidyMergedProject'));
    if (!finish('done')) throw Error('Stopped.');
  } catch (e) {
    let captureError = '';
    if (writer && ready && space) {
      try {
        // The turn has no result. What it left is recorded as incomplete, even when a stop arrived after the recording.
        if (!evidence) await capture(true);
        else markTurnEvidenceIncomplete(db, row.id);
      } catch (err) {
        markWorktreeCaptureFailed(db, row.agentId, row.id, err.message);
        captureError = ' Could not record the edits: ' + err.message;
      }
    }
    // A turn that failed or was stopped without edits leaves no worktree either. One whose
    // outcome is unknown keeps it: its harness may still be working there.
    if (writer && space && !captureError && !(e instanceof UnknownOutcome))
      await retireUnedited(ctx, row.agentId, true).catch(reportCleanup('retireUnedited'));
    const stopping = ownerGone || getTurnState(db, row.id) === 'stopping';
    finish(
      stopping ? 'stopped' : e instanceof UnknownOutcome ? 'unknown' : 'failed',
      ((stopping ? '' : String(ctl.signal.reason?.message || e.message)) + captureError).slice(
        0,
        900,
      ) || null,
    );
    return null;
  } finally {
    closePendingTurnPermissions(db, row.id);
    clearInterval(tick);
    if (ownerCheck) clearInterval(ownerCheck);
    await instructions.close();
  }
}
