// Saved run plans (#203): a sequence an agent worked out once (a lap start,
// a menu path) is saved by name and replayed with run. Only the steps are kept;
// the window, frame and reason come from each replay, so every step is checked
// and approved again exactly as if it were typed.
import fs from 'node:fs';import path from 'node:path';

export const MACRO_NAME=/^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_MACROS=50;
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const fileOf=(dir,name)=>{if(!MACRO_NAME.test(String(name)))fail('bad_arguments','A macro name is 1 to 40 lowercase letters, digits or dashes. No input was sent.');return path.join(dir,name+'.json');};

export function saveMacro(dir,name,steps){
 const file=fileOf(dir,name);fs.mkdirSync(dir,{recursive:true});
 const existing=fs.readdirSync(dir).filter(f=>f.endsWith('.json'));
 if(!existing.includes(name+'.json')&&existing.length>=MAX_MACROS)fail('macro_limit',`Up to ${MAX_MACROS} macros are kept; replace one by saving under its name. No input was sent.`);
 const temp=file+'.'+process.pid+'.tmp';fs.writeFileSync(temp,JSON.stringify({version:1,steps},null,1));fs.renameSync(temp,file);
 return name;
}
export function loadMacro(dir,name){
 const file=fileOf(dir,name);let data;
 try{data=JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){fail(error.code==='ENOENT'?'macro_not_found':'macro_unreadable',`Macro "${name}" ${error.code==='ENOENT'?'does not exist':'could not be read'}. No input was sent.`);}
 if(data?.version!==1||!Array.isArray(data.steps)||!data.steps.length)fail('macro_unreadable',`Macro "${name}" is not a saved plan. No input was sent.`);
 return data.steps;
}
export function listMacros(dir){try{return fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>f.slice(0,-5)).filter(n=>MACRO_NAME.test(n)).sort();}catch{return [];}}
