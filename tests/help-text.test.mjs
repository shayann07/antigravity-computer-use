import test from 'node:test';import assert from 'node:assert/strict';
import {helpText} from '../scripts/desktop.mjs';
test('macOS usage text does not describe Windows, exebox or a D: drive',()=>{
 const mac=helpText('darwin');
 assert.doesNotMatch(mac,/Windows|exebox|D:\//);assert.match(mac,/Start Computer Use\.command/);
 const win=helpText('win32');assert.match(win,/exebox/);assert.match(win,/Windows desktop/);
});
