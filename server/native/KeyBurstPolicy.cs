// Parses a timed key burst such as "w:1200,w+a:800,none:200". Kept apart from
// the host so the limits and refusals are unit-tested without sending input.
using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;

namespace Axon {
    internal sealed class KeyBurstSegment {
        internal readonly HashSet<ushort> Keys; internal readonly int Ms;
        // Virtual Xbox pad state for this segment, or null when the segment
        // names no pad control. A segment with pad controls sets every other
        // pad control back to rest.
        internal PadFrame Pad;
        internal KeyBurstSegment(HashSet<ushort> keys, int ms) { Keys = keys; Ms = ms; }
    }
    internal sealed class PadFrame {
        internal readonly SortedSet<string> Buttons = new SortedSet<string>();
        internal double LX, LY, RX, RY, LT, RT;
    }
    internal static class KeyBurstPolicy {
        internal const int MaxMs = 15000, MaxSegments = 32;
        static readonly Regex Shape = new Regex(@"^[a-z0-9+.=\-]+:\d{1,4}(,[a-z0-9+.=\-]+:\d{1,4})*$", RegexOptions.IgnoreCase);
        internal static bool IsBurst(string keys) { return keys != null && keys.IndexOf(':') >= 0; }
        // Shift pressed in the same instant as the key it modifies can reach a
        // game in a later frame than that key, which then reads unshifted. A
        // segment that newly presses Shift and another key presses Shift first
        // and the rest after the lead, at most half the segment; the lead comes
        // out of that segment, so later segments keep their times.
        internal const int ModifierLeadMs = 30;
        internal static bool IsModifier(ushort vk) { return vk == 0x10 || vk == 0xA0 || vk == 0xA1; }
        internal static int LeadMs(IEnumerable<ushort> fresh, int segmentMs) {
            bool modifier = false, other = false;
            foreach (ushort vk in fresh) { if (IsModifier(vk)) modifier = true; else other = true; }
            return modifier && other ? Math.Min(ModifierLeadMs, segmentMs / 2) : 0;
        }
        // Esc stops the skill; Win, Alt and Ctrl open system menus or edit
        // shortcuts (Ctrl+V, Ctrl+S) that a burst would send without the
        // sensitive-key check seeing them as a chord.
        static readonly HashSet<ushort> Refused = new HashSet<ushort> { 0x1B, 0x5B, 0x5C, 0x12, 0xA4, 0xA5, 0x11, 0xA2, 0xA3 };
        internal static List<KeyBurstSegment> Parse(string spec, Func<string, ushort> vkOf) {
            string s = spec.Replace(" ", "");
            if (!Shape.IsMatch(s)) throw Bad("A timed burst looks like \"w:1200,w+a:800,none:200\": keys, colon, milliseconds, separated by commas. No input was sent.");
            var result = new List<KeyBurstSegment>(); long total = 0;
            foreach (string segment in s.Split(',')) {
                int colon = segment.LastIndexOf(':');
                string keys = segment.Substring(0, colon); int ms = int.Parse(segment.Substring(colon + 1));
                var set = new HashSet<ushort>();
                var padParts = new List<string>();
                if (!keys.Equals("none", StringComparison.OrdinalIgnoreCase))
                    foreach (string part in keys.Split('+')) {
                        if (part.Length == 0) throw Bad("Empty key in burst segment \"" + segment + "\". No input was sent.");
                        if (part.StartsWith("pad.", StringComparison.OrdinalIgnoreCase)) { padParts.Add(part.Substring(4).ToLowerInvariant()); continue; }
                        if (part.IndexOf('=') >= 0 || part.IndexOf('.') >= 0) throw Bad("\"" + part + "\" is not a key. Pad controls start with pad., such as pad.a or pad.lx=-0.5. No input was sent.");
                        ushort vk = vkOf(part);
                        if (Refused.Contains(vk)) throw Bad("Esc, Win, Alt and Ctrl cannot be held in a burst. No input was sent.");
                        set.Add(vk);
                    }
                var made = new KeyBurstSegment(set, ms);
                if (padParts.Count > 0) made.Pad = ParsePad(padParts);
                result.Add(made); total += ms;
            }
            if (result.Count > MaxSegments || total > MaxMs)
                throw Bad("A burst allows at most " + MaxSegments + " segments and " + MaxMs + " ms in total. No input was sent.");
            return result;
        }
        internal static readonly string[] PadButtons = { "a", "b", "x", "y", "lb", "rb", "back", "start", "ls", "rs", "up", "down", "left", "right", "guide" };
        // A burst of only "none" segments presses nothing: it is a timed watch
        // (frames, read, listen, record, pacing) that sends no input (#213).
        internal static bool PressesNothing(List<KeyBurstSegment> segments) { foreach (var s in segments) if (s.Keys.Count > 0 || s.Pad != null) return false; return true; }
        internal static bool UsesPad(List<KeyBurstSegment> segments) { foreach (var s in segments) if (s.Pad != null) return true; return false; }
        static PadFrame ParsePad(List<string> parts) {
            var f = new PadFrame();
            var seen = new HashSet<string>();
            foreach (string p in parts) {
                int eq = p.IndexOf('=');
                string name = eq < 0 ? p : p.Substring(0, eq);
                if (!seen.Add(name)) throw Bad("pad." + name + " appears twice in one segment. No input was sent.");
                if (Array.IndexOf(PadButtons, name) >= 0) {
                    if (eq >= 0) throw Bad("pad." + name + " is a button and takes no value. No input was sent.");
                    f.Buttons.Add(name); continue;
                }
                bool trigger = name == "lt" || name == "rt", stick = name == "lx" || name == "ly" || name == "rx" || name == "ry";
                if (!trigger && !stick) throw Bad("Unknown pad control \"pad." + name + "\". Buttons: " + string.Join(", ", PadButtons) + "; sticks lx, ly, rx, ry from -1 to 1; triggers lt, rt from 0 to 1. No input was sent.");
                double v;
                if (eq < 0) {
                    if (stick) throw Bad("pad." + name + " needs a value from -1 to 1, such as pad." + name + "=-0.5. No input was sent.");
                    v = 1;
                } else if (!double.TryParse(p.Substring(eq + 1), System.Globalization.NumberStyles.AllowLeadingSign | System.Globalization.NumberStyles.AllowDecimalPoint, System.Globalization.CultureInfo.InvariantCulture, out v) || double.IsNaN(v)) {
                    throw Bad("pad." + name + " needs a number. No input was sent.");
                }
                if (trigger && (v < 0 || v > 1)) throw Bad("pad." + name + " runs from 0 to 1. No input was sent.");
                if (stick && (v < -1 || v > 1)) throw Bad("pad." + name + " runs from -1 to 1. No input was sent.");
                switch (name) { case "lx": f.LX = v; break; case "ly": f.LY = v; break; case "rx": f.RX = v; break; case "ry": f.RY = v; break; case "lt": f.LT = v; break; default: f.RT = v; break; }
            }
            return f;
        }
        static AxonError Bad(string message) { return new AxonError("bad_keys", message, "Fix the burst and send it again; nothing was pressed."); }
    }
}
