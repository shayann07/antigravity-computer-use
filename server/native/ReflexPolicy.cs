// A bounded local rule loop for games (#203): read a few pixel figures of the
// approved window several times a second and tap or hold keys from them,
// without a model round trip. Capture, keys, fence, foreground, clock and
// sleep are passed in, so tests drive it with synthetic frames.
//
// Language level is C# 5 (the in-box csc.exe).
using System;
using System.Collections.Generic;
using System.Drawing;

namespace Axon {
    internal sealed class ReflexRule {
        internal double[] Region;      // x, y, w, h as fractions of the window
        internal string Metric;        // mean, mean_x, changed
        internal bool Above;           // true: value > Threshold; false: value < Threshold
        internal double Threshold;
        internal bool Tap;             // tap for Ms; otherwise hold while true
        internal ushort Key;
        internal string KeyName;
        internal int Ms;
        internal int Fired;
        internal long FirstMs = -1, LastMs = -1;
        // Runtime state.
        internal long UpAt = -1, ReadyAt;
        internal bool Down;
        internal double[] Previous;
    }

    internal static class ReflexPolicy {
        internal const int MaxRules = 8, MaxMs = 15000, MinHz = 5, MaxHz = 30, DefaultHz = 15, MaxCaptureFailures = 5;

        internal static ReflexRule Rule(Dictionary<string, object> r, Func<string, ushort> vkOf) {
            Func<string, AxonError> bad = m => new AxonError("bad_arguments", "reflex rule: " + m + " No input was sent.", null);
            if (r == null) throw bad("each rule is an object.");
            ReflexRule rule = new ReflexRule();
            object region; r.TryGetValue("region", out region);
            rule.Region = FrameRequest.ParseFractions(region, "region");
            if (rule.Region == null) throw bad("a region is required.");
            object metric; r.TryGetValue("metric", out metric);
            rule.Metric = Convert.ToString(metric);
            if (rule.Metric != "mean" && rule.Metric != "mean_x" && rule.Metric != "changed") throw bad("metric is mean, mean_x or changed.");
            object op; r.TryGetValue("op", out op);
            string o = Convert.ToString(op);
            if (o != "<" && o != ">") throw bad("the comparison is < or >.");
            rule.Above = o == ">";
            object value; r.TryGetValue("value", out value);
            try { rule.Threshold = Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture); } catch { throw bad("the value is a number from 0 to 1."); }
            if (double.IsNaN(rule.Threshold) || rule.Threshold < 0 || rule.Threshold > 1) throw bad("the value is a number from 0 to 1.");
            object action; r.TryGetValue("action", out action);
            string a = Convert.ToString(action);
            if (a != "tap" && a != "hold") throw bad("the action is tap or hold.");
            rule.Tap = a == "tap";
            object key; r.TryGetValue("key", out key);
            rule.KeyName = Convert.ToString(key).Trim().ToLowerInvariant();
            if (rule.KeyName.IndexOf('+') >= 0) throw bad("one key per rule.");
            foreach (ushort vk in HoldPolicy.ParseKeys(rule.KeyName, vkOf)) rule.Key = vk;
            object ms; r.TryGetValue("ms", out ms);
            rule.Ms = ms == null ? 80 : Convert.ToInt32(ms);
            if (rule.Tap && (rule.Ms < 20 || rule.Ms > 2000)) throw bad("a tap lasts 20 to 2000 ms.");
            return rule;
        }

        // Mean luma (0..1), the brightness-weighted centre across the region
        // (0..1, left to right) and a 24 x 14 luma sample for change.
        internal static double[] Sample(Bitmap frame, double[] region, out double mean, out double meanX) {
            const int cols = 24, rows = 14;
            double[] luma = new double[cols * rows];
            int x0 = (int)(region[0] * frame.Width), y0 = (int)(region[1] * frame.Height);
            int w = Math.Max(1, (int)(region[2] * frame.Width)), h = Math.Max(1, (int)(region[3] * frame.Height));
            double sum = 0, weighted = 0;
            for (int r = 0; r < rows; r++)
                for (int c = 0; c < cols; c++) {
                    int px = Math.Min(frame.Width - 1, x0 + (int)((c + 0.5) * w / cols)), py = Math.Min(frame.Height - 1, y0 + (int)((r + 0.5) * h / rows));
                    Color p = frame.GetPixel(px, py);
                    double l = (0.299 * p.R + 0.587 * p.G + 0.114 * p.B) / 255.0;
                    luma[r * cols + c] = l; sum += l; weighted += l * (c + 0.5) / cols;
                }
            mean = sum / luma.Length;
            meanX = sum > 0 ? weighted / sum : 0.5;
            return luma;
        }

