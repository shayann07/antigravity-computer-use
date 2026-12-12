import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {lfLines} from '../server/lf-lines.mjs';

// #184: readline split JSON at U+2028/U+2029, so snapshot replies never parsed.
test('lfLines keeps U+2028/U+2029 inside a line and splits only on LF',async()=>{
  const input=new PassThrough(),lines=[];const reader=lfLines(input);
  reader.on('line',l=>lines.push(l));const closed=new Promise(r=>reader.on('close',r));
  const json=JSON.stringify({id:1,text:'line1 line2 line3'});
  const bytes=Buffer.from(json+'\r\n'+JSON.stringify({id:2})+'\n{"id":3}');
  // Split mid multi-byte character and mid separator.
  const cut=bytes.indexOf(Buffer.from(' '))+1;
  input.write(bytes.subarray(0,cut));input.write(bytes.subarray(cut,cut+5));input.end(bytes.subarray(cut+5));
  await closed;
  assert.equal(lines.length,3);
  assert.deepEqual(JSON.parse(lines[0]),{id:1,text:'line1 line2 line3'});
  assert.deepEqual(JSON.parse(lines[1]),{id:2});
  assert.deepEqual(JSON.parse(lines[2]),{id:3},'last partial line is flushed on end');
});
