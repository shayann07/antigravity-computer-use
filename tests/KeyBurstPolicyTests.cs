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
        Console.WriteLine("PASS burst parsing, limits and refused keys"); return 0;
    } catch (Exception e) { Console.Error.WriteLine(e); return 1; } }
}
