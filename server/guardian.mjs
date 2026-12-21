import {spawn} from 'node:child_process';
import {lfLines} from './lf-lines.mjs';
import {EventEmitter} from 'node:events';
import {ensureHost} from './build.mjs';
import path from 'node:path';

export class Guardian extends EventEmitter {
  constructor(env,{spawnProcess=spawn,host=ensureHost,bootTimeout=10000,firstBootTimeout=bootTimeout*3,shutdownGrace=3000,killTimeout=3000,healthIntervalMs=0,healthTimeoutMs=10000,healthMisses=2,healthOp=process.platform==='win32'?'visual_status':'attach',now=()=>performance.now()}={}) { super(); this.env=env; this.spawnProcess=spawnProcess;this.host=host;this.bootTimeout=bootTimeout;this.firstBootTimeout=firstBootTimeout;this.shutdownGrace=shutdownGrace;this.killTimeout=killTimeout;this.healthIntervalMs=healthIntervalMs;this.healthTimeoutMs=healthTimeoutMs;this.healthMisses=healthMisses;this.healthOp=healthOp;this.now=now; this.pending=new Map(); this.seq=0; this.state='idle'; }
  async start() {
    if(this.starting)return this.starting;
    if(this.closing||this.cleanupFailed||this.pipeFailed||this.proc&&!this.initialized)throw Object.assign(Error('Previous local controls have not exited. Inspect diagnostics before starting another.'),{code:'guardian_cleanup_unconfirmed'});
    if(this.proc&&this.initialized) return;
    this.starting=this.boot();
    try{await this.starting;}finally{this.starting=null;}
  }
  async boot() {
    this.expectedIdleExit=false;
    // The first start of a controller's controls can be slow once (a cold
    // start, or antivirus reading a newly installed helper): a fresh install
    // timed out at 10 s and the second ready worked (#195). Later starts keep
    // the normal limit.
    const bootLimit=this.everInitialized?this.bootTimeout:this.firstBootTimeout;
    this.everStarted=true;
    const {exe}=this.host();
    const proc=this.spawnProcess(exe,['--guardian'],{windowsHide:true,env:{...process.env,...this.env,AGCU_GUARDIAN:'1'},stdio:['pipe','pipe','pipe']});this.proc=proc;this.initialized=false;
    this.stderr='';proc.stderr.on('data',d=>{if(this.proc===proc)this.stderr=(this.stderr+d).slice(-2048);});
    proc.stdin.on('error',()=>{
      if(this.proc!==proc||this.closing||this.expectedIdleExit||this.pipeFailed)return;
      this.pipeFailed=true;
      // A pipe that breaks before the controls were ever ready is a failed
      // start, not an unconfirmed Stop: nothing was shown or released yet.
      // The broken process stays unusable here (state stopped until it
      // closes), but the controller is told it is a failed start.
      this.state='stopped';
      if(!this.initialized)try{this.emit('state','idle','guardian_start_failed');}catch{}
      // A successful write only queues bytes; an asynchronous pipe error can
      // still mean Stop or another request was never delivered to the guardian.
      // Invalidate control immediately instead of waiting for request timeouts.
      if(this.initialized)try{this.emit('state','stopped','guardian_unresponsive');}catch{}
      for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Object.assign(Error('Local controls pipe failed; delivery and Stop are unconfirmed. Inspect status and do not replay.'),{code:'guardian_write_failed'}));}this.pending.clear();
      if(!this.initialized){clearTimeout(this.bootTimer);this.bootReject(failure('guardian_start_failed','Local controls pipe failed during startup. Inspect diagnostics before retrying.'));try{proc.kill();}catch{}}
    });
    const failure=(code,message)=>Object.assign(Error(message),{code});
    const boot=new Promise((resolve,reject)=>{
      this.ready=resolve;this.bootReject=reject;
      this.bootTimer=setTimeout(()=>{reject(failure('guardian_start_timeout','Local controls did not become ready. Use diagnostics; do not repeat startup.'));proc.kill();},bootLimit);
    });
    lfLines(proc.stdout).on('line',line=>{
      if(this.proc!==proc||this.pipeFailed)return;
      let m;try{m=JSON.parse(line);}catch{return;}
      // Any line from the process proves it is alive: the health count restarts.
      this.healthAlive?.(proc);
      if(m.ev==='ready'){clearTimeout(this.bootTimer);this.initialized=true;this.everInitialized=true;this.watchHealth(proc);this.stopHotkey=typeof m.stop_hotkey==='string'?m.stop_hotkey.slice(0,40):'Ctrl+Alt+F12';this.pid=m.pid;this.capabilities={clear_stop:m.clear_stop===true,session_reason:m.session_reason===true,remembered_approvals:m.remembered_approvals===true,access_tiers:m.access_tiers===true};this.ready();}
      if(m.ev==='error'){clearTimeout(this.bootTimer);this.bootReject(Object.assign(failure(['desktop_context_unavailable','input_lease_held','input_lease_unavailable','stop_hotkey_unavailable','input_monitoring_unavailable'].includes(m.code)?m.code:/^Ctrl\+Alt\+F12 is unavailable/.test(String(m.message))?'stop_hotkey_unavailable':/^Physical-input monitoring/.test(String(m.message))?'input_monitoring_unavailable':'guardian_start_failed',typeof m.message==='string'?m.message.slice(0,300):m.message),{native_code:typeof m.code==='string'?m.code.slice(0,64):null}));proc.kill();}
      if(m.ev==='state'){this.state=m.state;this.customCursor=m.custom_cursor;this.emit('state',m.state,m.reason);}
      if(m.ev==='human_resume'||m.ev==='host_resume')this.emit('resume',m.state,m.ev);
      if(m.ev==='human_end'&&m.state==='stopped')this.emit('human_end');
      if(m.ev==='settings'){this.takeoverMode=m.takeover_mode;this.emit('settings',m);}
      const p=this.pending.get(m.id);if(p){this.pending.delete(m.id);clearTimeout(p.timer);p.resolve(m);}
    });
    proc.on('close',(code,signal)=>{
      if(this.proc!==proc)return;
      clearInterval(this.healthTimer);this.healthTimer=null;
      // Controls that never reported ready never showed a bar, held a hotkey
      // or released input to the agent, so their failed start is not a Stop.
      // Read before initialized is reset below.
      const neverReady=!this.initialized&&!this.expectedIdleExit;
      clearTimeout(this.bootTimer);this.lastExit={code,signal,...(this.unresponsiveKilled?.pid===proc.pid?{unresponsive:true}:{})};this.bootReject(failure('guardian_exited','Local controls exited before readiness. Run diagnostics; restarting cannot clear Stop.'));this.initialized=false;
      this.proc=null;this.cleanupFailed=false;this.pipeFailed=false;this.state=this.expectedIdleExit||neverReady?'idle':'stopped';this.emit('state',this.state,this.expectedIdleExit?'normal_shutdown':neverReady?'guardian_start_failed':'guardian_exited');
      for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Permission UI closed'));}this.pending.clear();
    });
    proc.on('error',e=>{if(this.proc!==proc)return;clearTimeout(this.bootTimer);this.bootReject(failure('guardian_spawn_failed',e.message));});
    await boot;
  }
  // Native controls that hang without exiting (seen with SIGSTOP) wedged the
  // controller for good: Stop and End time out as unconfirmed, ready and
  // shutdown refuse, and close() sends a SIGTERM a stopped process never gets.
  // While no request is pending, ask the original process for a reply that
  // changes nothing; after consecutive misses, kill that process (by its own
  // handle) so the tested exit path takes over. A pending request is never
  // pinged over: the access prompt blocks the controls for up to 90 s.
  // The check must be answered and change nothing: the Mac helper answers
  // attach; the Windows controls answer visual_status from their UI thread
  // (attach is silent there), so a frozen UI counts as hung too.
  watchHealth(proc){
    clearInterval(this.healthTimer);this.healthTimer=null;
    if(!(this.healthIntervalMs>0))return;
    let misses=0,waiting=false,last=this.now();
    this.healthAlive=from=>{if(from===proc)misses=0;};
    // A request that became pending after the check was sent (an access
    // prompt opened meanwhile) explains the silence: not a miss.
    const busy=()=>[...this.pending.values()].some(p=>!p.health);
    const miss=()=>{
      waiting=false;if(busy())return;misses++;
      if(misses<this.healthMisses||this.proc!==proc)return;
      clearInterval(this.healthTimer);this.healthTimer=null;
      this.unresponsiveKilled={pid:proc.pid,misses};
      try{process.stderr.write(`Local controls (pid ${proc.pid}) did not answer ${misses} checks; ending them so recovery can run.\n`);}catch{}
      try{proc.kill('SIGKILL');}catch{}
    };
    const tick=()=>{
      const now=this.now(),late=now-last>this.healthIntervalMs*2;last=now;
      if(this.proc!==proc){clearInterval(this.healthTimer);this.healthTimer=null;return;}
      // A late tick follows sleep or a stalled event loop; the process may be fine.
      if(late){misses=0;return;}
      if(waiting||this.closing||this.starting||!this.initialized||this.pending.size)return;
      const id=++this.seq;waiting=true;
      const timer=setTimeout(()=>{if(this.pending.get(id)?.health){this.pending.delete(id);miss();}},this.healthTimeoutMs);
      timer.unref?.();
      this.pending.set(id,{health:true,timer,resolve:()=>{waiting=false;misses=0;},reject:()=>{waiting=false;}});
      if(this.send({op:this.healthOp,id})===false){clearTimeout(timer);this.pending.delete(id);miss();}
    };
    this.healthTimer=setInterval(tick,this.healthIntervalMs);this.healthTimer.unref?.();
  }
  send(m){if(!this.pipeFailed&&this.proc&&!this.proc.killed&&!this.proc.stdin.destroyed){this.proc.stdin.write(JSON.stringify(m)+'\n');return true;}return false;}
  async request(m,{timeoutMs,existingProcess}={}){
    if(existingProcess){
      if(this.proc!==existingProcess||!this.initialized||this.pipeFailed||this.closing)throw Object.assign(Error('The original native controls are not available; Stop remains unconfirmed.'),{code:'guardian_stop_unconfirmed'});
    }else await this.start();
    const id=++this.seq;
    return new Promise((resolve,reject)=>{
      const defaultTimeout=m.op==='prompt'?95000:10000;
      const timeout=Number.isFinite(timeoutMs)&&timeoutMs>0?Math.min(defaultTimeout,Math.max(100,Math.floor(timeoutMs))):defaultTimeout;
      const requestStop=()=>{
        try{this.send({op:'stop'});}catch{}
        // Do not leave the JS controller active when a broken pipe or missing
        // acknowledgement makes native Stop delivery uncertain. The Runtime
        // invalidates frames and aborts its driver on this stopped event.
        this.state='stopped';try{this.emit('state','stopped','guardian_unresponsive');}catch{}
      };
      const timer=setTimeout(()=>{this.pending.delete(id);requestStop();reject(Object.assign(new Error('Local controls did not answer; Stop was attempted but is unconfirmed. Inspect status and do not replay.'),{code:'guardian_request_timeout'}));},timeout);
      this.pending.set(id,{resolve,reject,timer});
      try{if(this.send({...m,id})===false)throw Error('guardian pipe unavailable');}
      catch{clearTimeout(timer);this.pending.delete(id);requestStop();reject(Object.assign(new Error('Delivery to local controls is unconfirmed; Stop was attempted but is unconfirmed. Inspect status and do not replay.'),{code:'guardian_write_failed'}));}
    });
  }
  async prompt(m){return this.request({op:'prompt',...m});}
  get requiresStopAcknowledgement(){
    if(!this.proc&&!this.starting&&!this.cleanupFailed&&!this.pipeFailed&&this.expectedIdleExit&&this.lastExit?.code===0&&this.lastExit.signal==null)return false;
    return !!(this.everStarted||this.proc||this.starting||this.cleanupFailed||this.pipeFailed);
  }
  async stopAcknowledged(nonce,{timeoutMs=5000}={}){
    if(typeof nonce!=='string'||nonce.length!==32||!/^[a-f0-9]{32}$/.test(nonce))throw Error('Invalid internal Stop nonce');
    const proc=this.proc;
    if(!proc||!this.initialized||this.pipeFailed||this.cleanupFailed||this.closing)throw Object.assign(Error('No original native controls can acknowledge Stop. No replacement was started.'),{code:'guardian_stop_unconfirmed'});
    const reply=await this.request({op:'stop',stop_nonce:nonce},{timeoutMs,existingProcess:proc});
    if(this.proc!==proc||this.pipeFailed||!this.initialized||reply.stop_nonce!==nonce||reply.state!=='stopped'||reply.guardian_pid!==proc.pid||reply.guard_file!==path.basename(this.env.AGCU_GUARD_FILE||'')||reply.workers_stopped!==true||reply.input_cleanup_confirmed!==true)
      throw Object.assign(Error('Native Stop acknowledgement did not match this request, process and cleanup context.'),{code:'guardian_stop_unconfirmed'});
    return reply;
  }
  async endAcknowledged(nonce,{timeoutMs=5000,restore_windows}={}){
    if(typeof nonce!=='string'||nonce.length!==32||!/^[a-f0-9]{32}$/.test(nonce))throw Error('Invalid internal End nonce');
    const proc=this.proc;
    const unconfirmed=()=>Object.assign(Error('Native End cleanup was not confirmed by the original controls process.'),{code:'guardian_end_unconfirmed'});
    if(!proc||!this.initialized||this.pipeFailed||this.cleanupFailed||this.closing)throw unconfirmed();
    const reply=await this.request({op:'end',end_nonce:nonce,...(Array.isArray(restore_windows)?{restore_windows}:{})},{timeoutMs,existingProcess:proc});
    if(this.proc!==proc||this.pipeFailed||!this.initialized||reply.end_nonce!==nonce||!['idle','paused','stopped'].includes(reply.state)||reply.guardian_pid!==proc.pid||reply.guard_file!==path.basename(this.env.AGCU_GUARD_FILE||'')||reply.workers_stopped!==true||reply.input_cleanup_confirmed!==true||reply.controls_visible!==false)throw unconfirmed();
    return reply;
  }
  async close({normal=false}={}){
    if(this.closing)return this.closing;
    const proc=this.proc;if(!proc)return;
    this.expectedIdleExit=normal;
    this.closing=new Promise((resolve,reject)=>{
      let grace,deadline;
      const done=()=>{clearTimeout(grace);clearTimeout(deadline);resolve();};
      proc.once('close',done);
      grace=setTimeout(()=>{
        deadline=setTimeout(()=>{proc.removeListener('close',done);this.cleanupFailed=true;reject(Object.assign(Error('Local controls did not confirm exit. Keep the controller for recovery.'),{code:'guardian_cleanup_unconfirmed'}));},this.killTimeout);
        try{proc.kill();}catch{}
      },this.shutdownGrace);
      try{this.send({op:'shutdown'});proc.stdin.end();}catch{}
    });
    try{await this.closing;}finally{this.closing=null;}
  }
}
