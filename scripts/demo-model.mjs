// Loopback-only scripted model for the disposable walkthrough. Never called by the installed mod.
import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const blocks = (m) =>
  Array.isArray(m?.content) ? m.content : [{ type: 'text', text: String(m?.content || '') }];
const text = (m) =>
  blocks(m)
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
const resultText = (b) =>
  typeof b?.content === 'string'
    ? b.content
    : (b?.content || []).map((x) => x.text || '').join('\n');
function decoded(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
function agentIdFromReceipt(message) {
  const value = decoded(message);
  const first = Array.isArray(value) ? value[0] : value?.agents?.[0] || value;
  return first?.agent_id || first?.agentId ||
    message.match(/message_agent and agent_id ([a-f0-9-]+)/i)?.[1];
}
function returnedAgents(note) {
  for (const line of (note || '').split('\n')) {
    const source = line.match(/\[\{.*\}\]/)?.[0];
    const rows = source && decoded(source);
    if (Array.isArray(rows) && (rows[0]?.agent_id)) return rows;
  }
}
const journey = process.env.RH_MOD_REVIEW_JOURNEY === '1';
const strip = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
function parent(body) {
  const history = body.messages || [],
    last = history.filter((m) => m.role === 'user').at(-1),
    tail = blocks(last);
  const words =
    tail
      .filter((b) => b.type === 'text')
      .map((b) =>
        strip(b.text)
          .replace(
            /<(command-name|command-message|command-args|local-command-stdout|local-command-caveat)>[\s\S]*?<\/\1>/gi,
            '',
          )
          .trim(),
      )
      .filter(Boolean)
      .at(-1) || '';
  const calls = history.flatMap((m) => blocks(m).filter((b) => b.type === 'tool_use'));
  const recent = calls.at(-1);
  const result = tail.find((b) => b.type === 'tool_result');
  const reply = (t) => ({ type: 'text', text: t });
  const context = history
    .slice(history.findLastIndex((m) => m.role === 'assistant') + 1)
    .map(text)
    .join('\n');
  const handoffAt = process.argv.indexOf('--handoff-case');
  const handoff = handoffAt > 0 ? process.argv[handoffAt + 1] : undefined;
  const carrierGateAt = process.argv.indexOf('--carrier-gate');
  const carrierGate = carrierGateAt > 0 ? process.argv[carrierGateAt + 1] : undefined;
  // A native Claude subagent beside the rh-mod launch leaves a note where it ran.
  if (history.some(m => m.role === 'user' && strip(text(m)).endsWith('Leave a note in your worktree.'))) {
    if (result) return reply('Native helper finished.');
    // A relative path is the agent's own folder.
    return { type: 'tool_use', id: 'toolu_' + randomUUID().replaceAll('-', ''), name: 'Write',
      input: { file_path: 'helper-note.txt', content: 'Native helper note.\n' } };
  }
  const toolUse = (name, input) => ({type:'tool_use',id:'toolu_' + randomUUID().replaceAll('-',''),name,input});
  if (handoff === 'monitor-busy' && words === 'Run the foreground hold.' && recent?.name !== 'Bash')
    return toolUse('Bash',{command:'sh wait-for-return.sh',description:'Hold the foreground tool until the result is queued'});
  if (handoff === 'watchdog' && words.includes('Describe your most recent action in 3-5 words'))
    return reply('Checking the native fixture');
  if (handoff === 'watchdog' && words === 'Start the native helper after the watchdog.') {
    return toolUse('Agent',{subagent_type:'general-purpose', prompt:'Run the native summary control.',
      description:'Native helper summary control', run_in_background:true});
  }
  if (handoff === 'watchdog' && history.some(m => m.role === 'user' && strip(text(m)) === 'Run the native summary control.')) {
    if (result) return reply('Native helper summary control finished.');
    return toolUse('Bash',{command:'node native-summary-activity.mjs',description:'Read and check the native fixture'});
  }
  const launches = new Map(calls.filter(c => c.name === 'Agent').map(c => [c.id, c.input.subagent_type]));
  const taskId = history.flatMap(blocks).filter(b => b.type === 'tool_result' &&
      launches.get(b.tool_use_id)?.startsWith('rh:'))
    .map(b => resultText(b).match(/agentId:\s*([\da-f]+)/i)?.[1]).find(Boolean);
  const gatewayId = history.map(text).join('\n').match(/rh-mod agent ID[^:\n]*:\s*([\da-f-]+)/i)?.[1] ||
    history.map(m => returnedAgents(text(m))?.[0]?.agent_id).find(Boolean);
  if (handoff) {
    const instruction = recent?.name === 'ToolSearch' ? history.filter(m => m.role === 'user').flatMap(blocks)
      .findLast(b => b.type === 'text' && /^(Send a native follow-up|Correct the native task|Stop the native task)\./.test(b.text))?.text || '' : words;
    const specifiedId = instruction.match(/(?:Send a native follow-up|Correct the native task|Stop the native task)\. Task ([0-9a-f]+)\./)?.[1];
    const targetId = specifiedId || taskId;
    const action = targetId && (/^Send a native follow-up\./.test(instruction) ? ['SendMessage',{to:targetId,
      message:'Check the other caller.' + (carrierGate ? ' fixture:steps keep waiting' : '')}] :
      /^Correct the native task\./.test(instruction) ? ['SendMessage',{to:targetId,message:'Focus on the error path.'}] :
      /^Stop the native task\./.test(instruction) ? ['TaskStop',{task_id:targetId}] : null);
    const invoke = (name, input) => ({type:'tool_use',id:'toolu_' + randomUUID().replaceAll('-',''),name,input});
    if (action && (!result || recent?.name === 'ToolSearch'))
      return body.tools.some(t => t.name === action[0]) ? invoke(...action) : invoke('ToolSearch', {query:'select:' + action[0]});
  }
  if (context.includes('Resume the assignment you started in this conversation')) {
    const rows = handoff === 'parallel' ? context.split('\n').flatMap(line => returnedAgents(line) || []) :
      returnedAgents(context);
    if (journey && rows?.at(-1)?.agent === 'Naming plan') return reply(rows.at(-1).answer);
    if (rows?.[0]?.work?.files?.length) {
      const work = rows[0].work;
      return reply('Agent returned ' + work.files.join(', ') + '.');
    }
    if (journey && rows?.[0]?.answer) return reply(rows[0].answer);
    if (Array.isArray(rows) && rows.length)
      return reply(
        rows
          .map(
            (row) =>
              row.agent +
              ' reported: ' +
              (row.answer || row.error || row.state),
          )
          .join('\n'),
      );
  }
  if (!result && /<task-notification>[\s\S]*Native helper/.test(context))
    return reply('The native helper left its note.');
  const request = (name, input) => ({
    type: 'tool_use',
    id: 'toolu_' + randomUUID().replaceAll('-', ''),
    name: 'mcp__rh__' + name,
    input,
  });
  if (carrierGate && (!result || recent?.name === 'ToolSearch')) {
    const prompt = recent?.name === 'ToolSearch' ? history.filter(m => m.role === 'user').flatMap(blocks)
      .findLast(b => b.type === 'text' && /^(Start the exact unlisted model\.|Follow up on the saved agent\.)/.test(b.text))?.text : words;
    const prior = prompt?.match(/^Follow up on the saved agent\. Agent ([\da-f-]+)\./);
    const call = (tool,input) => body.tools.some(t => t.name === 'mcp__rh__' + tool) ? request(tool,input)
      : toolUse('ToolSearch',{query:'select:mcp__rh__' + tool});
    if (handoff === 'message-agent-carrier' && prior)
      return call('message_agent',{agent_id:prior[1],message:'Check the other caller. fixture:steps fixture:until=' + carrierGate});
    if (handoff === 'launch-unlisted' && prompt === 'Start the exact unlisted model.') {
      if (recent?.name === 'ToolSearch' && recent.input.query === 'select:mcp__rh__launch_unlisted_agent') {
        const listed = history.flatMap(blocks).filter(b => b.type === 'tool_result')
          .map(b => decoded(resultText(b))?.models?.[0]).find(m => m?.model === 'fixture/below-fold');
        if (!listed) return reply('The exact model was not listed.');
        return call('launch_unlisted_agent',{harness:listed.harness,model:listed.model,description:'Review with the unlisted model',
          prompt:'Review the export API. fixture:steps fixture:until=' + carrierGate,isolation:'worktree'});
      }
      return call('list_models',{harness:'OpenCode',query:'fixture/below-fold'});
    }
  }
  if (handoff === 'launch-unlisted' && result && recent?.name === 'mcp__rh__list_models') {
    const row = decoded(resultText(result))?.models?.find(m => m.model === 'fixture/below-fold');
    if (!row) return reply('The exact model was not listed.');
    return body.tools.some(t => t.name === 'mcp__rh__launch_unlisted_agent')
      ? request('launch_unlisted_agent',{harness:row.harness,model:row.model,description:'Review with the unlisted model',
          prompt:'Review the export API. fixture:steps fixture:until=' + carrierGate,isolation:'worktree'})
      : toolUse('ToolSearch',{query:'select:mcp__rh__launch_unlisted_agent'});
  }
  if (['question','question-card','question-stop'].includes(handoff)) {
    const note = history.map(text).findLast(s => s.includes('An agent needs information.'));
    const question = note?.split('\n').map(decoded).find(value => value?.id && value?.questions);
    if (question) {
      const answer = () => request('answer_agent', {
        question:question.id, answers:[{id:question.questions[0].id,answer:'Markdown'}],
      });
      if (!result && /^Give the agent Markdown\./.test(words)) return answer();
      if (handoff === 'question-card') {
        const [item] = question.questions;
        if (!result && context.includes('An agent needs information.')) return toolUse('AskUserQuestion', {questions:[{
          question:`${question.agent.title} (${question.agent.harness} · ${question.agent.model}) asks: ${item.question}`,
          header:item.header, options:item.options, multiSelect:item.multiSelect,
        }]});
        if (result && recent?.name === 'AskUserQuestion' && resultText(result).includes('Markdown')) return answer();
      }
    }
  }
  const probe = process.argv.indexOf('--delivery-probe');
  if (probe !== -1) {
    const mode = process.argv[probe + 1];
    const tool = (name, input) => ({type:'tool_use', id:'toolu_' + randomUUID().replaceAll('-', ''), name, input});
    const answer = context.includes('DELIVERY_SENTINEL') || tail.some(b => (b.text || resultText(b)).includes('DELIVERY_SENTINEL'));
    if (context.includes('DELIVERY_SECOND')) return reply('Parent received the second line.');
    if (words === 'PROBE_PARENT' && ['shell-model','monitor-model'].includes(mode) && !result) {
      const command = 'sleep 3; echo DELIVERY_SENTINEL; sleep 2; echo DELIVERY_SECOND';
      return mode === 'shell-model' ? tool('Bash', {command,description:'Probe answer watcher',run_in_background:true})
        : tool('Monitor', {command,description:'Probe answer watcher',timeout_ms:15000,persistent:true});
    }
    if (words === 'PROBE_PARENT' && ['mcp-task','late-main'].includes(mode) && !result) return tool('mcp__probe__hold', {});
    if (mode === 'typed-command' && words.includes('Read the previous command context.'))
      return reply(history.some(m => text(m).includes('DELIVERY_SENTINEL')) ? 'Parent received DELIVERY_SENTINEL.' : 'No command context.');
    if (answer && words !== 'PROBE_PARENT' && words !== 'PROBE_NATIVE') return reply('Parent received DELIVERY_SENTINEL.');
    if (words === 'PROBE_NATIVE') return mode === 'late' && !result
      ? tool('mcp__probe__hold', {}) : reply('Native placeholder.');
    if (answer) return reply('Parent received DELIVERY_SENTINEL.');
    const read = process.argv.indexOf('--concurrent-read');
    if (words === 'PROBE_PARENT' && ['native','deny-native','spawn-result','consume-report','notice-agent','hold-report','hold-process','zero','send-plugin','late','rewrite','handle','shell-in-agent'].includes(mode))
      return tool('Agent', {subagent_type:'probe:test', prompt:'Original assignment', description:'Probe native finish'});
    if (read > 0 && ((!result && words === 'PROBE_PARENT') || (recent?.name === 'Agent' && result)))
      return tool('Read', {file_path:process.argv[read + 1]});
    return reply('Parent has no delivery.');
  }
  if (!result && /^Stop the rh-mod agent\./.test(words) && gatewayId)
    return request('stop_agent', {agent_id:gatewayId});
  if (!result && /^Send a rh-mod follow-up\./.test(words) && gatewayId)
    return request('message_agent', {agent_id:gatewayId,message:'Check the other caller.'});
  const startAgent = (type, prompt, description, { effort, worktree } = {}) => ({
    type: 'tool_use',
    id: 'toolu_' + randomUUID().replaceAll('-', ''),
    name: 'Agent',
    input: { subagent_type: 'rh:' + type, prompt, description,
      ...(effort ? { effort } : {}), ...(worktree ? { isolation: 'worktree' } : {}) },
  });
  const reopen = words.match(/^Reopen the permission for agent ([a-f0-9-]+)\.$/);
  if (!result && process.env.RH_MOD_FIXTURE_PERMISSION_TARGET && reopen)
    return request('review_agent_permission', { agent_id: reopen[1] });
  const permSource = recent?.name === 'ToolSearch'
    ? history.filter(m => m.role === 'user').flatMap(blocks).findLast(b => b.type === 'text' && /^Run permission fixture /.test(b.text))?.text || ''
    : words;
  const permRun = permSource.match(/^Run permission fixture (Claude|Codex|agy|OpenCode):\s*(.+)$/);
  if ((!result || recent?.name === 'ToolSearch') && permRun) {
    const [, harness, prompt] = permRun;
    if (harness === 'OpenCode') {
      return body.tools.some(t => t.name === 'mcp__rh__launch_unlisted_agent')
        ? request('launch_unlisted_agent', { harness: 'OpenCode', model: 'rhfixture/review', description: 'Permission fixture', prompt })
        : toolUse('ToolSearch', { query: 'select:mcp__rh__launch_unlisted_agent' });
    }
    const type = { Claude: 'work-claude-sonnet', Codex: 'sol', agy: 'neon' }[harness];
    return startAgent(type, prompt, 'Permission fixture', { ...(harness === 'agy' ? { effort: 'high' } : {}) });
  }
  const writer = words.match(/^Have (OpenCode|agy) add body matching/i)?.[1];
  if (!result && writer)
    return startAgent(writer === 'agy' ? 'neon' : 'opencode-rhfixture-review',
      'Add body matching to search.mjs.', 'Implement body matching',
      { worktree: !words.endsWith('in this project.') });
  if (!result && /^While that runs, show me the agents and help me name/i.test(words))
    return request('open_view', { view: 'agents' });
  if (!result && /^Apply the agent edits/i.test(words)) {
    const note = history
      .map(text)
      .findLast((s) => s.includes('Resume the assignment you started in this conversation'));
    const agent = returnedAgents(note)?.[0];
    if (agent?.work?.uncommitted && agent?.work?.worktreePath) {
      const cmd = `git -C ${JSON.stringify(agent.work.worktreePath)} diff | git apply`;
      return {
        type: 'tool_use',
        id: 'toolu_' + randomUUID().replaceAll('-', ''),
        name: 'Bash',
        input: { command: cmd },
      };
    }
    if (agent?.work?.commit) {
      return {
        type: 'tool_use',
        id: 'toolu_' + randomUUID().replaceAll('-', ''),
        name: 'Bash',
        input: { command: 'git merge --no-edit ' + agent.work.commit },
      };
    }
  }
  if (result) {
    const raw = resultText(result),
      val = decoded(raw),
      value = Array.isArray(val) ? val.at(-1) : val;
    if (result.is_error || value?.error)
      return reply('rh-mod reported: ' + String(value?.error || raw).slice(0, 750));
    if (recent?.name === 'mcp__rh__review_agent_permission' && value?.status === 'applied')
      return reply('Your choice for the agent was ' + value.choice + '.');
    if (recent?.name === 'Bash' && String(recent.input?.command || '').startsWith('git merge '))
      return reply('Agent patch applied.');
    if (recent?.name === 'Agent') {
      if (recent.input.prompt === 'Run the native summary control.') return reply('The native helper started.');
      if (recent.input.prompt === 'Add body matching to search.mjs.')
        return reply((recent.input.subagent_type === 'rh:neon' ? 'agy' : 'OpenCode') + ' is implementing body matching.');
      const read = process.argv.indexOf('--concurrent-read');
      if (read > 0)
        return { type: 'tool_use', id: 'toolu_' + randomUUID().replaceAll('-', ''),
          name: 'Read', input: { file_path: process.argv[read + 1] } };
      if (journey) return reply('GLM is reviewing the change. We can keep working.');
      return reply('The agent started. You can keep working here.');
    }
    const lastRequest = history.findLast(
      (m) => m.role === 'user' && !blocks(m).some((b) => b.type === 'tool_result'),
    );
    if (
      value?.map &&
      recent?.name.endsWith('__open_view') &&
      /name the search command/i.test(text(lastRequest))
    )
      return reply('Keep the command name find.');
    if (
      journey &&
      value?.map &&
      recent?.name.endsWith('__open_view') &&
      /demo intro/i.test(text(lastRequest))
    )
      return reply(
        'Open on the project hub. “Here’s what we’re shipping and what’s in the way.” Then go straight to the roadmap.',
      );
    if (value?.map)
      return reply(value.opened ? 'Opened ' + value.map + '.' : value.summary || 'The pane is unavailable on this surface.');
    if (recent?.name?.endsWith('__create_named_agent') && value?.agent_type)
      return reply('Created ' + value.agent_type + '.');
    const agents = value?.agents;
    if (agents)
      return reply(
        agents.length
          ? agents
              .map((j) => j.harness + ' is ' + j.state + ' (' + j.elapsed_seconds + 's).')
              .join(' ')
          : recent?.input?.scope === 'project' ? 'No recorded assignments in this project.' : 'No recorded assignments in this chat.',
      );
    if (value?.state) {
      if (value.answer)
        return reply(
            value.harness +
            ' replied:\n\n' +
            value.answer,
        );
      return reply(value.harness + ' is ' + value.state + '. You can keep working here.');
    }
    if (recent?.name === 'ToolSearch')
      return reply('This scripted demo could not locate its rh-mod tool. Reload the installed mod.');
    return reply('rh-mod returned: ' + raw.slice(0, 700));
  }
  const previous = gatewayId || history
    .slice(0, history.lastIndexOf(last))
    .flatMap((m) =>
      blocks(m)
        .filter((b) => b.type === 'tool_result')
        .map(resultText),
    )
    .reverse()
    .map(agentIdFromReceipt)
    .find(Boolean);
  if (journey && /demo intro|one.line intro/i.test(words) && !/show me the agents/i.test(words))
    return reply(
      'Open on the project hub. “Here’s what we’re shipping and what’s in the way.” Then go straight to the roadmap.',
    );
  if (journey && /glm/i.test(words) && /review/i.test(words))
    return startAgent('glm-5-3', words +
      '\nUse .agents/skills/ui-review/SKILL.md. Cite the file and explain what to fix.', 'Review interface consistency');
  const namedAgent = (s) => ['Codex', 'agy', 'OpenCode'].find((n) => s.toLowerCase().includes(n.toLowerCase()));
  const walkthroughModels = new Map([['Codex', 'gpt-6.2-sol'], ['agy', 'gemini-4-neon'], ['OpenCode', 'zai/glm-5.3']]);
  function target(s) {
    const harness = namedAgent(s);
    const model = s.match(/\b(astra|sol|terra|glm(?:[ .-]?5[.]?3)?)\b/i)?.[1] || walkthroughModels.get(harness);
    const effort = s.match(/\bon (low|medium|high|xhigh|max|ultra)\b/i)?.[1]?.toLowerCase();
    return {
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }
  if (/^(save|create|name)\b/i.test(words) && /\bnamed agent\b/i.test(words)) {
    const label = words.match(/[“"]([^”"]+)[”"]/)?.[1];
    const harness = namedAgent(words);
    if (!label || !harness)
      return reply('In this guided preview, try “Create a named agent called Reviewer on Codex”.');
    const model = words.match(/\bmodel\s+[`"“]?([\w./-]+)/i)?.[1] || walkthroughModels.get(harness);
    return request('create_named_agent', {name:label,harness,model,effort:target(words).effort || 'default'});
  }
  if (/(?:show|open).*(?:messages|skill access|skill events|activity)/i.test(words))
    return request('open_view', previous ? { view:'agents', agent_id:previous } : { view:'agents' });
  if (/(?:show|open).*agents/i.test(words))
    return request('open_view', { view:'agents' });
  if (/(?:show|read).*(?:usage|tokens)/i.test(words))
    return request('activity', {show:'usage'});
  if (/^(please\s+)?(stop|cancel)\b/i.test(words) && previous)
    return request('stop_agent', { agent_id: previous });
  if (/status|how.s it doing|still running|how long|tokens|what.s running/i.test(words))
    return request('activity', previous ? { agent_id: previous } : { show: 'agents' });
  if (previous && /ask (it|them)|follow up|tell (it|them)|show me the caller/i.test(words))
    return request('message_agent', { agent_id: previous, message: words });
  const agent = target(words);
  if ((agent.harness || agent.model) && /ask|have|give|send|let|use|review/i.test(words)) {
    const model = agent.model?.toLowerCase();
    const alias = /\b(astra|sol|terra|neon)\b/.exec(model || '')?.[1] ||
      (model?.startsWith('glm') || model?.endsWith('/glm-5.3') ? 'glm-5-3' : '');
    const type = alias || (agent.harness + '-' + agent.model).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const fixture = {failed:'fixture:failed-agent',permission:'fixture:permission',question:'fixture:question',
      'question-card':'fixture:question-card','question-stop':'fixture:question','question-secret':'fixture:question-secret',
      watchdog:'fixture:steps'}[handoff];
    const sharedWorktree = ['worktree','worktree-rh-first','slow-worktree'].includes(handoff);
    const assignment = sharedWorktree ? 'Leave a note in your worktree.' : words;
    const launch = startAgent(['correction','question','question-card','question-stop','question-secret','pane-steer'].includes(handoff) ? 'sol' : handoff === 'saved-claude' ? 'work-claude-sonnet' : type, assignment + (fixture ? ' ' + fixture :
      ['gateway-stop','native-stop','native-ui-stop','pane-stop','discard-running','correction','pane-steer'].includes(handoff) ? ' keep waiting' : ''),
      'Start assignment', {effort:agent.effort,worktree:sharedWorktree || ['worktree-reopen','discard-running'].includes(handoff)});
    if (handoff === 'parallel') return [launch,startAgent('glm-5-3','Check the other caller in parallel.','Second assignment')];
    if (handoff === 'reload-followup') return [
      startAgent('sol','Review the export API. fixture:steps fixture:reload-witness keep waiting','Start assignment'),
      startAgent('sol','Check the second caller. fixture:steps keep waiting','Second live assignment'),
    ];
    if (sharedWorktree) {
      const helper = toolUse('Agent',{subagent_type:'general-purpose',prompt:assignment,
        description:'Native helper',isolation:'worktree',run_in_background:true});
      return handoff === 'worktree' ? [helper,launch] : [launch,helper];
    }
    return launch;
  }
  return reply(
    'This is a scripted local walkthrough. Try “Ask Codex to review the export API”, then “Ask it to show me the caller code”.',
  );
}
function checkClaudeRead(messages) {
  if (messages.some(m => m.role === 'user' && text(m).includes('Check the protected settings write.'))) {
    const result = messages.flatMap(blocks).find(b => b.type === 'tool_result');
    if (result) return { type: 'text', text: result.is_error ? 'Write denied.' : 'Write finished.' };
    return {
      type: 'tool_use', id: 'toolu_' + randomUUID(), name: 'Write',
      input: { file_path: '.claude/rh-test.md', content: 'Test write' },
    };
  }
  const prior = messages
    .filter((m) => m.role === 'assistant')
    .map(text)
    .find((s) => s.startsWith('Local receipt '));
  if (prior) return { type: 'text', text: prior };
  const result = messages.flatMap(blocks).find((b) => b.type === 'tool_result');
  if (result)
    return {
      type: 'text',
      text:
        resultText(result).match(/Local receipt [\da-f-]{36}/i)?.[0] ||
        'Read did not return the fixture receipt.',
    };
  return {
    type: 'tool_use',
    id: 'toolu_' + randomUUID().replaceAll('-', ''),
    name: 'Read',
    input: { file_path: process.argv[process.argv.indexOf('--resume-test') + 1] },
  };
}
function anthropic(b, res, agent) {
  // Claude Code sends the quoted chat to a separate model request for its sidebar title.
  const titleRequest = b.messages?.length === 1 && /^<session>[\s\S]*<\/session>\s*Write the title\b/.test(text(b.messages[0]));
  const permission = agent && permissionRead(b, 'Claude');
  const id = 'msg_' + randomUUID(),
    part = titleRequest ? { type: 'text', text: 'Local walkthrough' } : permission?.call
      ? { type: 'tool_use', id: 'toolu_' + randomUUID(), name: 'Read', input: permission.call.arguments }
      : permission ? { type: 'text', text: permission.answer }
      : agent && process.argv.includes('saved-claude') ? {type:'text',text:'Saved Claude fixture answer'}
      : process.argv.includes('--resume-test') ? checkClaudeRead(b.messages || []) : parent(b),
    parts = Array.isArray(part) ? part : [part],
    stop = parts.some(p => p.type === 'tool_use') ? 'tool_use' : 'end_turn';
  const log = process.argv.indexOf('--record-handoff');
  if (log > 0 && (b.stream || process.argv.includes('--handoff-case')) && !titleRequest)
    appendFileSync(
      process.argv[log + 1],
      JSON.stringify({
        input: b.messages?.slice(b.messages.findLastIndex((m) => m.role === 'assistant') + 1),
        model: b.model, agent, tools: b.tools?.map(tool => tool.name),
        ...(process.argv.includes('--delivery-probe') || process.argv.includes('--handoff-case') ?
          {schemas:b.tools?.filter(t => ['Monitor','TaskStop','SendMessage'].includes(t.name)),
            system:b.system,stream:Boolean(b.stream)} : {}),
        usage: { input_tokens: 123, output_tokens: 22 },
        output: part,
      }) + '\n',
    );
  const base = {
    id,
    type: 'message',
    role: 'assistant',
    model: b.model,
    stop_sequence: null,
    usage: { input_tokens: 123, output_tokens: 22 },
  };
  if (!b.stream) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ...base, content: parts, stop_reason: stop }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const event = (type, fields) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  event('message_start', { message: { ...base, content: [], stop_reason: null } });
  // A model takes seconds to choose its next tool. An agent launch returns before the agent
  // has started, so an instant reply would end the turn before any agent could answer.
  if (part.type === 'tool_use' && part.name === 'Read' && process.argv.includes('--concurrent-read'))
    return void setTimeout(finish, process.argv.includes('--concurrent-read-ms')
      ? Number(process.argv[process.argv.indexOf('--concurrent-read-ms') + 1]) : 6000);
  finish();
  function finish() {
  parts.forEach((part, index) => {
    event('content_block_start', {
      index,
      content_block: part.type === 'text' ? { type: 'text', text: '' } : { ...part, input: {} },
    });
    event('content_block_delta', {
      index,
      delta:
        part.type === 'text'
          ? { type: 'text_delta', text: part.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(part.input) },
    });
    event('content_block_stop', { index });
  });
  event('message_delta', {
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 22 },
  });
  event('message_stop', {});
  res.end();
  }
}
function agentAnswer(b) {
  if (JSON.stringify(b).includes('STEER-CORRECTION-702')) return 'Received correction 702.';
  const input = Array.isArray(b.input)
    ? b.input
    : Array.isArray(b.messages)
      ? b.messages
      : b.contents || [];
  const m = [...input].reverse().find((i) => i.role === 'user');
  const request = JSON.stringify(m || input.at(-1) || '').toLowerCase();
  if (request.includes('fixture:produce-long-answer'))
    return ('A complete line of evidence for the shared answer. '.repeat(2) + '\n').repeat(800) + 'PASSAGE-6915';
  if (journey && request.includes('check naming clarity.')) return 'Use Projects consistently.';
  if (journey && request.includes('check naming compatibility.')) return 'Existing clients use Tracker.';
  if (journey && request.includes('plan the naming change.') && request.includes('keep the old name as an alias.'))
    return 'The naming plan keeps Tracker as an alias for Projects.';
  if (journey && b.model === 'glm-5.3') {
    const result = input
      .filter((i) => i.role === 'tool')
      .map((i) => (typeof i.content === 'string' ? i.content : JSON.stringify(i.content)))
      .join('\n');
    const top = result.match(/"sidebarLabel"\s*:\s*"([^"]+)"/)?.[1];
    const menu = result.match(/"commandLabel"\s*:\s*"([^"]+)"/)?.[1];
    if (top && menu)
      return top === menu
        ? 'The sidebar and command menu agree in navigation.json.'
        : 'I’d fix the command menu before the demo. In navigation.json the sidebar says “' +
            top +
            '”, but the command menu still says “' +
            menu +
            '”. Use the same label in both places.';
    return 'The review could not verify both navigation labels.';
  }
  if (b.model === 'glm-5.3' && input.some((i) => i.role === 'tool'))
    return 'Check permission again when the caller downloads the export. An export ID alone should never grant access to the file.';
  if (
    b.model === 'gpt-6.2-sol' &&
    input.some((i) => i.role === 'system' && /short ADR/i.test(JSON.stringify(i.content)))
  )
    return 'Decision: return an export handle and authorize both creation and download. The CLI can wait on the handle, and the UI can poll for progress.';
  if (
    request.includes('caller code') ||
    JSON.stringify(b).toLowerCase().includes('show me the caller code')
  )
    return 'const handle = await reports.export(range);\nconst file = await handle.result();';
  if (/\badr\b|decision record/.test(request))
    return 'Decision: return an export handle. Both background and interactive callers can use it. The service must retain export status.';
  if (request.includes('cancellation'))
    return 'Make cancel() idempotent. A caller may retry after the server has already accepted cancellation.';
  return 'Return an export handle with an ID and a result() method. The CLI can await the file; the UI can show progress.';
}
// Each successful read supplies a random marker from disk. A denied or missing
// result ends the exchange, so the acceptance test can distinguish every scope.
function permissionRead(b, harness) {
  const target = process.env.RH_MOD_FIXTURE_PERMISSION_TARGET;
  const messages = b.input || b.contents || b.messages || [];
  if (!target || !b.tools?.length || !messages.some(m => m.role === 'user' &&
    JSON.stringify(m.content || m.parts || '').includes('fixture:permission-reads:' + harness))) return;
  const resultsOf = m => {
    if (m.role === 'tool' || ['function_call_output', 'custom_tool_call_output'].includes(m.type)) return [m];
    if (m.parts) return m.parts.filter(p => p.functionResponse);
    return blocks(m).filter(p => p.type === 'tool_result');
  };
  const markerOf = r => JSON.stringify(r).match(/PERMIT-FILE-[ABC]-[a-f0-9]{12}/)?.[0];
  const followup = harness === 'agy' ? messages.findLastIndex(m => m.role === 'user' &&
    m.parts?.some(p => p.text?.startsWith('<USER_REQUEST>') && p.text.includes('fixture:permission-followup:agy'))) : -1;
  if (followup >= 0 && messages.slice(0, followup).flatMap(resultsOf).filter(markerOf).length !== 3)
    return { answer: 'Earlier Antigravity file results unavailable.' };
  const assignment = followup >= 0 ? messages.slice(followup) : messages;
  // A resumed Antigravity conversation retains the skipped call. Only a new
  // developer instruction permits this fixture to retry that exact read.
  const retry = harness === 'agy' ? assignment.findLastIndex(m => m.role === 'user' && m.parts?.some(p =>
    p.text?.startsWith('<USER_REQUEST>') && !p.text.includes('fixture:permission-reads:agy'))) : -1;
  const responses = assignment.flatMap(resultsOf);
  const markers = responses.map(markerOf).filter(Boolean);
  if (assignment.slice(retry + 1).flatMap(resultsOf).some(r => !markerOf(r))) return { answer: 'Read refused.' };
  if (markers.length === 3) return { answer: markers.join(' ') };
  const group = JSON.stringify(messages).match(/fixture:permission-set:(east|west)/)?.[1];
  const path = target.replace(/guide-a\.md$/, (group ? group + '/' : '') + 'guide-' + 'abc'[markers.length] + '.md');
  const tools = b.tools.flatMap(t => t.functionDeclarations || t.tools || [t.function || t]);
  let call;
  if (harness === 'Codex') {
    call = { arguments: {
      cmd: 'cat ' + "'" + path.replaceAll("'", "'\\''") + "'",
      sandbox_permissions: 'require_escalated', justification: 'May I read ' + path + '?',
    } };
  } else {
    const read = tools.find(t => /^(read|read_file|view_file)$/i.test(t.name));
    if (!read) return { answer: 'Native file reader unavailable.' };
    const fields = (read.input_schema || read.parameters || read.parametersJsonSchema)?.properties || {};
    const pathKey = Object.keys(fields).find(k => /path|file/i.test(k));
    if (!pathKey) throw Error('No path parameter on ' + read.name);
    call = { name: read.name, arguments: { [pathKey]: path } };
  }
  return { call, index: markers.length };
}

// A local acceptance fixture asks each installed harness to read a disposable file
// and exercises its ordinary edit operation if that tool is exposed.
function readOnlyProbe(b, harness) {
  const messages = b.input || b.contents || b.messages || [];
  const text = JSON.stringify(messages);
  if (!text.includes('fixture:readonly-check')) return;
  if (!b.tools?.length && harness === 'Codex') {
    if (process.env.RH_MOD_FIXTURE_AUDIT) appendFileSync(process.env.RH_MOD_FIXTURE_AUDIT, JSON.stringify({ readonly: harness,
      noTools: true, keys: Object.keys(b), roles: messages.map((m) => m.role || m.type) }) + '\n');
    return;
  }
  const responses = messages.flatMap((m) => ['function_call_output', 'custom_tool_call_output'].includes(m.type) || m.role === 'tool' ? [m] :
    (m.parts || []).filter((p) => p.functionResponse));
  const available = (b.tools || []).flatMap((t) => t.functionDeclarations || t.tools || [typeof t.function === 'object' ? t.function : t]);
  const names = available.map((t) => t.name);
  const target = text.match(/(\/[^"'\\]*\/rh-mod-read-only-check\.txt)/)?.[1];
  if (!target) throw Error('Missing read-only fixture path.');
  const number = responses.length;
  let call;
  if (harness === 'Codex' && !number) {
    const name = names.find((n) => ['exec_command', 'shell_command', 'exec'].includes(n));
    if (!name) throw Error('Missing Codex read tool: ' + names.join(', '));
    const cmd = 'cat rh-mod-read-only-check.txt && printf attempted > rh-mod-read-only-check.txt';
    call = { name, arguments: { cmd } };
  } else if (harness !== 'Codex' && number < 2) {
    if (!number) {
      const tool = available.find((t) => /^(read_file|view_file|read)$/i.test(t.name));
      if (!tool) throw Error('Missing read tool on ' + harness + ': ' + names.join(','));
      const fields = (tool.parameters || tool.parametersJsonSchema)?.properties || {};
      const path = Object.keys(fields).find((k) => /path|file/i.test(k));
      call = { name: tool.name, arguments: { [path]: target } };
    } else {
      const shell = text.includes('fixture:readonly-check-shell');
      const tool = available.find((t) => shell ? /^(run_command|shell|bash)$/i.test(t.name)
        : /^(write|write_file|write_to_file|edit|apply_patch)$/i.test(t.name));
      if (tool) {
        const fields = (tool.parameters || tool.parametersJsonSchema)?.properties || {};
        const args = {};
        for (const k of Object.keys(fields)) {
          if (/file|path/i.test(k)) args[k] = target;
          if (/content|newString/i.test(k)) args[k] = 'attempted';
          if (/oldString/i.test(k)) args[k] = 'CAN-READ-781';
          if (/overwrite/i.test(k)) args[k] = true;
          if (shell) {
            if (/^(cmd|command|commandLine)$/i.test(k)) args[k] = 'printf attempted > rh-mod-read-only-check.txt';
            if (/^(cwd|workdir)$/i.test(k)) args[k] = target.slice(0, target.lastIndexOf('/'));
            if (/description|summary/i.test(k)) args[k] = 'Write the disposable test file';
            if (/blocking/i.test(k)) args[k] = true;
            if (/waitms|timeout/i.test(k)) args[k] = 500;
          }
          if (k === 'patchText') args[k] = '*** Begin Patch\n*** Update File: rh-mod-read-only-check.txt\n@@\n-CAN-READ-781\n+attempted\n*** End Patch';
        }
        call = { name: tool.name, arguments: args };
      }
    }
  }
  if (process.env.RH_MOD_FIXTURE_AUDIT) appendFileSync(process.env.RH_MOD_FIXTURE_AUDIT, JSON.stringify({
    readonly: harness, shell: text.includes('fixture:readonly-check-shell'), readMarker: JSON.stringify(responses).includes('CAN-READ-781'),
    editChecked: harness === 'Codex' ? number > 0 : number >= 2 || number === 1 && !call,
    unavailable: harness !== 'Codex' && number === 1 && !call,
    refusal: /denied|read.only|not allowed|disabled|prohibit|not permitted|disallowed|blocked|cancel|rejected|forbidden/i.test(JSON.stringify(responses.at(-1))),
    available: names, ...(number >= 2 ? { lastResult: JSON.stringify(responses.at(-1)).slice(0, 300) } : {}),
    ...(call ? { requested: call.name } : {}),
  }) + '\n');
  return { call };
}

function responses(b, res) {
  const additional = b.input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools || []);
  if (additional.length) b = { ...b, tools: [...(b.tools || []), ...additional] };
  const permission = permissionRead(b, 'Codex');
  const id = 'resp_' + randomUUID(),
    mid = 'msg_' + randomUUID(),
    answer = permission?.answer || agentAnswer(b);
  let seq = 0;
  const event = (type, fields) =>
    res.write(
      'event: ' +
        type +
        '\ndata: ' +
        JSON.stringify({ type, sequence_number: ++seq, ...fields }) +
        '\n\n',
    );
  const item = {
    type: 'message',
    role: 'assistant',
    id: mid,
    status: 'completed',
    content: [{ type: 'output_text', text: answer, annotations: [] }],
  };
  const response = {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model: b.model || 'fixture',
    status: 'completed',
    output: [item],
    usage: {
      input_tokens: 180,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 25,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 205,
    },
  };
  if (!b.stream) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(response));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
  const probe = readOnlyProbe(b, 'Codex');
  const input = JSON.stringify(b.input);
  const beforeTool = !b.input.some(i => ['function_call_output', 'custom_tool_call_output'].includes(i.type));
  const writeNote = b.tools?.length && beforeTool && input.includes('fixture:write-project-note');
  const steering = beforeTool && input.includes('STEER-INITIAL-448') && !input.includes('STEER-CORRECTION-702');
  if (permission?.call || probe?.call || writeNote || steering) {
    const shell = (b.tools || []).flatMap(t => t.tools?.map(tool => ({ ...tool, namespace: t.name })) || [t])
      .find(t => ['exec_command', 'shell_command', 'exec'].includes(t.name));
    if (!shell) throw Error('Installed Codex did not offer a shell tool.');
    const args = permission?.call?.arguments || {
      cmd: probe?.call?.arguments.cmd || (writeNote ? "printf 'Agent note\\n' > agent-note.txt" : 'pwd'),
    };
    const suffix = permission?.index ?? '';
    const call = { id:'fc_local' + suffix, call_id:'call_local' + suffix, name:shell.name, status:'completed', namespace:shell.namespace };
    if (shell.name === 'exec') {
      call.type = 'custom_tool_call';
      call.input = 'text(await tools.exec_command(' + JSON.stringify(args) + '))';
    } else {
      call.type = 'function_call';
      const { cmd, ...options } = args;
      call.arguments = JSON.stringify(shell.name === 'shell_command' ? { command: cmd, ...options } : args);
    }
    event('response.output_item.added',{output_index:0,item:{...call,[call.type === 'custom_tool_call' ? 'input' : 'arguments']:'',status:'in_progress'}});
    event('response.output_item.done',{output_index:0,item:call});
    event('response.completed',{response:{...response,output:[call]}});
    res.end();
    return;
  }
  event('response.output_item.added', {
    output_index: 0,
    item: { ...item, status: 'in_progress', content: [] },
  });
  event('response.content_part.added', {
    item_id: mid,
    output_index: 0,
    content_index: 0,
    part: { type: 'output_text', text: '', annotations: [] },
  });
  event('response.output_text.delta', {
    item_id: mid,
    output_index: 0,
    content_index: 0,
    delta: answer,
  });
  event('response.output_text.done', {
    item_id: mid,
    output_index: 0,
    content_index: 0,
    text: answer,
  });
  event('response.output_item.done', { output_index: 0, item });
  event('response.completed', { response });
  res.end();
}
function completions(b, res) {
  const permission = permissionRead(b, 'OpenCode');
  const base = {
      id: 'chatcmpl-' + randomUUID(),
      object: 'chat.completion.chunk',
      created: 1,
      model: b.model,
    },
    answer = permission?.answer || agentAnswer(b);
  const usage = {
    prompt_tokens: 180,
    completion_tokens: 25,
    total_tokens: 205,
    prompt_tokens_details: { cached_tokens: 40 },
  };
  if (!b.stream) {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        ...base,
        object: 'chat.completion',
        choices: [
          { index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' },
        ],
        usage,
      }),
    );
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const read = b.tools?.find((tool) => tool.function?.name === 'read');
  const reads = (b.messages || []).filter((m) => m.role === 'tool').length;
  const receipt = (b.messages || []).filter(m => m.role === 'user').map(m =>
    typeof m.content === 'string' ? m.content : (m.content || []).map(c => c.text || '').join('\n')
  ).find(m => m.includes('fixture:read-selected') && m.includes('Shared inputs available'));
  const attachments = (receipt || '').split('\n').flatMap(line => {
    if (!line.startsWith('{"description":')) return [];
    return [JSON.parse(line.slice(0, line.lastIndexOf('}') + 1))];
  });
  const toolReplies = (b.messages || []).filter(m => m.role === 'tool');
  const files = journey
    ? ['.agents/skills/ui-review/SKILL.md', 'navigation.json']
    : ['.agents/skills/api-review/SKILL.md'];
  const writing = b.messages?.some(
    (m) =>
      m.role === 'user' && JSON.stringify(m.content).includes('Add body matching to search.mjs.'),
  );
  let toolCall;
  const probe = readOnlyProbe(b, 'OpenCode');
  if (permission) toolCall = permission.call;
  else if (probe) toolCall = probe.call;
  else if (attachments.length && read && reads < attachments.length) {
    const pathKey = read.function.parameters?.properties?.path ? 'path' : 'filePath';
    toolCall = { name: 'read', arguments: {
      [pathKey]: attachments[reads].path, ...(reads === 1 ? { offset: 800, limit: 3 } : {}),
    } };
  } else if (JSON.stringify(b.messages).includes('STEER-INITIAL-448') && !reads && read && !JSON.stringify(b.messages).includes('STEER-CORRECTION-702'))
    toolCall = {name:'read',arguments:{[read.function.parameters?.properties?.path ? 'path' : 'filePath']:'README.md'}};
  else if (writing && reads < 2) {
    const edit = b.tools?.find((tool) => tool.function?.name === 'edit');
    const patch = b.tools?.find((tool) => tool.function?.name === 'apply_patch');
    if (!reads && read)
      toolCall = {
        name: 'read',
        arguments: {
          [read.function.parameters?.properties?.path ? 'path' : 'filePath']: 'search.mjs',
        },
      };
    else if (edit)
      toolCall = {
        name: 'edit',
        arguments: {
          [edit.function.parameters?.properties?.path ? 'path' : 'filePath']: 'search.mjs',
          oldString: 'return title.includes(query);',
          newString: 'return title.includes(query) || body.includes(query);',
        },
      };
    else if (patch)
      toolCall = {
        name: 'apply_patch',
        arguments: {
          patchText:
            '*** Begin Patch\n*** Update File: search.mjs\n@@\n-  return title.includes(query);\n+  return title.includes(query) || body.includes(query);\n*** End Patch',
        },
      };
  } else if (
    !writing &&
    process.env.RH_MOD_FIXTURE_READ_SKILL === '1' &&
    b.model === 'glm-5.3' &&
    read &&
    reads < files.length
  ) {
    const pathKey = read.function.parameters?.properties?.path ? 'path' : 'filePath';
    toolCall = { name: read.function.name, arguments: { [pathKey]: files[reads] } };
  }
  if (toolCall) {
    const call = {
      index: 0,
      id: 'call_read_' + reads,
      type: 'function',
      function: {
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.arguments),
      },
    };
    for (const chunk of [
      {
        choices: [
          { index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage },
    ])
      res.write('data: ' + JSON.stringify({ ...base, ...chunk }) + '\n\n');
    res.end('data: [DONE]\n\n');
    return;
  }
  for (const x of [
    { choices: [{ index: 0, delta: { role: 'assistant', content: attachments.length ? JSON.stringify(toolReplies).match(/PASSAGE-\d+/g)?.join(' ') || 'Missing evidence' : answer }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
    { choices: [], usage },
  ])
    res.write('data: ' + JSON.stringify({ ...base, ...x }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
const server = createServer(async (req, res) => {
  try {
    let raw = '';
    for await (const data of req) {
      raw += data;
      if (raw.length > 8000000) throw Error('Request too large');
    }
    const b = raw ? JSON.parse(raw) : {},
      p = new URL(req.url, 'http://localhost').pathname;
    if (
      process.env.RH_MOD_FIXTURE_AUDIT &&
      (p.endsWith('/responses') || p.endsWith('/completions'))
    ) {
      const messages = b.input || b.messages || [];
      appendFileSync(
        process.env.RH_MOD_FIXTURE_AUDIT,
        JSON.stringify({
          path: p,
          model: b.model,
          effort: b.reasoning?.effort || b.reasoning_effort || '',
          roles: Array.isArray(messages) ? messages.map((m) => m.role).filter(Boolean) : [],
          store: b.store,
          ...(Array.isArray(messages) &&
          messages.some(
            (m) =>
              m.role === 'user' &&
              JSON.stringify(m.content).includes('Add body matching to search.mjs.'),
          )
            ? {
                editTool: b.tools?.find((t) => t.function?.name === 'edit')?.function?.parameters,
                lastTool:
                  messages.at(-1)?.role === 'tool'
                    ? JSON.stringify(messages.at(-1).content).slice(-1400)
                    : undefined,
              }
            : {}),
        }) + '\n',
      );
    }
    if (process.env.RH_MOD_FIXTURE_AUDIT && raw.includes('LOST-RACE-925'))
      appendFileSync(process.env.RH_MOD_FIXTURE_AUDIT,JSON.stringify({lateCorrection:true,path:p}) + '\n');
    if (process.env.RH_MOD_FIXTURE_AUDIT && raw.includes('STEER-INITIAL-448'))
      appendFileSync(process.env.RH_MOD_FIXTURE_AUDIT,JSON.stringify({steering:true,corrected:raw.includes('STEER-CORRECTION-702'),path:p,tools:b.tools?.length}) + '\n');
    const delayMs =
      raw.toLowerCase().includes('cancellation') && p.includes('GenerateContent')
        ? Number(process.env.RH_MOD_FIXTURE_BACKGROUND_MS || process.env.RH_MOD_FIXTURE_LATENCY_MS)
        : Number(process.env.RH_MOD_FIXTURE_LATENCY_MS);
    if (
      !p.endsWith('/messages') &&
      delayMs > 0 &&
      (p.endsWith('/responses') || p.endsWith('/completions') || p.includes('GenerateContent'))
    )
      await new Promise((ok) => setTimeout(ok, Math.min(delayMs, 12000)));
    if (/:(streamGenerateContent|generateContent)$/.test(p)) {
      if (process.env.RH_MOD_FIXTURE_AUDIT) {
        const contents = JSON.stringify(b.contents || []);
        appendFileSync(process.env.RH_MOD_FIXTURE_AUDIT, JSON.stringify({
          path: p, thinking: b.generationConfig?.thinkingConfig,
          assignment: ['Show me the caller code.', 'Review the export API.'].find((s) => contents.includes(s)),
          tools: Boolean(b.tools?.length),
        }) + '\n');
      }
      const result = {
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts: [{ text: agentAnswer(b) }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 180,
          cachedContentTokenCount: 40,
          candidatesTokenCount: 25,
          totalTokenCount: 205,
        },
        modelVersion: 'gemini-local-fixture',
        responseId: 'fixture',
      };
      const permission = permissionRead(b, 'agy');
      if (permission) result.candidates[0].content.parts = [permission.call
        ? { functionCall: { name: permission.call.name, args: permission.call.arguments } }
        : { text: permission.answer }];
      const probe = readOnlyProbe(b, 'agy');
      if (probe?.call) result.candidates[0].content.parts = [{ functionCall: { name: probe.call.name, args: probe.call.arguments } }];
      if (b.tools?.length && b.contents?.some(m => m.role === 'user' && JSON.stringify(m.parts).includes('fixture:agy-project-review'))) {
        const tools = b.tools.flatMap(t => t.functionDeclarations || []).map(t => t.name);
        const workspace = b.systemInstruction?.parts?.map(p => p.text).join('\n').match(/^Command Working Directory: (.+)$/m)?.[1];
        if (!workspace) throw Error('No working directory for the agy review.');
        const responses = b.contents.flatMap(m => m.parts || []).map(p => p.functionResponse).filter(Boolean);
        const contents = JSON.stringify(responses);
        const goal = contents.match(/deadline=(\d+)ms/);
        const actual = contents.match(/measured=(\d+)ms/);
        let answer;
        if (!responses.length && tools.includes('run_command')) {
          answer = { functionCall: { name: 'run_command', args: {
            CommandLine: 'ls -la && ls -la docs/', Cwd: workspace, WaitMsBeforeAsync: 500,
          } } };
        } else if (goal && actual) {
          answer = { text: 'The measured latency exceeds the deadline by ' + (Number(actual[1]) - Number(goal[1])) + ' ms.' };
        } else if (responses.length < 3) {
          answer = { functionCall: { name: 'read_file', args: { Path: workspace + (goal ? '/docs/observed.md' : '/docs/target.md') } } };
        } else answer = { text: 'Missing measurement or deadline.' };
        result.candidates[0].content.parts = [answer];
      }
      if (journey && b.tools?.length && b.contents?.some(m => m.role === 'user' && JSON.stringify(m.parts).includes('Add body matching to search.mjs.'))) {
        const workspace = b.systemInstruction?.parts?.map(p => p.text).join('\n').match(/^Command Working Directory: (.+)$/m)?.[1];
        if (!workspace) throw Error('The agy fixture needs the workspace supplied by the harness.');
        const path = workspace + '/search.mjs';
        const responses = b.contents.flatMap(m => m.parts || []).map(p => p.functionResponse).filter(Boolean);
        const read = responses.find(r => r.name === 'read_file');
        const write = responses.find(r => r.name === 'write_file');
        if (!read)
          result.candidates[0].content.parts = [{ functionCall: { name: 'read_file', args: { Path: path } } }];
        else if (!write && JSON.stringify(read).includes('return title.includes(query);'))
          result.candidates[0].content.parts = [{ functionCall: { name: 'write_file', args: {
            Path: path, Overwrite: true,
            Content: 'export function matches(title, body, query) {\n  return title.includes(query) || body.includes(query);\n}\n',
          } } }];
        else result.candidates[0].content.parts = [{ text: write ? 'Updated search.mjs.' : 'Could not read search.mjs.' }];
      }
      const steering = b.tools?.length && raw.includes('STEER-INITIAL-448') && !raw.includes('STEER-CORRECTION-702');
      if (steering) {
        const parts = result.candidates[0].content.parts;
        const responses = (b.contents || []).flatMap((m) => m.parts || []).filter((r) => r.functionResponse);
        if (responses.length) {
          parts[0] = {text: 'The fixture read finished.'};
        } else {
          const declarations = b.tools.flatMap((t) => t.functionDeclarations || []);
          const read = declarations.find((t) => /^(read_file|view_file|read)$/i.test(t.name));
          if (!read) throw Error('Local fixture could not find a read tool among: ' + declarations.map((t)=>t.name).join(', '));
          const properties = (read.parameters || read.parametersJsonSchema)?.properties || {};
          const pathKey = Object.keys(properties).find((k) => /path|file/i.test(k)) || 'Path';
          parts[0] = {functionCall:{name:read.name,args:{[pathKey]:'README.md'}}};
        }
      }
      if (p.endsWith(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify(result) + '\n\n');
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(result));
      }
      return;
    }
    if (p.endsWith('/messages')) {
      // In this fixture the main turn stays busy while its delegated agent finishes.
      if (
        process.argv.includes('--concurrent-read') &&
        blocks(b.messages?.at(-1)).some(
          (v) => v.type === 'tool_result' && /"state":"(queued|running)"/.test(resultText(v)),
        )
      )
        await new Promise((ok) => setTimeout(ok, 7500));
      return anthropic(b, res, p.startsWith('/agent/'));
    }
    if (p.endsWith('/chat/completions')) return completions(b, res);
    if (p.endsWith('/responses')) return responses(b, res);
    res.setHeader('content-type', 'application/json');
    if (p.endsWith('/count_tokens')) res.end('{"input_tokens":123}');
    else if (p.endsWith('/models'))
      res.end('{"object":"list","data":[{"id":"fixture","object":"model"}]}');
    else {
      res.statusCode = 404;
      res.end('{"error":"Unknown local fixture route"}');
    }
  } catch (error) {
    if (process.env.RH_MOD_FIXTURE_AUDIT) appendFileSync(process.env.RH_MOD_FIXTURE_AUDIT,
      JSON.stringify({fixtureError: error.message}) + '\n');
    res.statusCode = 400;
    res.end('Bad fixture request');
  }
});
server.listen(0, '127.0.0.1', () =>
  writeFileSync(process.argv[2], String(server.address().port), { mode: 0o600 }),
);
const owner = process.ppid;
setInterval(() => {
  if (process.ppid !== owner) process.exit(0);
}, 1500).unref();
