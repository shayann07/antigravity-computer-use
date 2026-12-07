import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveWindowsApp} from '../server/platform.mjs';

// A laptop agent ran `ready --launch notepad.exe` as the skill suggests and got
// invalid_application: the name was resolved against the current folder, and
// Windows 11's Notepad is a Store app whose System32 copy is a hand-off stub.
const PACKAGES='HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const root=v=>'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_'+v+'_x64__8wekyb3d8bbwe';
function fakeRegistry({packages=[],appPaths={}}={}){
  return args=>{
    const key=args[0];
    if(key.endsWith('\\Repository\\Packages'))return '\r\n'+PACKAGES+'\r\n    PackageStatusImported    REG_DWORD    0x1\r\n\r\n'+packages.map(p=>PACKAGES+'\\'+p.name).join('\r\n')+'\r\n';
    const pkg=packages.find(p=>key.endsWith('\\'+p.name));
    if(pkg)return '\r\n'+key+'\r\n    PackageRootFolder    REG_SZ    '+pkg.root+'\r\n\r\n';
    const app=Object.keys(appPaths).find(name=>key.toLowerCase().endsWith('\\app paths\\'+name));
    if(app&&args.includes('/ve'))return '\r\n'+key+'\r\n    (Default)    REG_SZ    '+appPaths[app]+'\r\n\r\n';
    return '';
  };
}

test('notepad resolves to the newest installed Store package, not the System32 stub',()=>{
  const files=new Set([root('11.2609.11.0')+'\\Notepad\\Notepad.exe',root('11.2508.0.0')+'\\Notepad\\Notepad.exe','C:\\Windows\\System32\\notepad.exe']);
  const query=fakeRegistry({packages:[
    {name:'Microsoft.WindowsNotepad_11.2508.0.0_x64__8wekyb3d8bbwe',root:root('11.2508.0.0')},
    {name:'Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe',root:root('11.2609.11.0')}]});
  for(const name of ['notepad','notepad.exe','Notepad.EXE'])
    assert.equal(resolveWindowsApp(name,{query,exists:p=>files.has(p),systemRoot:'C:\\Windows'}),root('11.2609.11.0')+'\\Notepad\\Notepad.exe');
});

test('without the Store package, a registered App Path and then the Windows folders are used',()=>{
  const edge='C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const files=new Set([edge,'C:\\Windows\\System32\\notepad.exe','C:\\Windows\\System32\\cmd.exe']);
  const query=fakeRegistry({appPaths:{'msedge.exe':'"'+edge+'"'}});
  const opts={query,exists:p=>files.has(p),systemRoot:'C:\\Windows'};
  assert.equal(resolveWindowsApp('msedge.exe',opts),edge,'quoted App Paths values are unquoted');
  assert.equal(resolveWindowsApp('notepad',opts),'C:\\Windows\\System32\\notepad.exe');
  assert.equal(resolveWindowsApp('cmd',opts),'C:\\Windows\\System32\\cmd.exe');
  assert.equal(resolveWindowsApp('missing-app',opts),null);
});

test('paths and odd names are never looked up',()=>{
  let asked=0;const query=()=>{asked++;return '';};const opts={query,exists:()=>true,systemRoot:'C:\\Windows'};
  for(const raw of ['C:\\Tools\\app.exe','.\\app.exe','..\\app','sub/app.exe','app name.exe','','..'])assert.equal(resolveWindowsApp(raw,opts),null,raw);
  assert.equal(resolveWindowsApp(42,opts),null);
  assert.equal(asked,0);
});
