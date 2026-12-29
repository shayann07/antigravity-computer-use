import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';import fs from 'node:fs';
import {Runtime} from '../server/runtime.mjs';

const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');

function onPlatform(name,run){
 const platform=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value:name});
 return Promise.resolve().then(run).finally(()=>Object.defineProperty(process,'platform',platform));
}

function runtime(reply){
 const guardian=new EventEmitter();guardian.messages=[];guardian.send=m=>{guardian.messages.push(m);return true;};guardian.request=async()=>({ok:true});
 const calls=[];const driver={epoch:1,info:{pid:9},async call(op,payload){calls.push({op,payload});return {result:reply(op,payload,calls)};}};
 const r=new Runtime({guardian,driver,sessions:{register(){},close(){},async withInput(_o,_t,run){return run();}}});
 r.grant=async()=>({pid:20,started:1,path:'/Applications/Calculator.app',rect:[0,0,800,600]});r.check=()=>{};r.stamp=()=>({__session:'s'});
 return {r,calls,guardian};
}

test('macOS watch samples the window instead of refusing, and maps a region to fractions',()=>onPlatform('darwin',async()=>{
 const still=Buffer.alloc(8,50).toString('base64'),moved=Buffer.from([50,50,50,200,50,50,50,50]).toString('base64');
 const {r,calls,guardian}=runtime((op,_p,all)=>op==='luma'?{grid:all.filter(c=>c.op==='luma').length<3?still:moved,grid_width:4,grid_height:2}:{});
 r.observe=async()=>({observation_id:'o1'});
 r.lastImageSize=new Map([[5,{width:400,height:300}]]);
 const out=await r.watch({hwnd:5,region:[100,75,200,150],timeout_ms:5000,reason:'wait for the result'});
 assert.equal(out.changed,true);assert.equal(out.cells_changed,1);assert.equal(out.observation_id,'o1');
 assert.deepEqual(calls[0].payload.region,[0.25,0.25,0.5,0.5]);
 assert.equal(guardian.messages.filter(m=>m.op==='capture_end').length,1);
}));

test('macOS zoom needs a full image first, like Windows',()=>onPlatform('darwin',async()=>{
 const {r}=runtime(()=>({}));
 assert.throws(()=>Runtime.prototype.zoomFractions.call(r,5,[0,0,10,10]),e=>e.code==='no_image');
 r.lastImageSize=new Map([[5,{width:400,height:300}]]);
 assert.deepEqual(Runtime.prototype.zoomFractions.call(r,5,[200,150,200,150]),[0.5,0.5,0.5,0.5]);
}));

test('macOS burst asks the native host for one contact sheet',()=>onPlatform('darwin',async()=>{
 const {r,calls}=runtime(op=>op==='compose_sheet'?{data:'c2hlZXQ=',width:100,height:50,cells:2,view_only:true}:{data:'aW1n',width:400,height:300,source:[0,0,800,600],capture:'window'});
 const out=await r.burst({hwnd:5,frames:2,interval_ms:50,reason:'check a fade'});
 assert.deepEqual(calls.map(c=>c.op),['screenshot','screenshot','compose_sheet']);
 assert.equal(out.sheet.view_only,true);
 // The macOS fence refuses any op without the session stamp, so the sheet carries it.
 assert.equal(calls.at(-1).payload.__session,'s');
}));

test('the macOS host implements luma, compose_sheet and zoom with the Windows contract',()=>{
 const host=read('../server/native/AxonHost.swift'),ops=read('../server/native/macos/MacOperations.swift'),runtimeSource=read('../server/runtime.mjs');
 assert.match(host,/case "luma": return try macLuma\(a\)/);
 assert.match(host,/case "compose_sheet": return try macComposeSheet\(a\)/);
 assert.match(ops,/func macCapture[\s\S]*?macFractions\(args\["zoom"\]\)[\s\S]*?"zoom": true/);
 // Same luminance weights as FrameSheet.Luma, so thresholds mean the same on both systems.
 assert.match(ops,/\* 77 \+ Int\(pixels\[o \+ 1\]\) \* 150 \+ Int\(pixels\[o \+ 2\]\) \* 29/);
 // OCR positions are in full-window pixels, so a zoomed picture never asks for OCR.
 assert.match(runtimeSource,/needsOcr&&!zoom\?\{ocr:true\}/);
 assert.doesNotMatch(runtimeSource,/available on Windows only for now/);
});

