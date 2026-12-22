import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as desktop from '../scripts/desktop.mjs';
import {sessionUnavailableMessage} from '../scripts/desktop.mjs';

test('macOS session_unavailable text names no Windows-only concepts',()=>{
  const text=sessionUnavailableMessage('darwin');
  assert.doesNotMatch(text,/Windows|exebox|WMI/);
  assert.match(text,/Start Computer Use\.command/);
  assert.match(text,/`ready` can clear a confirmed Stop; one it cannot clear comes back as ready:false/);
  assert.match(text,/never replay the interrupted action/);
  assert.match(text,/Do not bypass macOS privacy controls/);
});

test('Windows session_unavailable text is pinned',()=>{
  assert.equal(sessionUnavailableMessage('win32'),'The saved desktop service is unreachable. Run `ready` yourself first: when it can, it starts a controller or waits for the App sidecar\'s. Then discover apps and observe again; never replay the interrupted action. If a person stopped the last task, do not resume until they ask. `ready` can clear a confirmed Stop; one it cannot clear comes back as ready:false. If `ready` returns ready:false or an error, follow that reply; only when it needs a person, ask them to restart the installed Computer Use App sidecar or use its human starter from the normal Windows desktop. Isolated exebox terminals cannot start visible-desktop control. Do not use WMI or bypass host security.');
});

test('unreachable and no-session texts name ready before any human starter',()=>{
  for(const name of ['sessionUnavailableMessage','noSessionMessage'])for(const platform of ['win32','darwin']){
    assert.equal(typeof desktop[name],'function',name+' is exported');
    const text=desktop[name](platform);
    const ready=text.indexOf('`ready`'),person=text.search(/human starter|Start Computer Use|a person/);
    assert.ok(ready>=0,name+' '+platform+' names ready');
    assert.ok(person>ready,name+' '+platform+' names ready first');
    assert.doesNotMatch(text,/remains latched/);
    assert.match(text,platform==='darwin'?/Start Computer Use\.command/:/human starter/);
    if(platform==='darwin')assert.doesNotMatch(text,/Windows|exebox|WMI/);
  }
});

test('a lost-ownership hint on macOS does not send people to restart the sidecar',()=>{
 const source=fs.readFileSync(new URL('../server/desktop-service.mjs',import.meta.url),'utf8');
 const hint=source.match(/code:'service_ownership_lost',hint:(process\.platform==='darwin'\?'[^']+':'[^']+')/);
 assert.ok(hint,'the hint depends on the platform');
 const mac=hint[1].match(/\?'([^']+)'/)[1];
 assert.doesNotMatch(mac,/sidecar|Antigravity/i);assert.match(mac,/shutdown; the next ready starts a fresh controller/);
});
