// Splits a byte stream into lines on "\n" only. readline also breaks lines on
// U+2028 and U+2029, which JSON may carry unescaped inside strings, so a
// snapshot containing them arrived as broken JSON and the call timed out
// (#184). A trailing "\r" is stripped; the last partial line is flushed on end.
import {EventEmitter} from 'node:events';
import {StringDecoder} from 'node:string_decoder';
export function lfLines(stream){
  const out=new EventEmitter(),decoder=new StringDecoder('utf8');let buffered='',closed=false;
  const emit=line=>out.emit('line',line.endsWith('\r')?line.slice(0,-1):line);
  const push=text=>{buffered+=text;let at;while((at=buffered.indexOf('\n'))!==-1){const line=buffered.slice(0,at);buffered=buffered.slice(at+1);emit(line);}};
  const finish=()=>{if(closed)return;closed=true;push(decoder.end());if(buffered){const rest=buffered;buffered='';emit(rest);}out.emit('close');};
  stream.on('data',chunk=>push(typeof chunk==='string'?chunk:decoder.write(chunk)));
  stream.on('end',finish);stream.on('close',finish);
  out.close=()=>{stream.pause?.();finish();};
  return out;
}
