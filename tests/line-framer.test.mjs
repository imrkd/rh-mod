import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { JsonRpcConnection, LineFramer, OVERSIZED_PREFIX_BYTES, jsonPrefix } from '../plugins/rh/gateway/wire.mjs';

test('the framer releases long bodies, counts bytes, and resumes at the next newline', () => {
  const limit = 8192, lines = [], lost = [];
  const framer = new LineFramer(limit, line => lines.push(line), frame => lost.push(frame));
  const block = Buffer.from('🌊'.repeat(57));
  for (let i = 0; i < 80000; i++) {
    framer.push(block);
    assert.ok(framer.bufferedBytes <= limit + OVERSIZED_PREFIX_BYTES);
    if (i >= 40) assert.ok(framer.bufferedBytes <= OVERSIZED_PREFIX_BYTES);
  }
  assert.deepEqual(lost, []); // Wait to count the whole line, not just the point where it crossed the limit.
  framer.push(Buffer.concat([Buffer.from('\n'), Buffer.alloc(limit + 1, 120), Buffer.from('\nnext 🐈\r\n')]));
  assert.deepEqual(lost.map(({bytes}) => bytes), [80000 * block.length, limit + 1]);
  assert.equal(Buffer.byteLength(lost[0].prefix), OVERSIZED_PREFIX_BYTES);
  assert.equal(lost[1].prefix, 'x'.repeat(OVERSIZED_PREFIX_BYTES));
  assert.deepEqual(lines, ['next 🐈']);
  assert.equal(framer.bufferedBytes, 0);
});

test('exactly the limit is allowed, and an oversized tail is reported even without a newline', () => {
  const lines = [], lost = [];
  const framer = new LineFramer(4, line => lines.push(line), frame => lost.push(frame.bytes));
  framer.push(Buffer.from('four\n\r\n😺x'));
  framer.end();
  framer.end();
  assert.deepEqual(lines, ['four']);
  assert.deepEqual(lost, [5]);
});

test('prefix inspection does not read method or id out of a payload or a cut string', () => {
  const meta = jsonPrefix('{"jsonrpc":"2.0","method":"session/update","params":{"update":{"toolCallId":"step-1","content":"nested \\"id\\":1');
  assert.equal(meta.method, 'session/update');
  assert.equal(meta.id, undefined);
  assert.equal(meta.params.update.toolCallId, 'step-1');
  assert.equal(meta.params.update.content, undefined);
  assert.equal(jsonPrefix('{"id":12').id, undefined);
});

test('an oversized RPC reply settles just its request, in wire order', async () => {
  const input = new PassThrough(), output = new PassThrough(), sent = [], seen = [];
  output.on('data', chunk => sent.push(JSON.parse(chunk)));
  const conn = new JsonRpcConnection(input, output, {maxLineBytes:128});
  conn.attach({
    onRequest: () => assert.fail('oversized request must not be dispatched'),
    onNotification: ({method}) => seen.push(method),
    onOversized: ({kind}) => seen.push(kind),
  });
  const ask = conn.request('first', {}, {onReply: ({error}) => seen.push(error.name)});
  const other = conn.request('second', {});
  const payload = JSON.stringify({jsonrpc:'2.0',id:1,result:'x'.repeat(220)});
  input.write(payload + '\n');
  input.write(JSON.stringify({jsonrpc:'2.0',id:2,result:'second reply'}) + '\n');
  const agentRequest = JSON.stringify({jsonrpc:'2.0',id:1,method:'give/approval',params:'x'.repeat(220)});
  input.write(agentRequest + '\n');
  input.write(' '.repeat(OVERSIZED_PREFIX_BYTES + 10) + '{}\n{"jsonrpc":"2.0","method":"after"}\n');
  await assert.rejects(ask, {message:new RegExp('first reply.*' + payload.length + ' bytes')});
  assert.equal(await other, 'second reply');
  assert.deepEqual(seen, ['reply', 'RpcError', 'request', 'unclassified', 'after']);
  assert.equal(sent.at(-1).id, 1);
  assert.match(sent.at(-1).error.message, new RegExp('give/approval request.*' + agentRequest.length + ' bytes'));
  assert.equal(conn.closed, false);
  input.end();
});
