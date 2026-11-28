// Parses a timed key burst such as "w:1200,w+a:800,none:200". Kept apart from
// the host so the limits and refusals are unit-tested without sending input.
using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;

namespace Axon {
    internal sealed class KeyBurstSegment {
        internal readonly HashSet<ushort> Keys; internal readonly int Ms;
        internal KeyBurstSegment(HashSet<ushort> keys, int ms) { Keys = keys; Ms = ms; }
    }
    internal static class KeyBurstPolicy {
        internal const int MaxMs = 15000, MaxSegments = 32;
        static readonly Regex Shape = new Regex(@"^[a-z0-9+]+:\d{1,4}(,[a-z0-9+]+:\d{1,4})*$", RegexOptions.IgnoreCase);
        internal static bool IsBurst(string keys) { return keys != null && keys.IndexOf(':') >= 0; }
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
                if (!keys.Equals("none", StringComparison.OrdinalIgnoreCase))
                    foreach (string part in keys.Split('+')) {
                        if (part.Length == 0) throw Bad("Empty key in burst segment \"" + segment + "\". No input was sent.");
                        ushort vk = vkOf(part);
                        if (Refused.Contains(vk)) throw Bad("Esc, Win, Alt and Ctrl cannot be held in a burst. No input was sent.");
                        set.Add(vk);
                    }
                result.Add(new KeyBurstSegment(set, ms)); total += ms;
            }
            if (result.Count > MaxSegments || total > MaxMs)
                throw Bad("A burst allows at most " + MaxSegments + " segments and " + MaxMs + " ms in total. No input was sent.");
            return result;
        }
        static AxonError Bad(string message) { return new AxonError("bad_keys", message, "Fix the burst and send it again; nothing was pressed."); }
    }
}
