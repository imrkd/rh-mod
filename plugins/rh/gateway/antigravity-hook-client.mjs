import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { antigravityDeniedToolReason, maxBytes, toolFields } from './antigravity-approval-hook.mjs';
import { projectJson } from './json-projection.mjs';

const channelFile = process.argv[2];
const invocation = process.argv[3] === 'invocation';
const policyOnly = !invocation && !channelFile;
// Policy-only mode never allows: a call it does not deny keeps Antigravity's own permission flow.
let output = invocation || policyOnly ? {} : {decision:'deny'};

async function post(path, body, maxReply, timeoutMs) {
  const {port, token} = JSON.parse(await readFile(channelFile, 'utf8'));
  return new Promise((ok, fail) => {
    const req = request({
      host:'127.0.0.1', port, method:'POST', path, agent:false,
      signal:AbortSignal.timeout(timeoutMs),
      headers:{Authorization:'Bearer ' + token},
    }, async res => {
      try {
        let reply = '';
        res.setEncoding('utf8');
        for await (const chunk of res) {
          reply += chunk;
          if (reply.length > (res.statusCode === 413 ? 1000 : maxReply)) throw Error('Invalid hook reply');
        }
        if (res.statusCode === 413) process.stderr.write(reply + '\n');
        if (res.statusCode !== 200) throw Error('Hook request refused.');
        ok(reply);
      } catch (error) { fail(error); }
    });
    req.on('error', fail);
    if (typeof body === 'string') req.end(body);
    else {
      body.on('error', error => req.destroy(error));
      body.pipe(req);
    }
  });
}

try {
  if (invocation) {
    const response = await post('/invocation', process.stdin, 64000, 15 * 60_000 + 2_000);
    if (response) output = {injectSteps:[{userMessage:response}]};
  } else if (policyOnly) {
    const payload = await projectJson(
      process.stdin,
      {hookEventName:true, toolCall:{name:true}},
      65_536,
      'Antigravity tool policy hook',
    );
    const reason = payload?.hookEventName === 'PreToolUse' && antigravityDeniedToolReason(payload?.toolCall?.name);
    if (reason) output = {decision:'deny', reason};
  } else {
    let payload;
    try {
      payload = await projectJson(process.stdin, toolFields, maxBytes, 'Antigravity tool approval hook');
    } catch (error) {
      if (error.code === 'OUTPUT_TOO_LARGE') {
        process.stderr.write(error.message + '\n');
        await post('/oversized', JSON.stringify({bytes:error.bytes, reason:error.message}), 16, 5_000).catch(() => {});
      }
      throw error;
    }
    const reason = payload?.hookEventName === 'PreToolUse' && antigravityDeniedToolReason(payload?.toolCall?.name);
    if (reason) output = {decision:'deny', reason};
    else {
      const response = await post('/', JSON.stringify(payload), 16, 15 * 60_000 + 2_000);
      if (response === 'allow' || response === 'auto_approve') output = {decision:response};
    }
  }
} catch { /* The native hook must produce a decision even when its assignment closed. */ }
process.stdout.write(JSON.stringify(output));
