import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {sessionUnavailableMessage} from '../scripts/desktop.mjs';

test('macOS session_unavailable text names no Windows-only concepts',()=>{
  const text=sessionUnavailableMessage('darwin');
  assert.doesNotMatch(text,/Windows|exebox|WMI/);
  assert.match(text,/Start Computer Use\.command/);
  assert.match(text,/Emergency Stop remains latched/);
});

test('Windows session_unavailable text is unchanged',()=>{
  assert.equal(sessionUnavailableMessage('win32'),'The saved desktop service is unreachable. Inspect/restart the installed Computer Use App sidecar or use its human starter from the normal Windows desktop, then discover apps and observe again. Isolated exebox terminals cannot start visible-desktop control. Do not use WMI or bypass host security. Emergency Stop remains latched.');
});

test('a lost-ownership hint on macOS does not send people to restart the sidecar',()=>{
 const source=fs.readFileSync(new URL('../server/desktop-service.mjs',import.meta.url),'utf8');
 const hint=source.match(/code:'service_ownership_lost',hint:(process\.platform==='darwin'\?'[^']+':'[^']+')/);
 assert.ok(hint,'the hint depends on the platform');
 const mac=hint[1].match(/\?'([^']+)'/)[1];
 assert.doesNotMatch(mac,/sidecar|Antigravity/i);assert.match(mac,/shutdown; the next ready starts a fresh controller/);
});
