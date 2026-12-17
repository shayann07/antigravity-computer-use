using System;
using System.Collections.Generic;
namespace Axon { internal class AxonError : Exception { public string Code; public AxonError(string code, string message, string hint) : base(message) { Code = code; } } }
internal static class KeyBurstPolicyTests {
    static ushort Vk(string k) {
        var map = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) { {"w",0x57},{"a",0x41},{"s",0x53},{"d",0x44},{"v",0x56},{"shift",0x10},{"space",0x20},{"ctrl",0x11},{"alt",0x12},{"esc",0x1B},{"win",0x5B} };
        return map[k];
    }
    static void Refuses(string spec) {
        try { Axon.KeyBurstPolicy.Parse(spec, Vk); } catch (Axon.AxonError e) { if (e.Code == "bad_keys") return; }
        throw new Exception("Accepted " + spec);
    }
    static int Main() { try {
        var p = Axon.KeyBurstPolicy.Parse("w:1200, w+a:800,none:200,shift+d:500", Vk);
        if (p.Count != 4 || p[0].Ms != 1200 || !p[1].Keys.Contains(0x57) || !p[1].Keys.Contains(0x41) || p[2].Keys.Count != 0 || !p[3].Keys.Contains(0x10)) throw new Exception("Parse shape");
        if (!Axon.KeyBurstPolicy.IsBurst("w:100") || Axon.KeyBurstPolicy.IsBurst("ctrl+s")) throw new Exception("IsBurst");
        Refuses("ctrl:100,v+ctrl:100"); Refuses("w+ctrl:10"); Refuses("alt:10"); Refuses("esc:10"); Refuses("win:10");
        Refuses("w:9999,a:5002"); Refuses("w:9000,a:6001"); Refuses("w:1200,"); Refuses("w:"); Refuses("w+:10"); Refuses(":100"); Refuses("w;100");
        var many = new List<string>(); for (int i = 0; i < 33; i++) many.Add("w:1"); Refuses(string.Join(",", many));
        Axon.KeyBurstPolicy.Parse("w:9999,a:5001", Vk);
        // Pad controls: buttons, sticks, triggers, mixed with keys.
        var g = Axon.KeyBurstPolicy.Parse("w+pad.rt=0.75+pad.lx=-0.5+pad.a:800, pad.lt:200, none:100, s:50", Vk);
        if (g[0].Pad == null || g[0].Pad.RT != 0.75 || g[0].Pad.LX != -0.5 || !g[0].Pad.Buttons.Contains("a") || !g[0].Keys.Contains(0x57)) throw new Exception("pad segment");
        if (g[1].Pad == null || g[1].Pad.LT != 1 || g[1].Keys.Count != 0) throw new Exception("bare trigger is full");
        if (g[2].Pad != null || g[3].Pad != null || !Axon.KeyBurstPolicy.UsesPad(g)) throw new Exception("rest segments");
        if (Axon.KeyBurstPolicy.UsesPad(p)) throw new Exception("keyboard burst uses no pad");
        // A burst of only none segments presses nothing: a watch (#213).
        if (!Axon.KeyBurstPolicy.PressesNothing(Axon.KeyBurstPolicy.Parse("none:9999,none:5001", Vk))) throw new Exception("none-only presses nothing");
        if (Axon.KeyBurstPolicy.PressesNothing(p) || Axon.KeyBurstPolicy.PressesNothing(g) || Axon.KeyBurstPolicy.PressesNothing(Axon.KeyBurstPolicy.Parse("none:100,pad.a:10", Vk))) throw new Exception("a key or pad control is pressing");
        var edges = Axon.KeyBurstPolicy.Parse("pad.lx=-1+pad.ly=1+pad.rx=0+pad.ry=-0.001+pad.lt=0+pad.rt=1:10", Vk)[0].Pad;
        if (edges.LX != -1 || edges.LY != 1 || edges.RY != -0.001 || edges.RT != 1) throw new Exception("pad edges");
        var all = new List<string>(); foreach (string b in Axon.KeyBurstPolicy.PadButtons) all.Add("pad." + b);
        if (Axon.KeyBurstPolicy.Parse(string.Join("+", all) + ":10", Vk)[0].Pad.Buttons.Count != 15) throw new Exception("all buttons");
        if (Axon.KeyBurstPolicy.Parse("PAD.A+Pad.RT=.5:10", Vk)[0].Pad.RT != 0.5) throw new Exception("case and leading dot");
        Refuses("pad.lx=1.01:10"); Refuses("pad.lx=-1.5:10"); Refuses("pad.rt=-0.1:10"); Refuses("pad.lt=2:10");
        Refuses("pad.lx:10"); Refuses("pad.a=1:10"); Refuses("pad.z:10"); Refuses("pad.:10"); Refuses("pad.lx=abc:10");
        Refuses("pad.lx=:10"); Refuses("pad.a+pad.a:10"); Refuses("pad.lx=0.1+pad.lx=0.2:10"); Refuses("w=1:10"); Refuses("w.a:10");
        Refuses("pad.lx=1e5:10"); Refuses("pad.lx=--1:10"); Refuses("pad.a+esc:10"); Refuses("pad.a:20000");
        if (Axon.KeyBurstPolicy.LeadMs(new ushort[] { 0x10, 0x57 }, 800) != 30) throw new Exception("shift with a key leads by 30 ms");
        if (Axon.KeyBurstPolicy.LeadMs(new ushort[] { 0xA0, 0x44 }, 40) != 20) throw new Exception("lead is at most half a short segment");
        if (Axon.KeyBurstPolicy.LeadMs(new ushort[] { 0x57, 0x41 }, 800) != 0) throw new Exception("no modifier, no lead");
        if (Axon.KeyBurstPolicy.LeadMs(new ushort[] { 0x10 }, 800) != 0) throw new Exception("shift alone needs no lead");
        if (Axon.KeyBurstPolicy.LeadMs(new ushort[0], 800) != 0) throw new Exception("nothing new, no lead");
        var sh = Axon.KeyBurstPolicy.Parse("shift+w:500", Vk)[0];
        if (Axon.KeyBurstPolicy.LeadMs(sh.Keys, sh.Ms) != 30) throw new Exception("a parsed shift chord leads");
        Console.WriteLine("PASS burst parsing, limits and refused keys"); return 0;
    } catch (Exception e) { Console.Error.WriteLine(e); return 1; } }
}