        internal static double Changed(double[] now, double[] before) {
            if (before == null) return 0;
            int n = 0;
            for (int i = 0; i < now.Length; i++) if (Math.Abs(now[i] - before[i]) > 25 / 255.0) n++;
            return (double)n / now.Length;
        }
    }

    internal sealed class ReflexRunner {
        readonly Func<Bitmap> capture;
        readonly Action<ushort> keyDown, keyUp;
        readonly Func<string> fence;            // null, "control_stopped" or another code
        readonly Func<bool> sameWindow;
        readonly Func<long> now;
        readonly Action<int> sleep;
        internal ReflexRunner(Func<Bitmap> capture, Action<ushort> keyDown, Action<ushort> keyUp, Func<string> fence, Func<bool> sameWindow, Func<long> now, Action<int> sleep) {
            this.capture = capture; this.keyDown = keyDown; this.keyUp = keyUp; this.fence = fence; this.sameWindow = sameWindow; this.now = now; this.sleep = sleep;
        }

        // Runs the rules for ms at hz with baseKeys held throughout. Every key
        // this run put down is lifted before it returns or throws.
        internal Dictionary<string, object> Run(List<ReflexRule> rules, HashSet<ushort> baseKeys, long ms, int hz) {
            HashSet<ushort> down = new HashSet<ushort>();
            Dictionary<string, object> res = new Dictionary<string, object>();
            long start = now(), period = 1000 / hz;
            int ticks = 0, decided = 0, captureFailures = 0, misses = 0;
            string ended = "deadline";
            try {
                foreach (ushort vk in baseKeys) { keyDown(vk); down.Add(vk); }
                while (true) {
                    long t = now() - start;
                    if (t >= ms) break;
                    string code;
                    try { code = fence(); } catch { code = "unavailable"; }
                    if (code == "control_stopped") { ended = "stopped"; break; }
                    if (code != null) { ended = "fence_" + code; break; }
                    if (!sameWindow()) { if (++misses >= 2) { ended = "focus_lost"; break; } } else misses = 0;
                    // Taps end on the clock, whatever the next frame says.
                    foreach (ReflexRule r in rules)
                        if (r.Tap && r.Down && t >= r.UpAt) { r.Down = false; if (!baseKeys.Contains(r.Key)) { keyUp(r.Key); down.Remove(r.Key); } r.ReadyAt = t + r.Ms; }
                    ticks++;
                    Bitmap frame = null;
                    try { frame = capture(); } catch { frame = null; }
                    if (frame == null) {
                        // No picture, no decision; several in a row end the run.
                        if (++captureFailures >= ReflexPolicy.MaxCaptureFailures) { ended = "capture_failed"; break; }
                    } else {
                        captureFailures = 0; decided++;
                        using (frame) {
                            foreach (ReflexRule r in rules) {
                                double mean, meanX;
                                double[] sample = ReflexPolicy.Sample(frame, r.Region, out mean, out meanX);
                                double[] before = r.Previous;
                                double v = r.Metric == "mean" ? mean : r.Metric == "mean_x" ? meanX : ReflexPolicy.Changed(sample, before);
                                r.Previous = sample;
                                // The first frame has nothing to compare with.
                                bool hit = r.Metric == "changed" && before == null ? false : (r.Above ? v > r.Threshold : v < r.Threshold);
                                if (r.Tap) {
                                    if (hit && !r.Down && t >= r.ReadyAt) {
                                        if (!down.Contains(r.Key)) { keyDown(r.Key); down.Add(r.Key); }
                                        r.Down = true; r.UpAt = t + r.Ms; r.Fired++;
                                        if (r.FirstMs < 0) r.FirstMs = t; r.LastMs = t;
                                    }
                                } else if (hit != r.Down) {
                                    r.Down = hit;
                                    if (hit) { if (!down.Contains(r.Key)) { keyDown(r.Key); down.Add(r.Key); } r.Fired++; if (r.FirstMs < 0) r.FirstMs = t; r.LastMs = t; }
                                    else if (!baseKeys.Contains(r.Key) && !OtherHolds(rules, r)) { keyUp(r.Key); down.Remove(r.Key); }
                                }
                            }
                        }
                    }
                    // Sleep to the next tick, or to the earliest tap's end if
                    // sooner, so a tap lasts its ms rather than whole ticks.
                    long elapsed = now() - start, next = (long)ticks * period - elapsed;
                    foreach (ReflexRule r in rules) if (r.Tap && r.Down) next = Math.Min(next, r.UpAt - elapsed);
                    if (next > 0) sleep((int)Math.Min(next, ms - elapsed + 1));
                }
            } finally {
                foreach (ushort vk in down) { try { keyUp(vk); } catch { } }
            }
            long took = now() - start;
            res["ended"] = ended;
            res["ms"] = took;
            res["ticks"] = ticks;
            res["frames_decided"] = decided;
            res["achieved_hz"] = took > 0 ? Math.Round(decided * 1000.0 / took, 1) : 0;
            List<object> fired = new List<object>();
            foreach (ReflexRule r in rules) {
                Dictionary<string, object> f = new Dictionary<string, object>();
                f["key"] = r.KeyName; f["fired"] = r.Fired;
                if (r.FirstMs >= 0) { f["first_ms"] = r.FirstMs; f["last_ms"] = r.LastMs; }
                fired.Add(f);
            }
            res["rules"] = fired;
            return res;
        }

        static bool OtherHolds(List<ReflexRule> rules, ReflexRule self) {
            foreach (ReflexRule r in rules) if (r != self && r.Key == self.Key && r.Down) return true;
            return false;
        }
    }
}
