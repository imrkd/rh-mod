// A loopback model for the native delivery probe. Record every Messages API
// request, streaming or not, so an unexpected summary or wake cannot disappear.
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const blocks = message => typeof message?.content === 'string'
  ? [{ type: 'text', text: message.content }] : message?.content ?? [];
const text = message => blocks(message).filter(b => b.type === 'text').map(b => b.text).join('\n');
const marker = /^PROBE_(PARENT|ASK|BUSY|READBACK|TOOL|REGISTER(?:_NEXT)?|MODEL_START|HIDDEN|SEND|STOP)\b[^\n]*/m;
const agent = (type, subject) => ['Agent', { subagent_type: type, description: 'Probe ' + subject,
  prompt: 'PROBE_CARRIER_INPUT ' + subject, run_in_background: true }];

export async function startProbeModel({ requests, caller }) {
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (!path.endsWith('/messages')) {
        appendFileSync(requests, JSON.stringify({ at: Date.now(), path, body }) + '\n');
        res.setHeader('content-type', 'application/json');
        if (path.endsWith('/count_tokens')) return res.end('{"input_tokens":123}');
        res.writeHead(404);
        return res.end('{"error":"Unknown loopback fixture route"}');
      }
      const messages = body.messages ?? [];
      const tail = messages.at(-1);
      const latest = text(tail);
      const mostRecentMarker = messages.filter(m => m.role === 'user').map(text).reverse()
        .map(s => s.match(marker)?.[0]).find(Boolean) ?? '';
      const [action, id, subject] = mostRecentMarker.split(/\s+/);
      const taskNotice = /<task-notification\b/.test(latest);
      const toolResult = blocks(tail).find(b => b.type === 'tool_result');
      const previous = messages.filter(m => m.role === 'assistant').flatMap(blocks).filter(b => b.type === 'tool_use').at(-1);
      const isTitle = /^<session>[\s\S]*<\/session>\s*Write the title\b/.test(latest);
      const userText = messages.filter(m => m.role === 'user').map(text).at(-1) ?? '';
      const isSummary = /describe your most recent action in 3-5 words/i.test(userText);
      const agentInput = String(body.system?.[0]?.text).includes('cc_is_subagent=true') || /^PROBE_CARRIER_INPUT\b/m.test(userText);
      const source = isTitle ? 'title' : isSummary ? 'summary' : agentInput ? 'agent'
        : taskNotice && !marker.test(latest) ? 'parent-notification' : 'parent';
      let say = isTitle ? 'Native delivery probe' : isSummary ? 'Checking installed agent progress'
        : taskNotice && !marker.test(latest) ? 'Parent saw the task notification.' : 'Probe parent ready.';
      let call;
      if (source === 'parent') {
        if (action === 'PROBE_ASK' && !toolResult) call = ['AskUserQuestion', { questions: [{
          question: 'Claude question: which format?', header: 'Format', multiSelect: false,
          options: [{ label: 'Markdown', description: 'Headings and lists' }, { label: 'Text', description: 'Plain text' }],
        }] }];
        if (action === 'PROBE_BUSY' && !toolResult) call = ['Read', { file_path: caller }];
        if (action === 'PROBE_TOOL' && !toolResult) call = ['mcp__probe__invoke', { action: 'carrier' }];
        if (action === 'PROBE_REGISTER' && !toolResult) call = ['mcp__probe__invoke', { action: 'register' }];
        if (action === 'PROBE_REGISTER' && previous?.name === 'mcp__probe__invoke' && toolResult)
          call = agent('probe:mid-session', 'late registration');
        if (action === 'PROBE_REGISTER_NEXT' && !toolResult) call = agent('probe:mid-session', 'late registration next turn');
        if (action === 'PROBE_HIDDEN' && !toolResult) call = agent('probe:extra-01', 'exact hidden type');
        if (action === 'PROBE_MODEL_START' && !toolResult) call = agent('probe:visible', 'model control');
        if (['PROBE_SEND', 'PROBE_STOP'].includes(action) && (!toolResult || previous?.name === 'ToolSearch')) {
          const wanted = action === 'PROBE_SEND' ? ['SendMessage', { to: id, message: 'PROBE_SEND_' + subject }]
            : ['TaskStop', { task_id: id }];
          call = body.tools?.some(t => t.name === wanted[0]) ? wanted : ['ToolSearch', { query: 'select:' + wanted[0] }];
        }
        if (toolResult && !call) say = 'Probe parent saw the tool result.';
      }
      const part = call ? { type: 'tool_use', id: 'toolu_' + randomUUID().replaceAll('-', ''), name: call[0], input: call[1] }
        : { type: 'text', text: say };
      appendFileSync(requests, JSON.stringify({ at: Date.now(), path, source, marker: mostRecentMarker, taskNotice,
        output: part, toolResult, body }) + '\n');
      const stop_reason = call ? 'tool_use' : 'end_turn';
      const message = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: body.model, content: [part],
        stop_reason, stop_sequence: null, usage: { input_tokens: 123, output_tokens: 22 } };
      if (!body.stream) {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(message));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const event = (type, fields = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
      event('message_start', { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 123, output_tokens: 0 } } });
      event('content_block_start', { index: 0, content_block: call ? { ...part, input: {} } : { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: call
        ? { type: 'input_json_delta', partial_json: JSON.stringify(part.input) } : { type: 'text_delta', text: part.text } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 22 } });
      event('message_stop');
      res.end();
    } catch (error) {
      console.error('Probe model:', error);
      res.destroy(error);
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}
