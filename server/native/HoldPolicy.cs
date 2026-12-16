// Keys held between calls (#203): which keys, until when, and why a hold
// ends. Kept apart from the host, with the clock, the Stop fence and the
// foreground passed in, so every release path is unit-tested without input.
//
// Language level is C# 5 (the in-box csc.exe).
using System;
using System.Collections.Generic;

namespace Axon {
    internal sealed class HoldState {
        internal readonly HashSet<ushort> Keys;
        internal readonly IntPtr Window;
        internal readonly long StartedMs, UntilMs;
        internal int Misses;
        internal string Released;   // null while held; otherwise the reason
        internal long ReleasedMs = -1;
        internal HoldState(HashSet<ushort> keys, IntPtr window, long startedMs, long untilMs) {
            Keys = keys; Window = window; StartedMs = startedMs; UntilMs = untilMs;
        }
    }

    internal static class HoldPolicy {
        internal const int DefaultMs = 20000, MaxMs = 60000;

        // The keys of one hold: the grammar and refusals of one burst segment.
        internal static HashSet<ushort> ParseKeys(string keys, Func<string, ushort> vkOf) {
            if (string.IsNullOrEmpty(keys) || keys.IndexOf(':') >= 0 || keys.IndexOf(',') >= 0 || keys.Trim().Equals("none", StringComparison.OrdinalIgnoreCase))
                throw new AxonError("bad_keys", "hold takes keys joined by +, such as w or w+a, with no timing. No input was sent.", "Fix the keys and send the hold again; nothing was pressed.");
            return KeyBurstPolicy.Parse(keys + ":1", vkOf)[0].Keys;
        }

        // How long to hold: the requested time, default 20 s, at most 60 s, and
        // never past the session's end.
        internal static long Duration(long requestedMs, long sessionLeftMs) {
            if (requestedMs < 0 || requestedMs > MaxMs)
                throw new AxonError("bad_arguments", "hold lasts 1 to " + MaxMs + " ms. No input was sent.", "Fix the duration and send the hold again; nothing was pressed.");
            long ms = requestedMs == 0 ? DefaultMs : requestedMs;
            if (sessionLeftMs >= 0 && ms > sessionLeftMs) ms = sessionLeftMs;
            if (ms <= 0) throw new AxonError("session_limit", "Too little session time is left to hold keys. No input was sent.", "End and obtain a new human grant.");
            return ms;
        }

        // One tick of a running hold: the reason it must end now, or null.
        // stopped: the Stop fence tripped (Stop, the human's Esc, revocation).
        // sameWindow: the held window still has the keyboard. Two misses in a
        // row count, as in a burst: the foreground can read as nothing for an
        // instant while Windows switches.
        internal static string Check(HoldState s, long nowMs, bool stopped, bool sameWindow) {
            if (s.Released != null) return s.Released;
            if (stopped) return "stopped";
            if (!sameWindow) { if (++s.Misses >= 2) return "focus_lost"; }
            else s.Misses = 0;
            if (nowMs >= s.UntilMs) return "deadline";
            return null;
        }

        // What a new burst on the same window starts with: the held keys it
        // keeps down (no lift and re-press). A burst on another window, or a
        // hold that has ended, adopts nothing.
        internal static HashSet<ushort> Adopt(HoldState s, IntPtr window) {
            if (s == null || s.Released != null || s.Window != window) return new HashSet<ushort>();
            return new HashSet<ushort>(s.Keys);
        }
    }
}
