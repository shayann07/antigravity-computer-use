import test from 'node:test';
import assert from 'node:assert/strict';
import {hostLabelFor} from '../server/runtime.mjs';
import {resolveCallerHost} from '../server/policy.mjs';

const label = (exe) => hostLabelFor(resolveCallerHost([{path: `C:/Apps/${exe}`, pid: 1}])?.host);

test('the bar names each agent from its own executable', () => {
  assert.equal(label('Codex.exe').host_name, 'Codex');
  assert.equal(label('codex.exe').host_path, 'C:/Apps/codex.exe');
  assert.equal(label('ChatGPT.exe').host_name, 'ChatGPT');
  assert.equal(label('claude.exe').host_name, 'Claude');
  assert.equal(label('Antigravity.exe').host_name, 'Antigravity');
});

test('an unknown caller replaces the previous name instead of keeping it', () => {
  assert.deepEqual(hostLabelFor(null), {host_name: 'Computer Use'});
  assert.deepEqual(hostLabelFor(undefined), {host_name: 'Computer Use'});
});
