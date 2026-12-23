// Compiles the Computer Use host from the C# source in this repo using the csc.exe
// that ships with the Windows .NET Framework. No SDK, no toolchain, no npm
// native addon, no download.
//
// The build is content-addressed: the compiled exe is stamped with a hash of
// its source and the reference set, so it rebuilds only when something actually
// changed and is a no-op on every later start.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { macToolProbe, publishMacBundle, macSDKFlags, macHudIconFiles, copyMacHudIcons, macCompilerLease, waitForMacCompilerWinner, macSigning, macSignArguments, macSigningLeaf } from './macos-build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIN_SOURCES = [
  path.join(HERE, 'native', 'AxonHost.cs'),
  path.join(HERE, 'native', 'Presence.cs'),
  path.join(HERE, 'native', 'Overlay.cs'),
  path.join(HERE, 'native', 'Guardian.cs'),
  path.join(HERE, 'native', 'GuardCleanup.cs'),
  path.join(HERE, 'native', 'ControlContract.cs'),
  path.join(HERE, 'native', 'DesktopVisuals.cs'),
  path.join(HERE, 'native', 'Glow.cs'),
  path.join(HERE, 'native', 'LiquidGlassPackageClient.cs'),
  path.join(HERE, 'native', 'CursorSafety.cs'),
  path.join(HERE, 'native', 'TakeoverPolicy.cs'),
  path.join(HERE, 'native', 'CursorMotion.cs'),
  path.join(HERE, 'native', 'InputLedger.cs'),
  path.join(HERE, 'native', 'AtomicFile.cs'),
  path.join(HERE, 'native', 'SnapshotText.cs'),
  path.join(HERE, 'native', 'KeyboardTargetPolicy.cs'),
  path.join(HERE, 'native', 'KeyBurstPolicy.cs'),
  path.join(HERE, 'native', 'VirtualPad.cs'),
  path.join(HERE, 'native', 'HumanRecording.cs'),
  path.join(HERE, 'native', 'HoldPolicy.cs'),
  path.join(HERE, 'native', 'LookPolicy.cs'),
  path.join(HERE, 'native', 'ReflexPolicy.cs'),
  path.join(HERE, 'native', 'AudioListen.cs'),
  path.join(HERE, 'native', 'BurstVideo.cs'),
    path.join(HERE, 'native', 'BurstPacing.cs'),
  path.join(HERE, 'native', 'WindowFrames.cs'),
  path.join(HERE, 'native', 'DesktopContext.cs'),
  path.join(HERE, 'native', 'WindowGeometry.cs'),
  path.join(HERE, 'native', 'CallerGate.cs'),
  path.join(HERE, 'native', 'ApprovalMemory.cs'),
  path.join(HERE, 'native', 'BarBody.cs'),
  path.join(HERE, 'native', 'FrameSheet.cs'),
  path.join(HERE, 'native', 'WindowsOcr.cs'),
  path.join(HERE, 'native', 'AssemblyInfo.cs'),
];
const MAC_SOURCES = [path.join(HERE, 'native', 'AxonHost.swift'), ...['PrivateStorage.swift','MacControl.swift','MacDesign.swift','MacAccessPrompt.swift','MacGlow.swift','MacGuardian.swift','MacBar.swift','MacVisuals.swift','MacPhosphorIcons.swift','MacOperations.swift','MacCallerGate.swift'].map(name=>path.join(HERE,'native','macos',name))];

export const SOURCES = process.platform === 'darwin' ? MAC_SOURCES : WIN_SOURCES;
export const SOURCE = SOURCES[0];

export function dataDir() {
  // The compiled host lives in plugin data, not in the plugin directory, so it
  // survives plugin updates and never lands inside a git checkout.
  const fromEnv = process.env.CU_PLUGIN_DATA || process.env.CLAUDE_PLUGIN_DATA;
  if (fromEnv && fromEnv.trim() && !fromEnv.includes('${')) return fromEnv.trim();
  return process.env.AGCU_DATA_DIR || path.join(HERE, '..', '.localdata');
}