test('macOS timed key bursts are parsed before focus, ledgered, and always released',()=>{
 const host=read('../server/native/AxonHost.swift'),ops=read('../server/native/macos/MacOperations.swift');
 assert.doesNotMatch(host,/burst_unsupported/);
 const opKey=host.slice(host.indexOf('func opKey('));
 // Refusals come before anything is focused, so "no input was sent" is true.
 assert.ok(opKey.indexOf('macParseKeyBurst(chord)')<opKey.indexOf('macBringToFront(a)'));
 const run=host.slice(host.indexOf('func macRunKeyBurst('),host.indexOf('func opKey('));
 // Every key event goes through the ledgered, fenced post(); anything post()
 // cannot release after a Stop is released from the ledger.
 assert.doesNotMatch(run,/\.post\(tap:/);
 assert.match(run,/if !released \|\| failure != nil \{ released = MacInputLedger\.recover\(\) \}/);
 assert.match(run,/macFrontmostPid\(\) != pid/);
 assert.match(run,/min\(15, scheduled - elapsed\(\)\)/,'the hold loop sleeps in short slices');
 // Focus lost at a key event (the fence refuses before sending) is the same
 // interruption as focus lost during a wait, never an unknown outcome.
 assert.match(run,/catch let error as AxonError where error\.code == "focus_changed" \{[^}]*focusLost = true; finished = true/);
 assert.ok(run.indexOf('where error.code == "focus_changed"')<run.indexOf('catch { failure = error }'),'the focus case is caught before the general failure');
 assert.match(run,/if focusLost \{ res\["interrupted"\] = "focus_lost"; res\["keys_released"\] = true \}/);
 // The parser and its refusals run in the CI contract self-test.
 assert.match(ops,/macParseKeyBurst\("w:1200, w\+a:800,none:200"\)/);
 for(const refused of ['esc','cmd','ctrl','option','shift','fn','capslock'])assert.ok(host.includes(`"${refused}"`),refused);
});

test('a macOS burst stopped by Esc still reports held_ms and segment counts',()=>{
 const host=read('../server/native/AxonHost.swift'),driver=read('../server/driver.mjs'),service=read('../server/desktop-service.mjs');
 const run=host.slice(host.indexOf('func macRunKeyBurst('),host.indexOf('func opKey('));
 // Only after every key is released, and only for a Stop, is the partial burst known.
 assert.match(run,/if released, let stop = failure as\? AxonError, stop\.code == "control_stopped" \{/);
 for(const field of ['"sent"','"segments"','"segments_completed"','"held_ms": elapsed()','"interrupted": "stopped"','"keys_released": true'])assert.ok(run.includes(field),field);
 assert.ok(run.indexOf('stop.code == "control_stopped"')<run.indexOf('if let failure = failure { throw failure }'),'the stop is reported before the general rethrow');
 // The reply keeps control_stopped and its details instead of an unknown outcome.
 const loop=host.slice(host.indexOf('func readLoop('));
 assert.match(loop,/let known = cleaned && e\.details != nil/);
 assert.match(loop,/MacFence\.didDispatch && !known \? "input_outcome_unknown" : e\.code/);
 assert.match(loop,/if known, let d = e\.details \{ err\["details"\] = d \}/);
 assert.match(driver,/if\(e\.details&&typeof e\.details==='object'&&!Array\.isArray\(e\.details\)\)error\.details=e\.details;/);
 assert.match(service,/stoppedBurstResult\?\.\(error\);if\(burst\)result\.result=burst;/);
});

test('every long-lived macOS thread drains its temporary objects, so memory does not grow with each request',()=>{
 const host=read('../server/native/AxonHost.swift'),control=read('../server/native/macos/MacControl.swift'),guardian=read('../server/native/macos/MacGuardian.swift');
 // A plain thread has no autorelease pool: 50 snapshots left some 60 MB behind.
 assert.match(host,/while let line = readLine\(strippingNewline: true\) \{ autoreleasepool \{ handleLine\(line\) \} \}/);
 assert.match(guardian,/while let line = readLine\(\) \{\s*autoreleasepool \{/);
 const watch=control.slice(control.indexOf('static var enabled = false, wasActive = false'));
 assert.match(watch,/while true \{\s*autoreleasepool \{/);
 assert.match(control,/while autoreleasepool\(invoking: \{ tick\(h, full: ticks % 7 == 0\) \}\)/);
});

test('the first contact with an app gets more time than the process-wide limit, so its windows are listed',()=>{
 const host=read('../server/native/AxonHost.swift');
 const list=host.slice(host.indexOf('func enumerateWindows('),host.indexOf('for entry in registry.liveEntries()'));
 assert.match(list,/MacFirstContact\.shared\.allow\(axApp, pid: pid\)\s*guard let wins = axAttr\(axApp, kAXWindowsAttribute/);
});

test('look goes on at the edge of the window, and stops only where another app covers it',()=>{
 const host=read('../server/native/AxonHost.swift'),look=host.slice(host.indexOf('func opLook('),host.indexOf('let macHolds = '));
 assert.doesNotMatch(look,/if !frame\.contains\(next\)/);
 assert.match(look,/let next = macLookNext\(at, sx, sy, frame\)/);
 assert.match(look,/waits % 25 == 0, try covered\(next\) \{ res\["stopped"\] = "pointer_left_window"; break \}/);
 const click=host.slice(host.indexOf('func opClick('),host.indexOf('let macMaxStrokeHops'));
 assert.match(click,/AXUIElementSetMessagingTimeout\(el, MacFirstContact\.seconds\)[\s\S]{0,120}AXUIElementPerformAction\(el, "AXPress"/);
});

test('a raised window is waited for until it is on top, and a Where menu that opens late is closed',()=>{
 const ops=read('../server/native/macos/MacOperations.swift');
 const front=ops.slice(ops.indexOf('func macBringToFront('),ops.indexOf('func macRole('));
 assert.match(front,/while Date\(\) < raised,[\s\S]*?macIsBehindAnotherWindow\(macStackRows\(windows\), window: number\) \{ Thread\.sleep/);
 // Waiting never replaces the checks behind it.
 assert.ok(front.indexOf('raised')<front.indexOf('guard macFrontmostPid() == pid'));
 assert.match(ops,/guard let menu else \{ try close\(late: true\); return \[\] \}/);
});

test('the app card says what the agent wants, then where the app is, and no process number',()=>{
 const windows=read('../server/native/Guardian.cs'),mac=read('../server/native/macos/MacAccessPrompt.swift'),guardian=read('../server/native/macos/MacGuardian.swift'),runtime=read('../server/runtime.mjs');
 for(const source of [windows,mac,guardian,runtime])assert.doesNotMatch(source,/\\nPID /);
 assert.match(windows,/request=AppDetail\(file,/);assert.match(guardian,/MacPromptCardView\.appDetail\(path: path,/);
 // The agent writes the task, so its line breaks cannot draw a second Location.
 assert.match(windows,/Regex\.Replace\(task,"\\\\s\+"," "\)/);assert.match(mac,/task\.split\(whereSeparator: \{ \$0\.isWhitespace \}\)/);
 assert.match(runtime,/Task: \$\{String\(purpose\)\.replace\(\/\\s\+\/g,' '\)\}\\r\\n\\r\\nLocation: \$\{w\.path\}/);
});

test('after a Save the folder is never listed, and translated folder names are known',()=>{
 const ops=read('../server/native/macos/MacOperations.swift'),save=ops.slice(ops.indexOf('func macNewSibling('),ops.indexOf('func macWhereItems('));
 // Listing Desktop, Documents or Downloads raises a macOS privacy prompt.
 assert.doesNotMatch(save,/contentsOfDirectory/);
 assert.match(ops,/if macPathKind\(path\) == \.unknown \{\s*return \["dialog_closed": true, "path_verified": true, "file_on_disk": false/);
 assert.match(read('../server/build.mjs'),/<key>CFBundleAllowMixedLocalizations<\/key><true\/>/);
});

test('without a focused app from accessibility, the front process decides who gets keys, never the front window',()=>{
 const ops=read('../server/native/macos/MacOperations.swift');
 const front=ops.slice(ops.indexOf('func macFrontmostPid('),ops.indexOf('func macWindowServerFrontPid('));
 // Terminal in front without a window: the front window is another app's.
 assert.match(front,/return macFrontProcessPid\(\) \?\? 0/);
 assert.match(front,/dlsym\(everywhere, "GetFrontProcess"\)/);
 assert.doesNotMatch(front,/return macWindowServerFrontPid/);
});

test('a macOS chord releases its key without the focus fence, so Cmd+N is not an unknown outcome',()=>{
 const host=read('../server/native/AxonHost.swift');
 const opKey=host.slice(host.indexOf('func opKey('),host.indexOf('func opScroll('));
 // The key-down still passes the full fence; only the release skips it.
 assert.match(opKey,/down\.flags = flags\s+try post\(down\)/);
 assert.match(opKey,/up\.flags = flags\s+try postRelease\(up\)/);
 const release=opKey.slice(opKey.indexOf('func postRelease('));
 assert.match(release,/event\.type == \.keyUp/,'only key-up events take the release path');
 assert.match(release,/MacInputLedger\.record\(event, before: false\)/,'the ledger drops the key once released');
 assert.doesNotMatch(release,/MacFence\.check\(\)/);
});

test('#154: macOS 27.3+ setup and errors point to the settings panes; older macOS keeps the prompt flow',()=>{
 const ops=read('../server/native/macos/MacOperations.swift'),host=read('../server/native/AxonHost.swift'),guardian=read('../server/native/macos/MacGuardian.swift');
 assert.match(ops,/func macSettingsOnlyGrants\(major: Int, minor: Int\) -> Bool \{ major > 27 \|\| \(major == 27 && minor >= 3\) \}/);
 assert.match(ops,/The macOS 27\.3 settings-only switch reads the wrong versions/,'version gate is in the CI self-test');
 const setup=ops.slice(ops.indexOf('func macSetup()'),ops.indexOf('func macContractTest()'));
 const gated=setup.slice(setup.indexOf('if macGrantsAreSettingsOnly {'),setup.indexOf('return\n    }'));
 assert.doesNotMatch(gated,/AXIsProcessTrustedWithOptions|CGRequestScreenCaptureAccess/,'no dead prompts on 27.3+');
 assert.match(gated,/Privacy_ScreenCapture/);
 assert.match(setup.slice(setup.indexOf('return\n    }')),/AXIsProcessTrustedWithOptions\(\[kAXTrustedCheckOptionPrompt/,'older macOS still prompts');
 assert.match(host,/macGrantsAreSettingsOnly \? macSettingsOnlySteps/);
 assert.match(guardian,/macGrantsAreSettingsOnly\s+\? "Control has not started\. " \+ macSettingsOnlySteps/);
});
test('#154: permission messages name the app that started Computer Use, the one macOS checks',()=>{
 const ops=read('../server/native/macos/MacOperations.swift'),host=read('../server/native/AxonHost.swift'),guardian=read('../server/native/macos/MacGuardian.swift');
 const steps=ops.match(/let macSettingsOnlySteps = "([^\n]+)"\n/)[1];
 assert.match(steps,/app that started Computer Use/);assert.match(steps,/AxonHost/,'the confirmed setup allowed both');
 for(const pane of ['Screen & System Audio Recording','Input Monitoring','System & App Protection Override'])assert.ok(steps.includes(pane),pane);
 assert.match(steps,/quit that app completely and open it again/);
 const trust=host.slice(host.indexOf('func requireTrust()'),host.indexOf('func opListApps('));
 assert.doesNotMatch(trust,/Claude Code|Axon does not have/);
 assert.equal(trust.match(/app that started Computer Use/g).length,2,'the message and the older macOS steps');
 const watchdog=guardian.slice(guardian.indexOf('func ensureWatchdog()'),guardian.indexOf('func writeState()'));
 assert.equal(watchdog.match(/app that started Computer Use/g).length,2,'before a task and during one');
 assert.match(ops,/throw AxonError\("mac_permissions_required", "Screen Recording permission[^"]*app that started Computer Use/);
 for(const file of ['../skills/computer-use/references/recovery.md','../skills/computer-use/references/platform-and-sidecar.md','../server/recovery-guide.mjs','../docs/MACOS.md','../install.sh'])
  assert.match(read(file),/app that started\s+Computer Use|app that starts\s+Computer Use/,file);
});
test('the macOS access card hands the keyboard back to the app that had it',()=>{
 const card=read('../server/native/macos/MacAccessPrompt.swift');
 const show=card.slice(card.indexOf("let front = macFrontmostPid()"));
 assert.ok(show.indexOf('let previous')<show.indexOf('NSApp.activate()'),'remembered before the card takes activation');
 assert.match(show,/panel\.orderOut\(nil\); onPanel\(nil\)[\s\S]*?macYieldActivation\(to: previous\)\s+NSApp\.deactivate\(\)/);
 const yieldFn=card.slice(card.indexOf('func macYieldActivation('),card.indexOf('enum MacAccessPrompt'));
 assert.match(yieldFn,/NSApp\.yieldActivation\(to: previous\)/);
 assert.match(yieldFn,/previous\.activate\(from: NSRunningApplication\.current, options: \[\]\)/);
 assert.match(yieldFn,/previous\.processIdentifier != getpid\(\)/,'never hands it to itself');
});
test('#161: only a full-display MenuBarAgent layer from /System is skipped by the macOS occlusion check',()=>{
 const ops=read('../server/native/macos/MacOperations.swift');
 const rule=ops.slice(ops.indexOf('func macIsPassThroughOverlay('),ops.indexOf('func macIsOwnChrome('));
 assert.match(rule,/ownerName == "MenuBarAgent", let ownerPath, ownerPath\.hasPrefix\("\/System\/"\), layer > 0/);
 assert.match(rule,/bounds\.contains\(\$0\)/,'it must span a whole display');
 const verdict=ops.slice(ops.indexOf('func macTopWindowVerdict('),ops.indexOf('func macBringToFront('));
 assert.match(verdict,/row\.own \|\| row\.passThrough \|\|/);
 assert.match(ops,/rows\.first\(where: \{ !\$0\.own && !\$0\.passThrough &&/,'the popover exception ignores it too');
 // The contract self-test runs on every Mac CI job.
 assert.match(ops,/The MenuBarAgent overlay rule passes the wrong windows/);
});
test('a macOS window handle is retired only when the window is proven gone, not when its app is busy',()=>{
 const host=read('../server/native/AxonHost.swift');
 const gone=host.slice(host.indexOf('func axWindowGone('),host.indexOf('// The element under a screen point'));
 assert.match(gone,/if err == \.success \{ return false \}/);
 assert.match(gone,/if err == \.invalidUIElement \{ return true \}/);
 assert.match(gone,/kill\(pid, 0\) != 0 && errno == ESRCH/,'otherwise only a dead app proves it');
 const registry=host.slice(host.indexOf('final class WindowRegistry'),host.indexOf('let registry = WindowRegistry()'));
 assert.doesNotMatch(registry,/axAlive\(/,'a slow liveness read must not retire a handle');
 assert.equal(registry.match(/axWindowGone\(e\.el, pid: e\.pid\)/g)?.length,3);
});
test('macOS window listing finds an app launched after the worker first read NSWorkspace',()=>{
 const host=read('../server/native/AxonHost.swift');
 const list=host.slice(host.indexOf('func enumerateWindows()'),host.indexOf('// MARK: - Session state'));
 // runningApplications read off the main thread can lag a launch; the window
 // server's owners are always current, so they are added as fresh app records.
 assert.match(list,/CGWindowListCopyWindowInfo\(\[\.optionAll, \.excludeDesktopElements\], kCGNullWindowID\)/,'minimised windows count too');
 assert.match(list,/kCGWindowLayer as String\] as\? Int\) == 0/,'only normal windows name an app');
 assert.match(list,/NSRunningApplication\(processIdentifier: pid_t\(owner\)\)/);
 assert.ok(list.indexOf('CGWindowListCopyWindowInfo')<list.indexOf('for app in apps {'),'the window-server owners join before the walk');
 assert.match(list,/guard app\.activationPolicy == \.regular/,'helpers and agents stay out');
});
test('macOS warms Vision once per worker during the first snapshot, and OCR waits for it',()=>{
 const host=read('../server/native/AxonHost.swift'),ops=read('../server/native/macos/MacOperations.swift');
 const snap=host.slice(host.indexOf('func opSnapshot('),host.indexOf('macEnableWebAccessibility(pid)',host.indexOf('func opSnapshot(')));
 assert.match(snap,/MacOcrWarmup\.start\(\)/,'started before the accessibility walk');
 const warm=ops.slice(ops.indexOf('enum MacOcrWarmup'),ops.indexOf('func macRecognizeText('));
 assert.match(warm,/if started \{ return \}/,'once per process');
 assert.match(warm,/DispatchQueue\.global\(qos: \.utility\)\.async/,'never on the request thread');
 assert.match(warm,/macTextRequest\(\)/,'the warm-up loads the same models the OCR uses');
 const ocr=ops.slice(ops.indexOf('func macRecognizeText('),ops.indexOf('func macFileDialog('));
 assert.ok(ocr.indexOf('MacOcrWarmup.wait()')>=0&&ocr.indexOf('MacOcrWarmup.wait()')<ocr.indexOf('handler.perform'),'OCR waits instead of loading the models a second time');
 assert.match(ocr,/let req = macTextRequest\(\)/);
 // Settings unchanged, so the text read stays the same.
 assert.match(ops,/req\.recognitionLevel = \.fast\s+req\.usesLanguageCorrection = true/);
});
test('a macOS key burst requests each frame on schedule without waiting for the previous capture',()=>{
 const host=read('../server/native/AxonHost.swift'),ops=read('../server/native/macos/MacOperations.swift');
 const rec=host.slice(host.indexOf('final class MacBurstRecorder'),host.indexOf('func macRunKeyBurst('));
 // A capture that takes longer than the spacing used to push every later
 // frame back and drop the last ones; now it only delays its own picture.
 assert.doesNotMatch(rec,/macCaptureFiltered\(/,'no blocking capture inside the schedule loop');
 // A crop or HUD inset is cut from a sharper capture; otherwise the cell width.
 assert.match(rec,/macCaptureFilteredAsync\(filter, rect: rect, pixelWidth: cutting \? max\(width, 1600\) : width\)/);
 assert.match(rec,/pending\.enter\(\)/);assert.match(rec,/pending\.leave\(\)/);
 assert.match(rec,/pending\.wait\(timeout:/,'in-flight pictures are collected before the sheet is made');
 assert.match(rec,/sorted \{ \$0\.0 < \$1\.0 \}/,'frames keep their scheduled order');
 // Still scheduled from the burst start.
 // Still scheduled from the burst start (or at the chosen moments).
 assert.match(rec,/let due = macFrameDue\(i, count: count, totalMs: totalMs, at: at\)/);
 assert.match(host,/func macFrameDue[\s\S]*?totalMs \* \(i \+ 1\) \/ count/);
 const asyncCapture=ops.slice(ops.indexOf('func macCaptureFilteredAsync('),ops.indexOf('func macWindowImage('));
 assert.match(asyncCapture,/SCScreenshotManager\.captureImage\(contentFilter: filter, configuration: macCaptureConfiguration\(/);
 assert.match(ops,/func macCaptureFiltered\([\s\S]*?let configuration = macCaptureConfiguration\(/,'one size rule for both');
});
test('macOS burst keys carry no modifiers, even when the HID state still has Cmd from an earlier chord',()=>{
 const host=read('../server/native/AxonHost.swift');
 const run=host.slice(host.indexOf('func macRunKeyBurst('),host.indexOf('func opKey('));
 // A .hidSystemState event starts with that source's flags; after Cmd+N they
 // can still say Cmd, which made "s" a Cmd+S and "x" a Cmd+X.
 assert.match(run,/func burstKey\(_ key: CGKeyCode, _ down: Bool\) -> CGEvent\? \{[\s\S]*?event\?\.flags = \[\][\s\S]*?\}/);
 assert.doesNotMatch(run,/post\(CGEvent\(keyboardEventSource:/,'every burst event goes through burstKey');
 // press, release between segments, final release, release before then, and a first/then tap's press and release.
 assert.equal(run.match(/try post\(burstKey\(key, /g)?.length,5,'press, release between segments, final release, release before then, tap press');
 // Esc can move focus before its own key-up; a refused release was reported
 // as a tap that was never sent.
 assert.match(run,/do \{ try postRelease\(burstKey\(key, false\)\) \}/,'the tap key-up does not depend on focus');
});

test('#223: every indexed physical action on macOS aims at the part of a control that shows',()=>{
 const ops=read('../server/native/macos/MacOperations.swift');
 const part=(from,to)=>{const a=ops.indexOf(from);assert(a>=0,from);return ops.slice(a,ops.indexOf(to,a+from.length));};
 const scroll=part('func macScroll(','\nfunc ');
 assert.match(scroll,/macVisibleCentre\(element\)/);assert.doesNotMatch(scroll,/r\[2\]\/2/);
 assert.match(ops,/guard let pt = macVisibleCentre\(target\) else \{/);
});
