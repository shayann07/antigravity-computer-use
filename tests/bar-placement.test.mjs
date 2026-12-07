import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');

// #162: the bar comes back where the person left it after a restart, and a
// saved place that is no longer on a screen is pulled back onto one.
test('Windows saves the bar place and restores it on screen after a restart',()=>{
 const guardian=read('../server/native/Guardian.cs');
 const save=guardian.slice(guardian.indexOf('void SavePreferences()'),guardian.indexOf('void ApplyRecordingPreference()'));
 assert.match(save,/bar_dock=dock,bar_x=dockX,bar_y=dockY/);
 const load=guardian.slice(guardian.indexOf('void LoadTakeoverMode()'),guardian.indexOf('void SavePreferences()'));
 assert.match(load,/if\(x>=0&&x<=1&&y>=0&&y<=1\)\{dock="free";dockX=x;dockY=y;\}/,'a free place is kept only as a fraction of the work area');
 assert.match(load,/else if\(Array\.IndexOf\(Docks,saved\)>=0\)dock=saved;/,'an unknown dock name falls back to the default');
 // Loaded before the first placement, so the first frame is already in place.
 const ctor=guardian.indexOf('LoadTakeoverMode();');
 assert.ok(ctor>0&&ctor<guardian.indexOf('ApplyScale(Overlay.ScreenScale(Screen.FromPoint(Cursor.Position))'));
 // Placed on the screen the pointer is on, and a free place is fitted into
 // that screen's work area: a monitor that is gone cannot hold the bar.
 assert.match(guardian,/Location=Home\(screen\.WorkingArea\);/);
 const home=guardian.slice(guardian.indexOf('Point HomeFor('),guardian.indexOf('internal DesktopVisuals.HudModel Model()'));
 assert.match(home,/case "free":\s*try \{return WindowGeometry\.Fit\(/);
 // Every way the bar comes to rest saves the place.
 assert.ok((guardian.match(/SavePreferences\(\);/g)||[]).length>=4);
});

test('macOS restores the bar place and its self-test pulls an off-screen place back',()=>{
 const visuals=read('../server/native/macos/MacVisuals.swift'),ops=read('../server/native/macos/MacOperations.swift');
 assert.match(visuals,/value\["bar_dock"\] as\? String == "free".*\(0\.\.\.1\)\.contains\(x\), \(0\.\.\.1\)\.contains\(y\)/s);
 assert.match(visuals,/MacBarPlacement\.home\(dock: dock, fraction: dockFraction, size: Self\.barSize, work: screen\.visibleFrame\)/);
 assert.match(ops,/MacBarPlacement\.home\(dock: "free", fraction: CGPoint\(x: 9, y: -9\), size: barSize, work: barWork\) == CGPoint\(x: 988, y: 815\)/,'an out-of-range saved place lands inside the screen');
});