export function binDir() {
  return path.join(dataDir(), 'bin');
}

// The binary is named after a hash of its own source and reference set. Two
// Claude Code sessions starting at once therefore agree on the filename without
// coordinating, and a rebuild after an edit writes a new file rather than
// overwriting one another session may be executing.
function exeFor(stamp) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  return path.join(binDir(), `AxonHost-${stamp.slice(0, 16)}${ext}`);
}

// Swift ships with the Xcode Command Line Tools, which `xcode-select --install`
// provides on any Mac.
function findSwiftc() {
  for (const c of ['/usr/bin/swiftc', '/usr/local/bin/swiftc']) if (fs.existsSync(c)) return c;
  try {
    const r = spawnSync('xcrun', ['-f', 'swiftc'], { encoding: 'utf8', timeout: 30000 });
    if(r.error?.code==='ETIMEDOUT')return macToolProbe(r,'compiler');
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch(error) { if(error.code==='macos_toolchain_probe_timeout')throw error; /* xcrun absent */ }
  return null;
}

function findCsc() {
  const win = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

// The in-box pieces Windows OCR compiles against: the system's per-namespace
// WinRT metadata, the Rect projection and the System.Runtime facade. Null when
// any is missing.
export function windowsOcrReferences() {
  const win = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const metadata = ['Foundation', 'Media', 'Graphics', 'Storage', 'Globalization'].map((n) => path.join(win, 'System32', 'WinMetadata', 'Windows.' + n + '.winmd'));
  const bridge = path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'System.Runtime.WindowsRuntime.dll');
  const runtime = findGacAssembly('System.Runtime');
  const all = [...metadata, bridge, runtime];
  return all.every((p) => p && fs.existsSync(p)) ? all : null;
}

// UIAutomation and WindowsBase live only in the GAC on a stock Windows box -
// there is no Reference Assemblies folder unless a dev SDK is installed - so
// resolve them by walking the versioned GAC directories.
function findGacAssembly(name) {
  const win = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const roots = [
    path.join(win, 'Microsoft.NET', 'assembly', 'GAC_MSIL', name),
    path.join(win, 'assembly', 'GAC_MSIL', name),
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let versions;
    try { versions = fs.readdirSync(root); } catch { continue; }
    // Prefer v4.x, and the highest version string among those.
    versions.sort().reverse();
    const preferred = versions.filter((v) => v.startsWith('v4.')).concat(versions);
    for (const v of preferred) {
      const dll = path.join(root, v, name + '.dll');
      if (fs.existsSync(dll)) return dll;
    }
  }
  return null;
}

// Without this, csc embeds a manifest naming the program "MyApplication.app".
// asInvoker: neither program ever asks for more rights than the caller has.
export function windowsManifest(name, description) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.0" name="antigravity-computer-use.${name}" type="win32"/>
  <description>${description}</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v2">
    <security>
      <requestedPrivileges xmlns="urn:schemas-microsoft-com:asm.v3">
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>
`;
}
const HOST_MANIFEST = windowsManifest('AxonHost', 'antigravity-computer-use native desktop control host');

function computeStamp(csc, refs, sources = SOURCES) {
  const h = createHash('sha256');
  for (const f of sources) h.update(fs.readFileSync(f));
  h.update('\0' + csc);
  for (const r of refs) h.update('\0' + r);
  h.update('\0' + HOST_MANIFEST);
  h.update('\0v2');
  return h.digest('hex');
}

export class BuildError extends Error {
  constructor(message, hint) {
    super(message);
    this.code = 'build_failed';
    this.hint = hint;
  }
}

export function ensureHost({ force = false, log = () => {} } = {}) {
  if (process.platform === 'darwin') return ensureMacHost({ force, log });
  if (process.platform !== 'win32') throw new BuildError('Native desktop control requires Windows or macOS.', 'Linux has no qualified native adapter.');
  const prebuilt = path.join(HERE, '..', 'bin', 'AxonHost.exe');
  if (!force && !SOURCES.some(f => fs.existsSync(f))) {
    // Once this process rebuilt the host, it keeps using that copy even if
    // antivirus later restores the prebuilt one, so the guardian and the
    // input worker never run two different host builds side by side. The
    // next start prefers the prebuilt host again.
    if (rebuiltHost && hostReadable(rebuiltHost.exe)) return rebuiltHost;
    if (hostReadable(prebuilt)) return { exe: prebuilt, rebuilt: false };
    // An installed copy whose prebuilt host is gone or unreadable (antivirus
    // quarantine) rebuilds it from the source shipped beside it, with the
    // system's own compiler. That source was checked against the release
    // manifest when it was installed.
    const shipped = bundledHostSources();
    if (shipped) {
      log('the prebuilt host is missing or unreadable; building it from the shipped source');
      // A host built elsewhere cannot find the release's LiquidGlass helper
      // beside its own folder; it reads this instead. Children inherit it.
      process.env.AGCU_LIQUIDGLASS_DIR = path.join(HERE, '..', 'liquidglass');
      return rebuiltHost = compileWindowsHost({ sources: shipped, force: false, log });
    }
  }
  return compileWindowsHost({ sources: SOURCES, force, log });
}
let rebuiltHost = null;

// The folder of an installed copy that holds the host's C# source.
export const HOST_SOURCE_FOLDER = 'native-src';
export const WINDOWS_HOST_SOURCE_NAMES = WIN_SOURCES.map((f) => path.basename(f));

// True when the file exists and its first bytes can be read. Antivirus can
// delete a file or leave it in place with every read refused.
export function hostReadable(file) {
  let fd = null;
  try { fd = fs.openSync(file, 'r'); return fs.readSync(fd, Buffer.alloc(2), 0, 2, 0) === 2; }
  catch { return false; }
  finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
}

// True when a sealed Windows payload may lack its prebuilt host: the host is
// listed, every host source file is sealed beside it, and the host file is
// missing or unreadable (antivirus). `files` is the manifest's name list.
export function hostRebuildable(folder, files, platform = process.platform) {
  return hostSourcesSealed(files, platform) && !hostReadable(path.join(folder, 'bin', 'AxonHost.exe'));
}

// True when a Windows manifest lists the host and every host source file.
export function hostSourcesSealed(files, platform = process.platform) {
  const names = Array.isArray(files) ? files : Object.keys(files || {});
  return platform === 'win32' && names.includes('bin/AxonHost.exe') &&
    WINDOWS_HOST_SOURCE_NAMES.every((name) => names.includes(HOST_SOURCE_FOLDER + '/' + name));
}

function bundledHostSources(root = path.join(HERE, '..')) {
  const files = WINDOWS_HOST_SOURCE_NAMES.map((name) => path.join(root, HOST_SOURCE_FOLDER, name));
  return files.every((f) => fs.existsSync(f)) ? files : null;
}

// Compiles the Windows host from the given C# files into binDir() (or `dir`),
// named after a hash of those files, the compiler and its references.
export function compileWindowsHost({ sources, force = false, log = () => {}, dir = binDir() }) {
  const csc = findCsc();
  if (!csc) {
    throw new BuildError(
      'Could not find the in-box C# compiler (csc.exe) under %WINDIR%\\Microsoft.NET.',
      'Computer Use needs the .NET Framework 4.x runtime, which is part of Windows. On a stripped image, enable it in Windows Features.'
    );
  }

  const needed = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'];
  const refs = [];
  const missing = [];
  for (const n of needed) {
    const p = findGacAssembly(n);
    if (p) refs.push(p);
    else missing.push(n);
  }
  if (missing.length) {
    throw new BuildError(
      'Missing .NET Framework assemblies in the GAC: ' + missing.join(', ') + '.',
      'These ship with the .NET Framework. Enable ".NET Framework 4.x Advanced Services" in Windows Features.'
    );
  }

  // Windows OCR uses only the system's own WinRT metadata. Where any piece is
  // missing (a stripped image), the host still builds, without OCR.
  const ocrRefs = windowsOcrReferences();
  if (ocrRefs) refs.push(...ocrRefs);
  const stamp = computeStamp(csc, refs, sources);
  const exe = path.join(dir, path.basename(exeFor(stamp)));

  if (!force && hostReadable(exe)) {
    log('host up to date');
    return { exe, rebuilt: false, csc };
  }

  fs.mkdirSync(dir, { recursive: true });
  log('compiling host with ' + csc);

  // Compile to a process-unique name first. Two sessions racing here each build
  // their own file and then try to claim the shared name, so neither can ever
  // write into a binary the other is executing.
  const temp = path.join(dir, `.build-${process.pid}-${Date.now()}.exe`);
  const manifest = temp + '.manifest';
  fs.writeFileSync(manifest, HOST_MANIFEST);

  const args = [
    '-nologo',
    '-optimize+',
    '-target:exe',
    '-platform:anycpu',
    '-win32manifest:' + manifest,
    '-out:' + temp,
    ...refs.map((r) => '-r:' + r),
    ...(ocrRefs ? ['-define:WINRT_OCR'] : []),
    '-r:System.Web.Extensions.dll',
    '-r:System.Drawing.dll',
    '-r:System.Windows.Forms.dll',
    ...sources,
  ];

  // Run from the source folder, never from wherever the caller happens to be.
  const res = spawnSync(csc, args, { encoding: 'utf8', windowsHide: true, cwd: path.dirname(sources[0]) });
  try { fs.unlinkSync(manifest); } catch {}
  if (res.error) {
    throw new BuildError('Could not run the C# compiler: ' + res.error.message, null);
  }
  if (res.status !== 0) {
    const out = ((res.stdout || '') + (res.stderr || '')).trim();
    throw new BuildError('Compiling the Computer Use host failed.', out.slice(0, 2000));
  }
  // The compiler has been linting this code on every build and the result was
  // going straight to the floor: stdout is read ONLY when status is non-zero,
  // so every warning on a SUCCESSFUL build was discarded unread. On
  // interop-heavy code that is the cheapest static analysis available - CS0618
  // obsolete APIs, unreachable code, unused locals in P/Invoke paths - and
  // surfacing it costs nothing, because csc has already done the work.
  //
  // Printed rather than thrown: a warning is not a reason to fail a build that
  // produced a working executable, and making it one would mean the host could
  // not be rebuilt until every warning was cleared.
  const warnings = ((res.stdout || '') + (res.stderr || ''))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes('warning CS'));
  if (warnings.length) {
    const shown = warnings.slice(0, 20);
    process.stderr.write(
      warnings.length + ' C# compiler warning' + (warnings.length === 1 ? '' : 's') + ':\n'
    );
    for (const line of shown) process.stderr.write('  ' + line + '\n');
    if (warnings.length > shown.length) {
      process.stderr.write('  ... and ' + (warnings.length - shown.length) + ' more\n');
    }
  }

  if (!fs.existsSync(temp)) {
    throw new BuildError('The compiler reported success but produced no executable.', null);
  }

  try {
    // A copy left unreadable by antivirus is replaced, not kept as the winner.
    if (fs.existsSync(exe) && !hostReadable(exe)) try { fs.unlinkSync(exe); } catch {}
    fs.renameSync(temp, exe);
  } catch (err) {
    // Keep the winner for these source inputs. Legacy csc emits varying PE
    // metadata, so separate compilations need not have identical byte hashes.
    try { fs.unlinkSync(temp); } catch {}
    if (!hostReadable(exe)) {
      throw new BuildError('Could not place the compiled host: ' + err.message, null);
    }
  }

  // Other processes can be compiling or about to launch older stamped builds.
  // Without a shared lifetime lease, deleting either is unsafe.
  warmUp(exe, log);
  log('host built at ' + exe);
  return { exe, rebuilt: true, csc };
}

// The first execution of a newly written binary is slow: a real-time antivirus
// scan runs before it starts, and on Windows that costs seconds. Paying it here,
// once, at build time, means the first thing Claude asks Computer Use to do is not
// mysteriously slow.
function warmUp(exe, log) {
  try {
    const r = spawnSync(exe, ['--warmup'], { timeout: 20000, windowsHide: true, encoding: 'utf8' });
    if (r.error) log('warm-up skipped: ' + r.error.message);
  } catch (err) {
    log('warm-up skipped: ' + err.message);
  }
}

// Superseded binaries from earlier versions of the source. A file still being
// executed by another session cannot be deleted on Windows, and that refusal is
// exactly the outcome we want, so failures here are ignored.
function ensureMacHost({ force = false, log = () => {} } = {}) {
  const prebuilt=path.join(HERE,'..','bin','AxonHost.app','Contents','MacOS','AxonHost');
  if(!force&&fs.existsSync(prebuilt)&&!SOURCES.some(file=>fs.existsSync(file)))return {exe:prebuilt,rebuilt:false};
  const swiftc = findSwiftc();
  if (!swiftc) {
    throw new BuildError('Could not find swiftc.',
      'Install the Xcode Command Line Tools: xcode-select --install');
  }
  const sdkResult=spawnSync('/usr/bin/xcrun',['--sdk','macosx','--show-sdk-path'],{encoding:'utf8',timeout:30000});
  const sdk=macToolProbe(sdkResult,'SDK');
  const sdkVersion=macToolProbe(spawnSync('/usr/bin/xcrun',['--sdk','macosx','--show-sdk-version'],{encoding:'utf8',timeout:30000}),'SDK version');
  const sdkFlags=macSDKFlags(sdkVersion);

  const h = createHash('sha256');
  for (const f of SOURCES) h.update(fs.readFileSync(f));
  for (const f of macHudIconFiles)h.update(path.basename(f)+'\0').update(fs.readFileSync(f));
  const signing=macSigning();
  h.update('\0' + swiftc + '\0mac-guard-v2-wmo\0'+process.arch+'\0'+sdk+'\0'+sdkVersion);
  if(signing)h.update('\0signed-by\0'+signing.identity);
  const stamp = h.digest('hex');
  const app=path.join(binDir(),'AxonHost-'+stamp.slice(0,16)+'.app');
  const exe=path.join(app,'Contents','MacOS','AxonHost');
  const verifyApp=folder=>{
    if(!fs.existsSync(path.join(folder,'Contents','MacOS','AxonHost'))||!fs.existsSync(path.join(folder,'Contents','Info.plist')))throw new BuildError('Existing macOS host bundle is incomplete.',null);
    for(const file of macHudIconFiles)if(!fs.existsSync(path.join(folder,'Contents/Resources/Phosphor',path.basename(file))))throw new BuildError('The macOS HUD is missing an official icon asset.',null);
    const checked=spawnSync('/usr/bin/codesign',['--verify','--strict',folder],{encoding:'utf8',timeout:30000});
    if(checked.status!==0)throw new BuildError('Existing macOS host bundle signature could not be verified.',checked.stderr||checked.stdout);
    if(signing&&macSigningLeaf(folder)!==signing.identity)throw new BuildError('The macOS host bundle is not signed by the requested certificate.',null);
  };

  if (!force && fs.existsSync(exe)) {
    verifyApp(app);
    log('host up to date');
    return { exe, rebuilt: false, compiler: swiftc };
  }

  fs.mkdirSync(binDir(), { recursive: true });
  const cacheExistedBeforeLease=fs.existsSync(exe);
  const lease=macCompilerLease(path.join(binDir(),'.compile-'+stamp));
  try {
  if(!lease.acquired&&force&&cacheExistedBeforeLease)throw new BuildError('A forced source build is already in progress. Inspect that build before retrying; the old cache is not new compilation evidence.',null);
  if(!lease.acquired)return waitForMacCompilerWinner(()=>{
    if(!fs.existsSync(exe))return null;verifyApp(app);
    return {exe,rebuilt:false,compiler:swiftc};
  });
  lease.assertHeld();
  // A peer may publish between our initial cache check and lease acquisition.
  // A fresh-cache concurrent request must reuse that verified winner too.
  if(!cacheExistedBeforeLease&&fs.existsSync(exe)){
    verifyApp(app);return {exe,rebuilt:false,compiler:swiftc};
  }
  log('compiling host with ' + swiftc);
  const stage=fs.mkdtempSync(path.join(binDir(),'.build-'));
  const stagedApp=path.join(stage,'AxonHost.app'),temp=path.join(stagedApp,'Contents','MacOS','AxonHost');
  fs.mkdirSync(path.dirname(temp),{recursive:true});

  try {

  const compilationStarted=performance.now();
  const res = spawnSync(swiftc, [
    '-O', '-whole-module-optimization', '-parse-as-library','-sdk',sdk,'-target',process.arch==='arm64'?'arm64-apple-macos14.0':'x86_64-apple-macos14.0', '-o', temp,
    ...sdkFlags,
    '-framework', 'AppKit',
    '-framework', 'ApplicationServices',
    '-framework', 'CoreGraphics',
    '-framework', 'ScreenCaptureKit',
    '-framework', 'Carbon',
    ...SOURCES,
  ], { encoding: 'utf8', timeout: 600000 }); // slow Intel runners have taken over 120 s

  log('macOS host compiler elapsed_ms=' + Math.round(performance.now()-compilationStarted));
  if (res.error) throw new BuildError('Could not run swiftc: ' + res.error.message, null);
  if (res.status !== 0 || !fs.existsSync(temp)) {
    const out = ((res.stdout || '') + (res.stderr || '')).trim();
    throw new BuildError('Compiling the macOS host failed.',
      out.slice(0, 14000) + String.fromCharCode(10, 10) +
      'The macOS host is a port that has not been validated on hardware. ' +
      'Report this project build failure at https://github.com/shayann07/antigravity-computer-use/issues.');
  }
  try { fs.chmodSync(temp, 0o755); } catch {}
  copyMacHudIcons(stagedApp);
  fs.writeFileSync(path.join(stagedApp,'Contents','Info.plist'),'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>io.github.shayann07.antigravity-computer-use</string><key>CFBundleExecutable</key><string>AxonHost</string><key>CFBundleName</key><string>Antigravity Computer Use</string><key>CFBundleDisplayName</key><string>Antigravity Computer Use</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>CFBundleAllowMixedLocalizations</key><true/><key>LSUIElement</key><true/><key>NSHighResolutionCapable</key><true/><key>LSMinimumSystemVersion</key><string>14.0</string></dict></plist>');
  const signed=spawnSync('/usr/bin/codesign',macSignArguments(signing,stagedApp),{encoding:'utf8',timeout:30000});
  if(signed.status!==0)throw new BuildError(signing?'Signing the native Mac helper with the requested certificate failed.':'Ad-hoc signing of the native Mac helper failed.',signed.stderr||signed.stdout);
  verifyApp(stagedApp);
  lease.assertHeld();
  const published=publishMacBundle(stagedApp,app,verifyApp);
  warmUp(exe, log);
  log('host built at ' + exe);
  return { exe, rebuilt: published, compiler: swiftc };
  } finally { fs.rmSync(stage,{recursive:true,force:true}); }
  } finally { lease.release(); }
}

// Allow `node build.mjs` for a manual/diagnostic build.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const r = ensureHost({ force: process.argv.includes('--force'), log: (m) => console.log(m) });
    console.log(r.rebuilt ? 'built: ' + r.exe : 'already current: ' + r.exe);
    if (process.argv.includes('--self-test')) {
      // Runs the host's own check, so a user can see whether it works on their
      // machine without involving Claude at all.
      const t = spawnSync(r.exe, ['--self-test'], { encoding: 'utf8' });
      process.stderr.write(t.stdout || '');
      process.stderr.write(t.stderr || '');
      if (process.platform === 'win32' && !(t.stdout || '').trim()) {
        console.log('(the Windows host has no --self-test; run node tools/test-all.mjs instead)');
      }
      process.exit(t.status === 0 ? 0 : 1);
    }
  } catch (e) {
    console.error(e.message);
    if (e.hint) console.error(e.hint);
    process.exit(1);
  }
}
