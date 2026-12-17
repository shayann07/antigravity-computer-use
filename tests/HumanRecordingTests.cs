using System;
using System.Collections.Generic;
namespace Axon { internal class AxonError : Exception { public string Code; public AxonError(string code, string message, string hint) : base(message) { Code = code; } } }
internal static class HumanRecordingTests {
    static int failed;
    static void Check(bool ok, string what) { Console.WriteLine((ok ? "ok   " : "FAIL ") + what); if (!ok) failed++; }
    static ushort Vk(string k) { var r = Axon.HumanRecording.KeyName(0); if (k.Length == 1) return (ushort)char.ToUpperInvariant(k[0]); return k == "shift" ? (ushort)0x10 : k == "space" ? (ushort)0x20 : k == "enter" ? (ushort)0x0D : k == "up" ? (ushort)0x26 : (ushort)0; }
    static Axon.HumanKeyEvent K(long at, char key, bool down) { return new Axon.HumanKeyEvent(at, (ushort)char.ToUpperInvariant(key), down); }
    static Axon.HumanKeyEvent V(long at, ushort vk, bool down) { return new Axon.HumanKeyEvent(at, vk, down); }
    static Axon.HumanRecordingResult B(long end, params Axon.HumanKeyEvent[] e) { return Axon.HumanRecording.Build(e, null, end); }
    static void Replays(string spec, string what) {
        try { Axon.KeyBurstPolicy.Parse(spec, Vk); Check(true, what + " replays as a valid burst"); }
        catch (Exception e) { Check(false, what + " replays as a valid burst (" + e.Message + ")"); }
    }
    static int Main() {
        var r = B(5000, K(1000, 'w', true), K(2200, 'a', true), K(3000, 'a', false), K(3500, 'w', false));
        Check(r.Spec == "w:1200,a+w:800,w:500", "keys become segments from the first key (" + r.Spec + ")"); Replays(r.Spec, "a simple drive");
        Check(r.TotalMs == 2500 && r.Segments == 3, "total and segment count");
        r = B(5000);
        Check(r.Spec == "" && r.Segments == 0, "nothing pressed is an empty recording");
        r = B(4000, K(100, 'w', true), K(400, 'w', false), K(1400, 'd', true), K(1600, 'd', false));
        Check(r.Spec == "w:300,none:1000,d:200", "pauses between presses are kept; a trailing rest is dropped (" + r.Spec + ")");
        r = B(3000, K(0, 'w', true), K(1000, 'a', true), K(1005, 'a', false));
        Check(r.Spec == "w:3000", "a 5 ms flicker folds into its neighbour (" + r.Spec + ")");
        r = B(2000, V(0, 0x11, true), K(100, 'v', true), K(200, 'v', false), V(300, 0x11, false), V(400, 0x1B, true), V(450, 0x1B, false), V(500, 0x5B, true), V(510, 0x5B, false));
        Check(!r.Spec.Contains("ctrl") && r.DroppedKeys.Contains("vk11") && r.DroppedKeys.Contains("vk1b") && r.DroppedKeys.Contains("vk5b"), "Ctrl, Esc and Win are dropped and listed (" + r.Spec + ")");
        r = B(2000, V(0, 0xA0, true), V(100, 0xA1, true), V(500, 0xA0, false), V(900, 0xA1, false));
        Check(r.Spec == "shift:900", "left and right Shift merge and stay down until both are up (" + r.Spec + ")"); Replays(r.Spec, "shift");
        r = B(2000, K(0, 'w', true), K(0, 'w', true), K(0, 'w', true), K(600, 'w', false));
        Check(r.Spec == "w:600", "auto-repeat downs do not split or extend (" + r.Spec + ")");
        r = B(20000, K(0, 'w', true), K(20000, 'w', false));
        Check(r.Spec == "w:9999,w:5001" && !r.Truncated && r.Bursts.Count == 2 && r.Bursts[1] == "w:5000" && r.TotalMs == 20000, "a 20 s hold becomes two bursts, the key pressed again in the second (" + string.Join(" | ", r.Bursts) + ")"); foreach (var s in r.Bursts) Replays(s, "each burst of a long hold");
        var many = new List<Axon.HumanKeyEvent>(); for (int i = 0; i < 40; i++) { many.Add(K(i * 100, i % 2 == 0 ? 'a' : 'd', true)); many.Add(K(i * 100 + 50, i % 2 == 0 ? 'a' : 'd', false)); }
        r = Axon.HumanRecording.Build(many, null, 5000);
        Check(!r.Truncated && r.Bursts.Count == 3 && r.Bursts[0].Split(',').Length == 32 && r.Bursts[1].Split(',').Length == 32 && r.Segments == 64 + r.Bursts[2].Split(',').Length, "more than 32 changes continue in the next burst (" + r.Segments + " segments, " + r.Bursts.Count + " bursts)"); foreach (var s in r.Bursts) Replays(s, "each burst of a busy recording");
        var huge = new List<Axon.HumanKeyEvent>(); for (int i = 0; i < 4000; i++) { huge.Add(K(i * 100, 'w', true)); huge.Add(K(i * 100 + 50, 'w', false)); }
        r = Axon.HumanRecording.Build(huge, null, 400000);
        Check(r.Truncated && r.Bursts.Count == Axon.HumanRecording.MaxBursts, "a recording past the burst ceiling is cut there and says so (" + r.Bursts.Count + ")");
        r = B(5000, K(1000, 'w', true), K(2000, 'w', false));
        Check(r.Bursts.Count == 1 && r.Bursts[0] == r.Spec, "a short recording is one burst (" + r.Spec + ")");
        r = B(3000, K(2500, 'w', false), K(100, 'w', true));
        Check(r.Spec == "w:2400", "events out of order are sorted (" + r.Spec + ")");
        r = B(1000, K(500, 'w', true), K(5000, 'w', false));
        Check(r.Spec == "w:500", "events after the end are ignored and the key is cut at the end (" + r.Spec + ")");

        var pad = new List<Axon.HumanPadSample>();
        Func<long, short, byte, ushort, Axon.HumanPadSample> P = (at, lx, rt, b) => { var s = new Axon.HumanPadSample(); s.AtMs = at; s.LX = lx; s.RT = rt; s.Buttons = b; return s; };
        pad.Add(P(0, 0, 0, 0)); pad.Add(P(100, 0, 255, 0)); pad.Add(P(110, 0, 255, 0)); pad.Add(P(1100, -16384, 128, 0)); pad.Add(P(1110, -16000, 130, 0)); pad.Add(P(2000, 0, 0, 0x1000)); pad.Add(P(2100, 0, 0, 0));
        r = Axon.HumanRecording.Build(new List<Axon.HumanKeyEvent>(), pad, 3000);
        Check(r.Spec == "pad.rt=1:1000,pad.lx=-0.5+pad.rt=0.5:900,pad.a:100", "controller samples become pad controls, small tremor ignored (" + r.Spec + ")"); Replays(r.Spec, "a controller recording");
        r = Axon.HumanRecording.Build(new[] { K(500, 'w', true), K(1500, 'w', false) }, new[] { P(0, 0, 0, 0), P(1000, 32767, 0, 0) }, 2000);
        Check(r.Spec == "w:500,w+pad.lx=1:500,pad.lx=1:500", "keys and controller mix in one burst (" + r.Spec + ")"); Replays(r.Spec, "keys and controller");
        var all = new Axon.HumanPadSample(); all.Buttons = 0xF7FF; all.LY = -32768; all.RY = 32767; all.LT = 255;
        string t = Axon.HumanRecording.PadTokens(all);
        Check(t.Contains("pad.a") && t.Contains("pad.guide") && t.Contains("pad.ly=-1") && t.Contains("pad.ry=1") && t.Contains("pad.lt=1") && !t.Contains("pad.+"), "every button and both stick ends map (" + t + ")");
        Replays(t + ":10", "every control");
        Check(Axon.HumanRecording.KeyName(0x1B) == null && Axon.HumanRecording.KeyName(0x12) == null && Axon.HumanRecording.KeyName(0x5B) == null, "Esc, Alt and Win have no replay name");
        Check(Axon.HumanRecording.KeyName(0x70) == "f1" && Axon.HumanRecording.KeyName(0x7B) == "f12" && Axon.HumanRecording.KeyName('7') == "7", "function keys and digits name correctly");
        if (failed > 0) { Console.WriteLine(failed + " FAILED"); return 1; }
        Console.WriteLine("PASS human recording"); return 0;
    }
}
