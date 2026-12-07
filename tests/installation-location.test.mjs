import test from 'node:test';import assert from 'node:assert/strict';import path from 'node:path';import fs from 'node:fs';import {defaultInstallationRoot} from '../server/storage.mjs';
test('Windows default installation is account scoped below Apps, never at the drive root',{skip:process.platform!=='win32'},()=>{
 const target=defaultInstallationRoot({hasD:true});assert.match(target,/^D:\\Apps\\AntigravityComputerUse\\[a-f0-9]{10}$/);assert.notEqual(path.dirname(target),'D:\\');
 assert.equal(defaultInstallationRoot({hasD:false,localAppData:'C:\\Users\\fixture\\AppData\\Local'}),'C:\\Users\\fixture\\AppData\\Local\\AntigravityComputerUse');
});
test('native ACL audit anchor follows the nested installation layout',()=>{
 const source=fs.readFileSync(new URL('../server/native/StorageGuard.cs',import.meta.url),'utf8');assert(source.includes('Path.Combine("D:\\\\","Apps","AntigravityComputerUse",suffix)'));assert(!source.includes('audit=Path.Combine("D:\\\\","AntigravityComputerUse-"+suffix)'));
});
test('D: is chosen only when it is a ready, fixed NTFS disk (a CD-ROM or USB stick lettered D: is not)',()=>{
 const guard=fs.readFileSync(new URL('../server/native/StorageGuard.cs',import.meta.url),'utf8');
 assert.match(guard,/d\.IsReady&&d\.DriveType==DriveType\.Fixed&&String\.Equals\(d\.DriveFormat,"NTFS"/);
 assert.match(guard,/if\(DriveDUsable\(\)\)\{/,'the audit anchor follows the same rule');
 assert.match(guard,/d_drive_usable=DriveDUsable\(\)/,'identity reports it to the installer');
 const storage=fs.readFileSync(new URL('../server/storage.mjs',import.meta.url),'utf8');
 assert.match(storage,/const useD=hasD\?\?\(identity\.d_drive_usable===true\);/);
 const ps=fs.readFileSync(new URL('../install.ps1',import.meta.url),'utf8');
 assert.match(ps,/\$d\.IsReady -and \$d\.DriveType -eq \[IO\.DriveType\]::Fixed -and \$d\.DriveFormat -eq 'NTFS'/);
});
test('the real storage helper reports whether D: is usable',{skip:process.platform!=='win32'},async()=>{
 const {ensureStorageGuard}=await import('../server/storage.mjs');const {spawnSync}=await import('node:child_process');
 const reply=JSON.parse(spawnSync(ensureStorageGuard(),['identity'],{encoding:'utf8',windowsHide:true}).stdout);
 assert.equal(typeof reply.d_drive_usable,'boolean');
});
