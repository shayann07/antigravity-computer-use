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
        Console.WriteLine("PASS hold keys, duration, release reasons and adoption"); return 0;
    } catch (Exception e) { Console.Error.WriteLine(e); return 1; } }
}
