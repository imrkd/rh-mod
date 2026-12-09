import { sep } from 'node:path';
import { permissionWaitMs } from './agent-permissions.mjs';
import { observedState, reconcileRunners } from './turn-lifecycle.mjs';
import { outcomeState } from '../agent-status.js';
import { addTurnUsage, countTurn, emptyUsage } from '../token-usage.js';

// Read the runs and turns used by the project and conversation usage ledgers.
export function projectView(db, root, { session = '', runId = '', chatOnly = false } = {}) {
  reconcileRunners(db, root);
  const rows = db
    .prepare(
      `WITH owned_batches AS (
         SELECT DISTINCT r.root,r.batch FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
         WHERE (r.root=$root OR ($chatOnly AND instr(r.root,$childPrefix)=1)) AND o.session=$session AND $session!=''
       ), firsts AS (
         SELECT j.id agentId, min(t.id) firstId, max(t.id) FILTER (WHERE NOT $chatOnly OR b.batch IS NOT NULL) lastId,
           min(b.batch IS NOT NULL) allOwned
         FROM agents j JOIN turns t ON t.agent=j.id LEFT JOIN owned_batches b ON b.batch=t.batch AND b.root=j.root
         WHERE (j.root=$root OR ($chatOnly AND instr(j.root,$childPrefix)=1)) GROUP BY j.id
       ), recent AS (
         SELECT f.batch FROM firsts x JOIN turns f ON f.id=x.firstId
         WHERE x.lastId IS NOT NULL AND ($runId='' OR f.batch=$runId)
         GROUP BY f.batch ORDER BY MAX(x.lastId) DESC LIMIT CASE WHEN $chatOnly THEN -1 ELSE 30 END
       ) ` +
        'SELECT f.batch runId, j.id agentId, substr(coalesce(assignment.brief,t.input),1,320) brief, j.model chosen, ' +
        "json_extract(j.route,'$.harness') harness,json_extract(j.route,'$.adapter') adapter,json_extract(j.route,'$.model') requested," +
        "json_extract(j.route,'$.account') account,json_extract(j.route,'$.profileId') profileId," +
        "json_extract(j.route,'$.observedProvider') provider, t.id,t.created,t.started,t.ended,t.heartbeat,t.state,t.usage" +
        // A harness can report a cumulative session cost without per-turn amounts.
        ', c.amount, c.currency FROM firsts x JOIN turns f ON f.id=x.firstId JOIN recent ON recent.batch=f.batch JOIN agents j ON j.id=x.agentId LEFT JOIN session_cost c ON c.agent=j.id AND (NOT $chatOnly OR x.allOwned) ' +
        // A mixed-owner descendant only contributes the chat's own turns and their usage.
        'LEFT JOIN agents assignment ON assignment.id=j.id AND (NOT $chatOnly OR j.root=$root OR x.allOwned) ' +
        'JOIN turns t ON t.agent=j.id LEFT JOIN owned_batches b ON b.batch=t.batch AND b.root=j.root WHERE NOT $chatOnly OR b.batch IS NOT NULL ORDER BY t.id',
    )
    .all({root, childPrefix:root.endsWith(sep) ? root : root + sep, runId, session, chatOnly: Number(chatOnly)});
  const time = Date.now(),
    runs = new Map(),
    agents = new Map();
  const permissionEvents = db.prepare(
    "SELECT kind,event_key,at FROM observations WHERE turn_id=? AND kind LIKE 'permission-%' ORDER BY at,rowid",
  );
  for (const item of rows) {
    let run = runs.get(item.runId);
    if (!run) {
      run = {
        id: item.runId,
        assignment: item.brief,
        latest: 0,
        agents: [],
      };
      runs.set(run.id, run);
    }
    run.latest = Math.max(run.latest, item.id);
    let agent = agents.get(item.agentId);
    if (!agent) {
      agent = {
        id: item.agentId,
        name: item.harness,
        harness: item.adapter || item.harness,
        ...(item.account ? { account: item.account } : {}),
        ...(item.profileId ? { profileId: item.profileId } : {}),
        model: item.chosen || item.requested || '',
        provider: item.provider || '',
        sessionCost: item.currency
          ? { amount: item.amount, currency: item.currency }
          : null,
        turns: [],
      };
      run.agents.push(agent);
      agents.set(item.agentId, agent);
    }
    const state = outcomeState(observedState(item, time));
    const end = item.ended || (state === 'unknown' ? item.heartbeat || item.created : time);
    const waitMs = item.started ? permissionWaitMs(permissionEvents.all(item.id), end) : 0;
    agent.turns.push({
      state,
      started: item.started,
      activeMs: item.started ? Math.max(0, end - item.started - waitMs) : 0,
      usage: item.usage ? JSON.parse(item.usage) : null,
    });
  }
  return {
    limit: chatOnly ? null : 30,
    runs: [...runs.values()].sort((a, b) => b.latest - a.latest),
  };
}

