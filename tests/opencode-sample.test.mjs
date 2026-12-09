import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openCodeSample } from '../plugins/rh/gateway/quota-readings.mjs';

test('OpenCode with no Console sign-in is told apart from a workspace with nothing to report', () => {
  const root = '/project', now = 1_000_000;
  assert.deepEqual(openCodeSample({location:{directory:root}, data:null}, root, now), {rows:[], signedOut:true});
  assert.deepEqual(openCodeSample({location:{directory:root}, data:{workspace:{id:'w1'}}}, root, now), {rows:[], signedOut:false});
  // A reply about another folder says nothing about this one.
  assert.equal(openCodeSample({location:{directory:'/elsewhere'}, data:null}, root, now).signedOut, false);
  const go = {rolling:{percent:40, resetsAt:now + 60000}};
  const signedIn = openCodeSample({location:{directory:root}, data:{workspace:{id:'w1', name:'Team'}, go}}, root, now);
  assert.equal(signedIn.signedOut, false);
  assert.deepEqual(signedIn.rows.map(row => [row.allowance, row.period, row.usedPercent]), [['Team · Go', '5 hours', 40]]);
});
