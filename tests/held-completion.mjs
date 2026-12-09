// Relay an installed harness, withholding its final receipt briefly to exercise a late correction.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const harness = process.env.STEERING_HARNESS;
const binary = process.env.STEERING_BINARY;
const args = process.argv.slice(2);
const nativeCli = harness === 'agy' && args.includes('--input-format');
const relayed = args.includes('app-server') || args.includes('acp') || nativeCli;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Yield each line of a stream with its line feed, as it arrives.
async function* linesOf(stream) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk]);
    for (let end; (end = pending.indexOf(10)) >= 0; pending = pending.subarray(end + 1)) yield pending.subarray(0, end + 1);
  }
  if (pending.length) yield pending;
}

// Node cannot replace its own process image, so a call that needs no relay still runs the harness as a child.
const child = spawn(binary, args, { stdio: relayed ? ['pipe', 'pipe', 'inherit'] : 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (error) => { console.error(error); process.exit(1); });
const exited = new Promise((done) => child.on('exit', (code, signal) => done(code ?? (signal ? 1 : 0))));

if (relayed) {
  child.stdin.on('error', () => { /* The harness may exit without reading the rest of its input. */ });
  process.stdin.pipe(child.stdin);
  for await (const line of linesOf(child.stdout)) {
    const message = JSON.parse(line.toString('utf8'));
    let end = harness === 'Codex' ? message.method === 'turn/completed' : (message.result ?? {}).stopReason === 'end_turn';
    if (nativeCli) end = message.event === 'result';
    if (end) {
      writeFileSync(process.env.STEERING_FINISHED, nativeCli ? 'cli' : 'acp');
      await sleep(1500);
    }
    await new Promise((done) => process.stdout.write(line, done));
  }
}
// Standard input may still be open, so leave explicitly with the harness's status.
process.exit(await exited);
