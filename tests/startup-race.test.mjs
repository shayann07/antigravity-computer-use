import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';

const desktop=fs.readFileSync(new URL('../scripts/desktop.mjs',import.meta.url),'utf8');
const service=fs.readFileSync(new URL('../server/desktop-service.mjs',import.meta.url),'utf8');

test('the first ready on a fresh install keeps waiting while the session file or socket is not there yet (#154)',()=>{
 const loop=desktop.slice(desktop.indexOf('for(let i=0;i<100;i++){'),desktop.indexOf("throw Error('Native session did not start"));
 assert.ok(loop.length>0);
 // Version 1.0.6 rethrew ENOENT here, so the very first ready failed.
 assert.match(loop,/catch\(error\)\{if\(command==='ready'&&!\['ENOENT','session_unavailable'\]\.includes\(error\.code\)\)throw error;continue;\}/);
});

test('the service publishes its session file by rename, so a reader never sees half of it',()=>{
 const publish=service.slice(service.indexOf('fs.writeFileSync(temporary,JSON.stringify({pid:process.pid'));
 assert.ok(publish.length>0);
 assert.match(publish.slice(0,2000),/renameSync\(temporary,\s*file\)|rename\w*\(temporary,file/);
});

test('apps are launched without our pipes: no inherited handles and their own console',()=>{
 const guardian=fs.readFileSync(new URL('../server/native/Guardian.cs',import.meta.url),'utf8');
 // An app launched with the worker's stdio pipes kept them after we closed
 // ours, and Antigravity then reported EPIPE in a dialog.
 assert.match(guardian,/CreateProcessW\(file,new StringBuilder\(commandLine\),IntPtr\.Zero,IntPtr\.Zero,false,0x10,/);
 assert.doesNotMatch(guardian,/Process\.Start\(/);
 assert.doesNotMatch(guardian,/RedirectStandard(Output|Error|Input)\s*=\s*true/);
});
