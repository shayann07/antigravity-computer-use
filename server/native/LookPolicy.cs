// Relative mouse motion for games (#203): a turn of dx, dy mickeys spread
// over ms in even steps, so a camera turns smoothly rather than jumping.
//
// Language level is C# 5 (the in-box csc.exe).
using System;
using System.Collections.Generic;

namespace Axon {
    internal static class LookPolicy {
        internal const int MaxDelta = 10000, MaxMs = 2000, StepMs = 8;

        // The steps of one turn. Each step's share is rounded so the steps
        // add up to exactly dx, dy. ms 0 is one step.
        internal static List<int[]> Steps(int dx, int dy, int ms) {
            if (Math.Abs(dx) > MaxDelta || Math.Abs(dy) > MaxDelta || (dx == 0 && dy == 0))
                throw new AxonError("bad_arguments", "look moves by dx, dy between -" + MaxDelta + " and " + MaxDelta + ", not both 0. No input was sent.", null);
            if (ms < 0 || ms > MaxMs)
                throw new AxonError("bad_arguments", "look spreads its turn over 0 to " + MaxMs + " ms. No input was sent.", null);
            int count = Math.Max(1, ms / StepMs);
            List<int[]> steps = new List<int[]>(count);
            int sentX = 0, sentY = 0;
            for (int i = 1; i <= count; i++) {
                int x = (int)Math.Round((double)dx * i / count), y = (int)Math.Round((double)dy * i / count);
                steps.Add(new int[] { x - sentX, y - sentY });
                sentX = x; sentY = y;
            }
            return steps;
        }
    }
}