// Reading a descendant project's transcript requires ownership of every included turn,
// including follow-ups.
export function conversationRunRoot(db, root, session, run) {
  if (!session || !run) return;
  const row = db.prepare(`SELECT j.root FROM turns f JOIN agents j ON j.id=f.agent
    JOIN turns t ON t.agent=j.id WHERE f.batch=? AND f.id=(SELECT MIN(id) FROM turns WHERE agent=j.id)
    AND (j.root=? OR instr(j.root,?)=1) GROUP BY j.root
    HAVING MIN(EXISTS(SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
      WHERE r.batch=t.batch AND r.root=j.root AND o.session=?))=1`)
    .get(run, root, root.endsWith(sep) ? root : root + sep, session);
  return row?.root;
}

function usageHarness(agent) {
  return agent.harness === 'Claude' ? 'Claude Code' : agent.harness;
}

const activeTurn = (state) => ['queued', 'running', 'stopping'].includes(state);

export function projectUsage(snapshot, byAgent = false) {
  const groups = new Map();
  const harnesses = new Map(), total = emptyUsage();
  const sessionCosts = [];
  for (const run of snapshot.runs) {
    for (const w of run.agents) {
      const harness = usageHarness(w);
      const label = w.name + ' · ' + (w.account && w.name !== w.account ? w.account : harness);
      const key = byAgent ? w.id : JSON.stringify([harness, w.name, w.account || '']);
      const assignment = byAgent ? run.assignment || w.name : w.name;
      const g = groups.get(key) || {
        name: label, harness, assignment,
        ...(byAgent ? {agentId:w.id} : {}),
        ...(w.account ? {account:w.account} : {}),
        ...emptyUsage(),
      };
      groups.set(key, g);
      const route = {harness, ...(w.profileId ? {profileId:w.profileId} : {}), ...(w.account ? {account:w.account} : {})};
      if (w.sessionCost) sessionCosts.push({agentId:w.id, agent:assignment, ...route, ...w.sessionCost});
      const ledgerKey = JSON.stringify([harness, w.profileId || w.account || '']);
      for (const t of w.turns) {
        const isRunning = activeTurn(t.state);
        if (!countTurn(t, isRunning)) continue;
        if (!harnesses.has(ledgerKey))
          harnesses.set(ledgerKey, {
            ...route,
            total:emptyUsage(),
            models:new Map(),
            unattributed:null,
          });
        const group = harnesses.get(ledgerKey);
        // The store records the model on the agent, not on individual turns.
        if (w.model && !group.models.has(w.model)) group.models.set(w.model, {model:w.model, ...emptyUsage()});
        const counts = w.model ? group.models.get(w.model) : (group.unattributed ??= emptyUsage());
        for (const sum of [counts, group.total, total, g]) addTurnUsage(sum, t.usage, isRunning, t.activeMs);
      }
    }
  }
  return {
    runs: snapshot.runs.length,
    sessionCosts,
    limit: snapshot.limit,
    ...total,
    ledger: {
      harnesses: [...harnesses.values()].map(group => ({...group, models:[...group.models.values()]})),
      total: {input:total.input, cached:total.cached, output:total.output},
      unsplitInput:total.unsplitInput,
    },
    agents: [...groups.values()].sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1)),
  };
}
