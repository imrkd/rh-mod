import { readFile } from 'node:fs/promises';
import { request } from 'node:http';

const invocation = process.argv[3] === 'invocation';
let output = invocation ? {} : {decision:'deny'};
try {
  const {port, token} = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const response = await new Promise((ok, fail) => {
    const req = request({
      host:'127.0.0.1', port, method:'POST', path:invocation ? '/invocation' : '/', agent:false,
      signal:AbortSignal.timeout(15 * 60_000 + 2_000),
      headers:{Authorization:'Bearer ' + token},
    }, async res => {
      try {
        let reply = '';
        res.setEncoding('utf8');
        for await (const chunk of res) {
          reply += chunk;
          if (reply.length > (res.statusCode === 413 ? 1000 : invocation ? 64000 : 16)) throw Error('Invalid hook reply');
        }
        if (res.statusCode === 413) process.stderr.write(reply + '\n');
        if (res.statusCode !== 200) throw Error('Hook request refused.');
        ok(reply);
      } catch (error) { fail(error); }
    });
    req.on('error', fail);
    process.stdin.on('error', error => req.destroy(error));
    process.stdin.pipe(req);
  });
  if (invocation) {
    if (response) output = {injectSteps:[{userMessage:response}]};
  } else if (response === 'allow' || response === 'auto_approve') output = {decision:response};
} catch { /* The native hook must produce a decision even when its assignment closed. */ }
process.stdout.write(JSON.stringify(output));
