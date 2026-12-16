using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Collections.Generic;
using System.Reflection;

// Frame options of a filmed key burst, on the real host's code: chosen
// moments, crop and HUD rectangles, per-frame figures, and 16-cell sheets.
// No window, no capture, no input.
class FrameOptionsTests {
    static Assembly host;
    static object Call(string type, string name, params object[] args) {
        var m = host.GetType("Axon." + type, true).GetMethod(name, BindingFlags.Static | BindingFlags.NonPublic);
        try { return m.Invoke(null, args); } catch (TargetInvocationException e) { throw e.InnerException; }
    }
    static void Refuses(Action a, string what) {
        try { a(); } catch (Exception e) { if (e.GetType().Name == "AxonError") return; throw; }
        throw new Exception("accepted " + what);
    }
    static Bitmap Solid(int w, int h, Color c) { var b = new Bitmap(w, h, PixelFormat.Format24bppRgb); using (var g = Graphics.FromImage(b)) g.Clear(c); return b; }

    static int Main(string[] args) {
        try {
            host = Assembly.LoadFrom(args[0]);
            var at = (long[])Call("FrameRequest", "ParseAt", "500, 2000,3500", 4000L);
            if (at.Length != 3 || at[0] != 500 || at[2] != 3500) throw new Exception("at parse");
            if (Call("FrameRequest", "ParseAt", "", 4000L) != null) throw new Exception("empty at");
            Refuses(() => Call("FrameRequest", "ParseAt", "500,400", 4000L), "falling moments");
            Refuses(() => Call("FrameRequest", "ParseAt", "500,500", 4000L), "repeated moment");
            Refuses(() => Call("FrameRequest", "ParseAt", "4001", 4000L), "moment after the end");
            Refuses(() => Call("FrameRequest", "ParseAt", "-5", 4000L), "negative moment");
            Refuses(() => Call("FrameRequest", "ParseAt", "1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17", 4000L), "17 moments");
            var crop = (double[])Call("FrameRequest", "ParseFractions", new object[] { 0.01, 0.04, "0.3", 0.2 }, "crop");
            if (Math.Abs(crop[0] - 0.01) > 1e-9 || Math.Abs(crop[2] - 0.3) > 1e-9) throw new Exception("fractions parse");
            if (Call("FrameRequest", "ParseFractions", null, "crop") != null) throw new Exception("no crop");
            Refuses(() => Call("FrameRequest", "ParseFractions", new object[] { 0.1, 0.1, 0.3 }, "crop"), "three numbers");
            Refuses(() => Call("FrameRequest", "ParseFractions", new object[] { 0.9, 0, 0.2, 0.1 }, "crop"), "a crop past the right edge");
            Refuses(() => Call("FrameRequest", "ParseFractions", new object[] { 0.1, 0.1, 0, 0.1 }, "crop"), "an empty crop");
            Refuses(() => Call("FrameRequest", "ParseFractions", "0,0,1,1", "crop"), "a string");

            // Even spacing keeps its old moments; chosen moments are capped just before release.
            if ((long)Call("BurstRecorder", "Due", 0, 4, 4000L, null) != 1000 || (long)Call("BurstRecorder", "Due", 3, 4, 4000L, null) != 3960) throw new Exception("even spacing");
            if ((long)Call("BurstRecorder", "Due", 1, 2, 4000L, new long[] { 500, 4000 }) != 3960) throw new Exception("chosen moment at the end");

            using (var black = Solid(320, 180, Color.Black)) using (var white = Solid(320, 180, Color.White)) {
                var args1 = new object[] { black, null, null };
                var first = (double[])Call("FrameSheet", "Figures", args1);
                if (first[0] != 0 || first[1] != -1) throw new Exception("first frame figures " + first[0] + " " + first[1]);
                var args2 = new object[] { white, args1[2], null };
                var second = (double[])Call("FrameSheet", "Figures", args2);
                if (second[0] != 1 || second[1] != 1) throw new Exception("changed frame figures " + second[0] + " " + second[1]);
                var args3 = new object[] { white, args2[2], null };
                if (((double[])Call("FrameSheet", "Figures", args3))[1] != 0) throw new Exception("still frame figures");

                // A crop is cut and widened to the cell; a HUD inset lands in the bottom-right corner.
                using (var scene = Solid(400, 200, Color.Blue)) {
                    using (var g = Graphics.FromImage(scene)) g.FillRectangle(Brushes.Red, 0, 0, 40, 20);
                    using (var cut = (Bitmap)Call("FrameSheet", "Cut", scene, new double[] { 0.5, 0.5, 0.5, 0.5 }, new double[] { 0, 0, 0.1, 0.1 }, 300)) {
                        if (cut.Width != 300) throw new Exception("cut width " + cut.Width);
                        if (cut.GetPixel(5, 5).B < 200) throw new Exception("crop shows the wrong part");
                        Color inset = cut.GetPixel(cut.Width - 20, cut.Height - 12);
                        if (inset.R < 200 || inset.B > 60) throw new Exception("HUD inset missing: " + inset);
                    }
                }
            }

            // Sixteen frames tile four across.
            var frameType = host.GetType("Axon.SheetFrame", true);
            var list = (System.Collections.IList)Activator.CreateInstance(typeof(List<>).MakeGenericType(frameType));
            for (int i = 0; i < 16; i++) { var fr = Activator.CreateInstance(frameType, true); frameType.GetField("Image", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(fr, Solid(160, 90, Color.Gray)); list.Add(fr); }
            var sheet = (Dictionary<string, object>)Call("FrameSheet", "Compose", list, 70);
            if ((int)sheet["cells"] != 16 || (int)sheet["columns"] != 4) throw new Exception("16-cell sheet: " + sheet["cells"] + " cells, " + sheet["columns"] + " columns");
            if ((int)host.GetType("Axon.FrameSheet", true).GetField("MaxFrames", BindingFlags.Static | BindingFlags.NonPublic).GetValue(null) != 16) throw new Exception("MaxFrames");
            // first/then take one key: Esc and ordinary keys, never a chord, a burst or a modifier.
            if ((ushort)Call("Program", "BurstTapKey", "esc", "then") != 0x1B || (ushort)Call("Program", "BurstTapKey", "p", "first") != 0x50) throw new Exception("tap key");
            if ((ushort)Call("Program", "BurstTapKey", "", "then") != 0) throw new Exception("empty tap key");
            foreach (string bad in new[] { "ctrl", "alt", "win", "w+a", "w:100", "esc,p" })
                Refuses(() => Call("Program", "BurstTapKey", bad, "then"), "tap key " + bad);
            Console.WriteLine("frame options checks passed; no input APIs used");
            return 0;
        } catch (Exception e) { Console.WriteLine("FAIL: " + e); return 1; }
    }
}
