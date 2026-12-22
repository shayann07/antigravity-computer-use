import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {VERSION} from '../server/version.mjs';

test('the Windows host says what it is, who publishes it and which release it is',()=>{
 const info=fs.readFileSync(new URL('../server/native/AssemblyInfo.cs',import.meta.url),'utf8');
 const build=fs.readFileSync(new URL('../server/build.mjs',import.meta.url),'utf8');
 assert.match(build,/path\.join\(HERE, 'native', 'AssemblyInfo\.cs'\)/);
 for(const field of ['AssemblyTitle','AssemblyDescription','AssemblyCompany','AssemblyProduct','AssemblyCopyright'])assert.ok(info.includes(`[assembly: ${field}("`),field);
 // A release bump must update the file version too.
 assert.ok(info.includes(`AssemblyFileVersion("${VERSION}.0")`),'file version follows the release');
 assert.ok(info.includes(`AssemblyInformationalVersion("${VERSION}")`),'product version follows the release');
});
test('the Windows storage helper says the same about itself',()=>{
 const info=fs.readFileSync(new URL('../server/native/StorageGuard.cs',import.meta.url),'utf8');
 for(const field of ['AssemblyTitle','AssemblyDescription','AssemblyCompany','AssemblyProduct','AssemblyCopyright'])assert.ok(info.includes(`[assembly: ${field}("`),field);
 assert.ok(info.includes(`AssemblyFileVersion("${VERSION}.0")`),'file version follows the release');
 assert.ok(info.includes(`AssemblyInformationalVersion("${VERSION}")`),'product version follows the release');
});
