using System;
using System.Collections.Generic;
namespace Axon { internal class AxonError : Exception { public string Code; public AxonError(string code, string message, string hint) : base(message) { Code = code; } } }
// Every way a hold between calls ends, with an injected clock, fence and foreground.
internal static class HoldPolicyTests {
    static ushort Vk(string k) {
        var map = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) { {"w",0x57},{"a",0x41},{"d",0x44},{"shift",0x10},{"ctrl",0x11},{"alt",0x12},{"esc",0x1B},{"win",0x5B} };
        return map[k];
    }
    static void Refuses(Action a, string code, string what) {
        try { a(); } catch (Axon.AxonError e) { if (e.Code == code) return; throw new Exception(what + ": wrong code " + e.Code); }
        throw new Exception("accepted " + what);
    }
    // The runner with a fake clock, fence and foreground: every way a hold
    // ends lifts its keys once and reports once; adoption lifts nothing.
    static void Runner() {
        long clock = 0; string fence = null; bool front = true;
        var ups = new List<ushort>(); var reports = new List<string>();
        Func<Axon.HoldRunner> make = () => new Axon.HoldRunner(() => clock, vk => ups.Add(vk), () => fence, w => front, h => reports.Add(h.Released));
        var keys = new HashSet<ushort> { 0x57, 0x41 }; var win = new IntPtr(7);
        Action<string, Action<Axon.HoldRunner, Axon.HoldState>, string> path = (name, act, want) => {
            clock = 0; fence = null; front = true; ups.Clear(); reports.Clear();
            var r = make(); var h = r.Begin(new HashSet<ushort>(keys), win, 1000);
            act(r, h);
            if (r.Current != null) throw new Exception(name + ": still held");
            if (want == "adopted") { if (ups.Count != 0 || reports.Count != 0) throw new Exception("adoption lifted or reported"); }
            else if (ups.Count != 2 || reports.Count != 1 || reports[0] != want) throw new Exception(name + ": ups " + ups.Count + " reports " + string.Join(",", reports));
            if (r.Last.Released != want) throw new Exception(name + ": reason " + r.Last.Released);
            r.End("again", true); if (ups.Count != (want == "adopted" ? 0 : 2)) throw new Exception(name + ": ended twice");
        };
        path("deadline", (r, h) => { if (!r.Tick(h, false)) throw new Exception("ended early"); clock = 1000; if (r.Tick(h, false)) throw new Exception("past deadline"); }, "deadline");
        path("stop", (r, h) => { fence = "control_stopped"; if (!r.Tick(h, false)) throw new Exception("fence read off its tick"); r.Tick(h, true); }, "stopped");
        path("desktop", (r, h) => { fence = "desktop_context_unavailable"; r.Tick(h, true); }, "fence_desktop_context_unavailable");
        path("focus", (r, h) => { front = false; if (!r.Tick(h, false)) throw new Exception("one miss ended it"); r.Tick(h, false); }, "focus_lost");
        path("release", (r, h) => r.End("release", true), "release");
        path("next", (r, h) => { if (r.Adopt(new IntPtr(8)).Count != 0) throw new Exception("other window adopted"); }, "next_action");
        path("adopt", (r, h) => { if (r.Adopt(win).Count != 2) throw new Exception("same window not adopted"); }, "adopted");
        clock = 0; fence = null; front = true;
        var rr = make(); var old = rr.Begin(new HashSet<ushort>(keys), win, 1000);
        rr.Adopt(win); if (rr.Tick(old, true)) throw new Exception("an adopted hold kept ticking");
    }
    static Axon.HoldState Fresh(long until) { return new Axon.HoldState(new HashSet<ushort> { 0x57 }, new IntPtr(7), 0, until); }
    static int Main() { try {
        var keys = Axon.HoldPolicy.ParseKeys("w+a", Vk);
        if (keys.Count != 2 || !keys.Contains(0x57) || !keys.Contains(0x41)) throw new Exception("keys");
        foreach (string bad in new[] { "esc", "ctrl", "alt+w", "win", "w:100", "w,a", "none", "" })
            Refuses(() => Axon.HoldPolicy.ParseKeys(bad, Vk), "bad_keys", "hold keys " + bad);

        if (Axon.HoldPolicy.Duration(0, -1) != 20000 || Axon.HoldPolicy.Duration(5000, -1) != 5000) throw new Exception("duration");
        if (Axon.HoldPolicy.Duration(30000, 12000) != 12000) throw new Exception("session clamp");
        Refuses(() => Axon.HoldPolicy.Duration(60001, -1), "bad_arguments", "61 s hold");
        Refuses(() => Axon.HoldPolicy.Duration(-1, -1), "bad_arguments", "negative hold");
        Refuses(() => Axon.HoldPolicy.Duration(5000, 0), "session_limit", "hold with no session left");

        var s = Fresh(1000);
        if (Axon.HoldPolicy.Check(s, 10, false, true) != null) throw new Exception("live hold ended");
        if (Axon.HoldPolicy.Check(s, 999, false, true) != null) throw new Exception("ended early");
        if (Axon.HoldPolicy.Check(s, 1000, false, true) != "deadline") throw new Exception("deadline");
        if (Axon.HoldPolicy.Check(Fresh(1000), 10, true, true) != "stopped") throw new Exception("stopped");
        s = Fresh(1000);
        if (Axon.HoldPolicy.Check(s, 10, false, false) != null) throw new Exception("one foreground miss ended the hold");
        if (Axon.HoldPolicy.Check(s, 20, false, true) != null || s.Misses != 0) throw new Exception("miss not reset");
        Axon.HoldPolicy.Check(s, 30, false, false);
        if (Axon.HoldPolicy.Check(s, 40, false, false) != "focus_lost") throw new Exception("focus_lost");
        s = Fresh(1000); s.Released = "release";
        if (Axon.HoldPolicy.Check(s, 10, true, false) != "release") throw new Exception("released hold changed reason");

        var held = Fresh(1000);
        if (Axon.HoldPolicy.Adopt(held, new IntPtr(7)).Count != 1) throw new Exception("same window adopts");
        if (Axon.HoldPolicy.Adopt(held, new IntPtr(8)).Count != 0) throw new Exception("other window adopts");
        if (Axon.HoldPolicy.Adopt(null, new IntPtr(7)).Count != 0) throw new Exception("no hold adopts");
        held.Released = "deadline";
        if (Axon.HoldPolicy.Adopt(held, new IntPtr(7)).Count != 0) throw new Exception("ended hold adopts");
        Runner();
        foreach (var c in new[] { new[] { 7, -3, 100 }, new[] { 1000, 0, 2000 }, new[] { -5, 5, 0 }, new[] { 3, 1, 37 } }) {
            var st = Axon.LookPolicy.Steps(c[0], c[1], c[2]); int x = 0, y = 0; foreach (var p in st) { x += p[0]; y += p[1]; }
            if (x != c[0] || y != c[1]) throw new Exception("look steps do not add up for " + c[0] + "," + c[1]);
            if (st.Count != Math.Max(1, c[2] / Axon.LookPolicy.StepMs)) throw new Exception("look step count " + st.Count);
        }
        Refuses(() => Axon.LookPolicy.Steps(0, 0, 100), "bad_arguments", "look by nothing");
        Refuses(() => Axon.LookPolicy.Steps(10001, 0, 100), "bad_arguments", "look too far");
        Refuses(() => Axon.LookPolicy.Steps(5, 0, 2001), "bad_arguments", "look too slow");
        Console.WriteLine("PASS hold keys, duration, release reasons, adoption and the runner"); return 0;
    } catch (Exception e) { Console.Error.WriteLine(e); return 1; } }
}
