// Turns a person's recorded key presses and controller samples into a timed
// burst ("w:1200,w+a:800,pad.rt=1:400") that the agent can replay. Kept apart
// from the host so the conversion is unit-tested without hooks or devices.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace Axon {
    internal struct HumanKeyEvent {
        internal long AtMs; internal ushort Vk; internal bool Down;
        internal HumanKeyEvent(long atMs, ushort vk, bool down) { AtMs = atMs; Vk = vk; Down = down; }
    }
    internal struct HumanPadSample {
        internal long AtMs; internal ushort Buttons; internal byte LT, RT; internal short LX, LY, RX, RY;
    }
    internal sealed class HumanRecordingResult {
        // The first burst; Bursts holds every burst in order when there is more than one.
        internal string Spec = "";
        internal readonly List<string> Bursts = new List<string>();
        internal int Segments;
        internal long TotalMs;
        internal bool Truncated;
        internal readonly SortedSet<string> DroppedKeys = new SortedSet<string>();
    }

    internal static class HumanRecording {
        internal const int MaxMs = KeyBurstPolicy.MaxMs, MaxSegments = KeyBurstPolicy.MaxSegments, MinSegmentMs = 20;
        // The agent picks the recording length; this is only a safety ceiling,
        // so a forgotten recording cannot listen for long. A recording longer
        // than one burst allows comes back as several bursts, replayed in order.
        internal const int MaxRecordMs = 600000, MaxBursts = 200;
        // A recording that also films, hears or times frames is held to a
        // minute, inside the burst video's own 70 s limit.
        internal const int CaptureMaxMs = 60000;

        // Burst key name for a virtual-key code, or null when a burst cannot send it.
        // Esc, Win, Alt and Ctrl are never replayed (a burst refuses them).
        internal static string KeyName(ushort vk) {
            if (vk >= 'A' && vk <= 'Z') return ((char)(vk + 32)).ToString();
            if (vk >= '0' && vk <= '9') return ((char)vk).ToString();
            if (vk >= 0x70 && vk <= 0x7B) return "f" + (vk - 0x6F).ToString(CultureInfo.InvariantCulture);
            switch (vk) {
                case 0x0D: return "enter"; case 0x09: return "tab"; case 0x20: return "space"; case 0x08: return "backspace";
                case 0x2E: return "delete"; case 0x2D: return "insert"; case 0x24: return "home"; case 0x23: return "end";
                case 0x21: return "pageup"; case 0x22: return "pagedown";
                case 0x26: return "up"; case 0x28: return "down"; case 0x25: return "left"; case 0x27: return "right";
                case 0x10: case 0xA0: case 0xA1: return "shift";
                default: return null;
            }
        }

        static string Step(double v) {
            // Sticks and triggers are kept to 0.05 steps, so small hand tremor
            // does not split the burst into dozens of segments.
            double q = Math.Round(v * 20) / 20;
            if (q == 0) return "0";
            return q.ToString("0.##", CultureInfo.InvariantCulture);
        }
        static readonly string[] Bits = { "up", "down", "left", "right", "start", "back", "ls", "rs", "lb", "rb", "guide", "", "a", "b", "x", "y" };

        internal static string PadTokens(HumanPadSample s) {
            var parts = new List<string>();
            for (int i = 0; i < 16; i++) if ((s.Buttons & (1 << i)) != 0 && Bits[i].Length > 0) parts.Add("pad." + Bits[i]);
            Action<string, double> axis = delegate(string name, double v) { string t = Step(v); if (t != "0") parts.Add("pad." + name + "=" + t); };
            axis("lx", s.LX / (s.LX < 0 ? 32768.0 : 32767.0)); axis("ly", s.LY / (s.LY < 0 ? 32768.0 : 32767.0));
            axis("rx", s.RX / (s.RX < 0 ? 32768.0 : 32767.0)); axis("ry", s.RY / (s.RY < 0 ? 32768.0 : 32767.0));
            axis("lt", s.LT / 255.0); axis("rt", s.RT / 255.0);
            return string.Join("+", parts);
        }

        // Builds the burst from events between 0 and endMs. Recording starts at
        // the first key or controller change, so a person's wait before acting
        // is not replayed.
        internal static HumanRecordingResult Build(IList<HumanKeyEvent> keys, IList<HumanPadSample> pad, long endMs) {
            var result = new HumanRecordingResult();
            // Every moment something changed, with the state from then on.
            var times = new SortedSet<long>();
            foreach (var e in keys) if (e.AtMs >= 0 && e.AtMs <= endMs) times.Add(e.AtMs);
            string lastPad = "";
            var padAt = new SortedDictionary<long, string>();
            if (pad != null) foreach (var s in pad) {
                if (s.AtMs < 0 || s.AtMs > endMs) continue;
                string t = PadTokens(s);
                if (t != lastPad) { padAt[s.AtMs] = t; times.Add(s.AtMs); lastPad = t; }
            }
            if (times.Count == 0) return result;
            var down = new SortedSet<string>(StringComparer.Ordinal);
            var physical = new HashSet<ushort>();
            int k = 0;
            var ordered = new List<HumanKeyEvent>(keys); ordered.Sort((a, b) => a.AtMs.CompareTo(b.AtMs));
            string padNow = "";
            var segs = new List<KeyValuePair<string, long>>();
            var marks = new List<long>(times); marks.Add(endMs);
            for (int i = 0; i < marks.Count - 1; i++) {
                long at = marks[i];
                for (; k < ordered.Count && ordered[k].AtMs <= at; k++) {
                    var e = ordered[k];
                    string name = KeyName(e.Vk);
                    if (name == null) { if (e.Down) result.DroppedKeys.Add("vk" + e.Vk.ToString("x2", CultureInfo.InvariantCulture)); continue; }
                    // Held keys auto-repeat their downs, so track each physical
                    // key; left and right Shift share one name and it is up only
                    // when both are up.
                    if (e.Down) physical.Add(e.Vk); else physical.Remove(e.Vk);
                    bool any = false;
                    foreach (ushort v in physical) if (KeyName(v) == name) { any = true; break; }
                    if (any) down.Add(name); else down.Remove(name);
                }
                string p; if (padAt.TryGetValue(at, out p)) padNow = p;
                var parts = new List<string>(down);
                if (padNow.Length > 0) parts.Add(padNow);
                string state = parts.Count == 0 ? "none" : string.Join("+", parts);
                long ms = marks[i + 1] - at;
                if (ms <= 0) continue;
                if (segs.Count > 0 && segs[segs.Count - 1].Key == state) segs[segs.Count - 1] = new KeyValuePair<string, long>(state, segs[segs.Count - 1].Value + ms);
                else segs.Add(new KeyValuePair<string, long>(state, ms));
            }
            // A trailing rest is not replayed, and moments too short to matter
            // fold into the segment before them.
            while (segs.Count > 0 && segs[segs.Count - 1].Key == "none") segs.RemoveAt(segs.Count - 1);
            var merged = new List<KeyValuePair<string, long>>();
            foreach (var s in segs) {
                if (merged.Count > 0 && (s.Value < MinSegmentMs || merged[merged.Count - 1].Key == s.Key))
                    merged[merged.Count - 1] = new KeyValuePair<string, long>(merged[merged.Count - 1].Key, merged[merged.Count - 1].Value + s.Value);
                else merged.Add(s);
            }
            // Segments longer than a burst allows are split, and a new burst starts
            // whenever one reaches the burst limits. Keys held across that boundary
            // are pressed again at the start of the next burst.
            var sb = new StringBuilder(); long total = 0, all = 0; int count = 0, segments = 0;
            foreach (var s in merged) {
                long left = s.Value;
                while (left > 0) {
                    if (count >= MaxSegments || total >= MaxMs) {
                        if (result.Bursts.Count + 1 >= MaxBursts) { result.Truncated = true; break; }
                        result.Bursts.Add(sb.ToString()); sb.Length = 0; total = 0; count = 0;
                    }
                    long ms = Math.Min(Math.Min(left, 9999), MaxMs - total);
                    if (sb.Length > 0) sb.Append(',');
                    sb.Append(s.Key).Append(':').Append(ms.ToString(CultureInfo.InvariantCulture));
                    total += ms; all += ms; left -= ms; count++; segments++;
                }
                if (result.Truncated) break;
            }
            if (sb.Length > 0) result.Bursts.Add(sb.ToString());
            result.Spec = result.Bursts.Count > 0 ? result.Bursts[0] : "";
            result.Segments = segments; result.TotalMs = all;
            return result;
        }
    }
}
