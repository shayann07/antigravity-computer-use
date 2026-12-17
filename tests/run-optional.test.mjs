// optional:true lets a batch step be skipped, but only when the runtime
// refused it before sending anything (missing, ambiguous or covered target)
// or its wait was not met. Everything else still stops the batch. Inert:
// a fake runtime, no input.
import test from 'node:test';
import assert from 'node:assert/strict';
import {call} from '../server/desktop-tools.mjs';

const refuse = code => Object.assign(new Error(code), {code});
// script: one entry per action call, in order: a reply object or an Error to throw.
function fake(script) {
 const calls = [];let frame = 0;
 const runtime = {
  action: async (op, args) => {calls.push({op, observation_id: args.observation_id});const next = script.shift();if (next instanceof Error) throw next;return next ?? {ok: true, result: {}, metadata: {observation_id: 'f' + (++frame)}};},
  observe: async args => {calls.push({op: 'snapshot', hwnd: args.hwnd});return {ok: true, metadata: {observation_id: 'snap'}};},
  wait: async args => {calls.push({op: 'wait'});const next = script.shift();return next;},
 };
 return {runtime, calls};
}
const run = (runtime, steps) => call(runtime, 'computer_run', {hwnd: 1, observation_id: 'f0', reason: 'test', steps});

test('an optional step refused before input is skipped and the batch goes on with the same frame', async () => {
 const {runtime, calls} = fake([undefined, refuse('target_not_observed'), undefined]);
 const r = await run(runtime, [{kind: 'click', name: 'A'}, {kind: 'click', name: 'Maybe', optional: true}, {kind: 'click', name: 'B'}]);
 assert.notEqual(r.ok, false, JSON.stringify(r));
 assert.deepEqual(r.batch.completed.map(c => [c.index, c.ok, c.optional_skipped === true]), [[0, true, false], [1, false, true], [2, true, false]]);
 assert.equal(r.batch.completed[1].code, 'target_not_observed');
 assert.equal(r.batch.optional_skipped, 1);
 assert.equal(calls[2].observation_id, calls[1].observation_id, 'the refused step kept its frame, so the next step uses it');
 assert.equal(r.metadata.observation_id, 'f2', 'the reply carries the last real frame');
});

test('an optional step still stops the batch on anything that may have sent input or is a mistake', async () => {
 for (const err of [refuse('input_outcome_unknown'), Object.assign(refuse('target_not_observed'), {delivery_unknown: true}), refuse('bad_selector'), refuse('stale_observation'), refuse('control_stopped')]) {
  const {runtime, calls} = fake([err]);
  const r = await run(runtime, [{kind: 'click', name: 'Maybe', optional: true}, {kind: 'click', name: 'B'}]);
  assert.equal(r.ok, false, err.code);
  assert.equal(r.failed_index, 0, err.code);
  assert.equal(calls.length, 1, err.code + ': nothing after the failure ran');
 }
});

test('a required step refused before input still stops the batch', async () => {
 const {runtime, calls} = fake([refuse('target_not_observed')]);
 const r = await run(runtime, [{kind: 'click', name: 'A'}, {kind: 'click', name: 'B'}]);
 assert.equal(r.ok, false);assert.equal(r.failed_index, 0);assert.equal(calls.length, 1);
});

test('an optional wait that is not met is skipped and its fresh frame is used next', async () => {
 const unmet = {ok: true, matched: false, metadata: {observation_id: 'w1'}};
 const {runtime, calls} = fake([unmet, undefined]);
 const r = await run(runtime, [{kind: 'wait', until: 'Saved', timeout_ms: 500, optional: true}, {kind: 'click', name: 'B'}]);
 assert.notEqual(r.ok, false, JSON.stringify(r));
 assert.equal(r.batch.completed[0].code, 'wait_condition_timeout');
 assert.equal(calls.at(-1).observation_id, 'w1');
});

test('a batch whose only step was skipped still returns a fresh frame', async () => {
 const {runtime, calls} = fake([refuse('obscured')]);
 const r = await run(runtime, [{kind: 'click', name: 'Maybe', optional: true}]);
 assert.equal(r.metadata.observation_id, 'snap');
 assert.equal(calls.at(-1).op, 'snapshot');
});

test('optional must be a boolean, checked before any input', async () => {
 const {runtime, calls} = fake([]);
 await assert.rejects(run(runtime, [{kind: 'click', name: 'A', optional: 'yes'}]), e => e.code === 'invalid_steps' && /optional must be true or false/.test(e.message));
 assert.equal(calls.length, 0);
});
