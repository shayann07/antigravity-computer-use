import test from 'node:test';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';import {pathToFileURL,fileURLToPath} from 'node:url';

// A runtime whose close fails (for example, Stop delivery is unconfirmed) must
// not crash the MCP adapter with an unhandled rejection: it reports and exits 1.
const mcp=pathToFileURL(fileURLToPath(new URL('../server/mcp.mjs',import.meta.url))).href;
const run=closeBody=>spawnSync(process.execPath,['--input-type=module','-e',
 `import {serve} from ${JSON.stringify(mcp)};let calls=0;serve({async prepare(){},async close(){calls++;${closeBody}}});process.on('exit',()=>process.stderr.write('closes='+calls+'\\n'));`],
 {input:'',encoding:'utf8',timeout:20000});

test('MCP adapter reports a failed close and exits non-zero',()=>{
 const r=run(`throw Object.assign(Error('Stop unconfirmed'),{code:'guardian_stop_unconfirmed'});`);
 assert.equal(r.status,1,r.stderr);
 assert.match(r.stderr,/MCP close failed: guardian_stop_unconfirmed/);
 assert.doesNotMatch(r.stderr,/Unhandled|at Runtime|at async/);
 assert.match(r.stderr,/closes=1/);
});

test('MCP adapter exits zero after a clean close',()=>{
 const r=run('');
 assert.equal(r.status,0,r.stderr);
 assert.match(r.stderr,/closes=1/);
});
