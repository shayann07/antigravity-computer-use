// The Windows host carries only the system features the product uses. Each name
// below belonged to a feature no caller could reach, and an unsigned program
// that can lock the keyboard or borrow another program's console looks like
// malware to antivirus software for no benefit to anyone (#149).
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {ensureHost} from '../server/build.mjs';
const folder=path.resolve(import.meta.dirname,'../server/native');
const REMOVED={
 BlockInput:'locking the person\'s mouse and keyboard',
 AttachConsole:'attaching to another program\'s console',
 FreeConsole:'giving up its own console to borrow another',
 CreateToolhelp32Snapshot:'listing every process on the machine',
};
const sources=()=>fs.readdirSync(folder).filter(f=>f.endsWith('.cs')).map(f=>[f,fs.readFileSync(path.join(folder,f),'utf8')]);
test('the host source does not import features the product never uses',()=>{
 for(const [file,text] of sources())for(const name of Object.keys(REMOVED))
  assert.doesNotMatch(text,new RegExp('extern\\s+[\\w.\\[\\]]+\\s+'+name+'\\s*\\('),`${file} imports ${name} (${REMOVED[name]})`);
});
test('every Windows function the host imports is called somewhere',()=>{
 const all=sources().map(([,text])=>text).join('\n').replace(/\/\/[^\n]*/g,'');
 const names=[...all.matchAll(/static\s+(?:unsafe\s+)?extern\s+[\w.\[\]<>]+\s+(\w+)\s*\(/g)].map(m=>m[1]);
 assert(names.length>50,'the import list was not found');
 const count=name=>[...all.matchAll(new RegExp('\\b'+name+'\\s*\\(','g'))].length;
 const declared=name=>names.filter(n=>n===name).length;
 assert.deepEqual([...new Set(names)].filter(name=>count(name)<=declared(name)),[]);
});
test('the compiled host does not carry the removed imports',{skip:process.platform!=='win32'},()=>{
 const image=fs.readFileSync(ensureHost().exe).toString('latin1');
 assert(image.includes('SendInput'),'import names are readable in the compiled host');
 for(const name of Object.keys(REMOVED))assert(!image.includes('\0'+name+'\0'),`the compiled host still imports ${name}`);
});
test('both Windows programs say what they are instead of the compiler\'s placeholder',{skip:process.platform!=='win32'},async()=>{
 const {ensureStorageGuard}=await import('../server/storage.mjs');
 for(const [name,file] of [['AxonHost',ensureHost().exe],['StorageGuard',ensureStorageGuard()]]){
  const bytes=fs.readFileSync(file),image=bytes.toString('latin1');
  assert(!image.includes('MyApplication.app'),`${name} still carries the placeholder name`);
  assert(image.includes(`name="antigravity-computer-use.${name}"`),`${name} is not named in its manifest`);
  assert(image.includes('level="asInvoker" uiAccess="false"'),`${name} must never ask for more rights`);
  assert(bytes.includes(Buffer.from('github.com/shayann07/antigravity-computer-use','utf16le')),`${name} does not name its publisher`);
 }
});
