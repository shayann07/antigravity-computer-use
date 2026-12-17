import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import {spawnSync} from 'node:child_process';import {testDirectory} from './paths.mjs';
const root=new URL('../',import.meta.url);
// `curl -f URL | sh` exits 0 when the download fails: sh reads an empty script. Users then think the install worked.
test('documented macOS install commands download first and fail when the download fails',()=>{
 for(const file of ['README.md','docs/MACOS.md','docs/INSTALLATION.md','install.sh']){
  const url=new URL(file,root);if(!fs.existsSync(url))continue;
  const text=fs.readFileSync(url,'utf8');
  for(const line of text.split('\n'))if(/curl\b[^\n]*install\.sh/.test(line))assert.doesNotMatch(line,/\|\s*sh\b/,`${file}: ${line.trim()}`);
 }
});
test('the download-then-run form reports a failed download',{skip:process.platform==='win32'},()=>{
 const failing="curl -fsSLO file:///nonexistent-agcu-install/install.sh && sh install.sh";
 assert.notEqual(spawnSync('/bin/sh',['-c',failing],{cwd:testDirectory('install-command-docs')}).status,0);
 assert.equal(spawnSync('/bin/sh',['-c',"curl -fsSL file:///nonexistent-agcu-install/install.sh | sh"]).status,0,'the piped form hides the failure');
});
