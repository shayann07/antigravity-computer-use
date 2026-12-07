// Ctrl+Alt+F12 is often held by Intel's graphics utility (igfxEM); the
// guardian falls back to Ctrl+Alt+Shift+F12 and reports which one is live.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';
import {Guardian} from '../server/guardian.mjs';
const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
test('the guardian tries Ctrl+Alt+F12, then Ctrl+Alt+Shift+F12, and refuses only when both are taken',()=>{
 const g=read('../server/native/Guardian.cs');
 const start=g.indexOf('registered = RegisterHotKey(Handle, 1, 0x4003, 0x7B);');
 assert.ok(start>0);
 const block=g.slice(start,g.indexOf('Presence.Restart();',start));
 assert.match(block,/if \(!registered && RegisterHotKey\(Handle, 1, 0x4007, 0x7B\)\) \{ registered = true; StopHotkeyName = "Ctrl\+Alt\+Shift\+F12"; \}/);
 assert.match(block,/if \(!registered\) \{ Emit\(new \{ ev="error", code="stop_hotkey_unavailable"/);
 assert.match(g,/ev="ready", pid=Process\.GetCurrentProcess\(\)\.Id, hotkey=true, stop_hotkey=StopHotkeyName,/);
 assert.match(g,/case "hotkey":return "You pressed "\+StopHotkeyName;/);
 assert.match(g,/"Stop computer use · Esc or "\+StopHotkeyName/);
});
test('the controller learns the live hotkey from ready and puts it in the access notice',async()=>{
 let child;const spawnProcess=()=>{child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>true;return child;};
 const g=new Guardian({},{spawnProcess,host:()=>({exe:'fixture'}),bootTimeout:1000});
 const started=g.start();await new Promise(resolve=>setImmediate(resolve));child.stdout.write('{"ev":"ready","pid":7,"stop_hotkey":"Ctrl+Alt+Shift+F12"}\n');await started;
 assert.equal(g.stopHotkey,'Ctrl+Alt+Shift+F12');child.emit('close',0,null);
 const runtime=read('../server/runtime.mjs');
 assert.match(runtime,/notice:appNotice\(this\.guardian\.stopHotkey\)/);
 assert.match(runtime,/\$\{appNotice\(this\.guardian\.stopHotkey\)\}/);
 assert.match(runtime,/stop_hotkey:this\.guardian\.stopHotkey/);
});
