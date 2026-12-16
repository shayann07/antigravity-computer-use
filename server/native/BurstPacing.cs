// Frame pacing of the approved window during a timed burst, measured from
// outside the game: Windows Graphics Capture hands over each new frame the
// window shows, stamped with the time it reached the screen. No admin rights,
// no hook into the game. Frames arrive only when the picture changes, and never
// faster than the display refreshes. Built only when the WinRT metadata exists
// (WINRT_OCR); without it, pacing reports itself unavailable.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
#if WINRT_OCR
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
#endif

namespace Axon
{
    internal sealed class BurstPacing
    {
        readonly IntPtr window;
        readonly List<long> ticks = new List<long>();
        Thread worker;
        volatile bool stopping;
        readonly ManualResetEvent started = new ManualResetEvent(false);
        internal string Error;

        internal BurstPacing(IntPtr window) { this.window = window; }

        internal void Start(int waitMs)
        {
            worker = new Thread(Run);
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            started.WaitOne(waitMs);
        }

        // Present times in 100 ns ticks, oldest first.
        internal List<long> Stop()
        {
            stopping = true;
            if (worker != null && !worker.Join(3000) && Error == null) Error = "the capture did not stop in time";
            lock (ticks) return new List<long>(ticks);
        }

        void Run()
        {
#if WINRT_OCR
            try
            {
                IntPtr dev, ctx; int level;
                int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out dev, out level, out ctx);
                if (hr < 0) hr = D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out dev, out level, out ctx);
                Marshal.ThrowExceptionForHR(hr);
                Guid dxgiId = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c"); IntPtr dxgi;
                Marshal.ThrowExceptionForHR(Marshal.QueryInterface(dev, ref dxgiId, out dxgi));
                IntPtr inspectable; Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out inspectable));
                IDirect3DDevice device = (IDirect3DDevice)Marshal.GetObjectForIUnknown(inspectable);
                IntPtr name; WindowsCreateString("Windows.Graphics.Capture.GraphicsCaptureItem", 44, out name);
                Guid interopId = typeof(IGraphicsCaptureItemInterop).GUID; IntPtr factory;
                Marshal.ThrowExceptionForHR(RoGetActivationFactory(name, ref interopId, out factory));
                IGraphicsCaptureItemInterop interop = (IGraphicsCaptureItemInterop)Marshal.GetObjectForIUnknown(factory);
                Guid itemId = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
                GraphicsCaptureItem item = (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(interop.CreateForWindow(window, ref itemId));
                using (Direct3D11CaptureFramePool pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, item.Size))
                using (GraphicsCaptureSession session = pool.CreateCaptureSession(item))
                {
                    try { session.IsCursorCaptureEnabled = false; } catch { }
                    // The yellow capture border would show in the game; Windows
                    // 11 lets a desktop app turn it off. Older builds keep it.
                    try { session.IsBorderRequired = false; } catch { }
                    session.StartCapture();
                    started.Set();
                    // The installed metadata predates C# event support for
                    // WinRT here, so the pool is drained by polling, every 1 ms.
                    while (!stopping)
                    {
                        Direct3D11CaptureFrame frame = pool.TryGetNextFrame();
                        if (frame == null) { Thread.Sleep(1); continue; }
                        lock (ticks) ticks.Add(frame.SystemRelativeTime.Ticks);
                        frame.Dispose();
                    }
                }
            }
            catch (Exception e) { Error = "frame timing is not available here (" + e.GetType().Name + ")"; }
            finally { started.Set(); }
#else
            Error = "frame timing needs Windows Graphics Capture, which this build lacks";
            started.Set();
#endif
        }

        // Pacing figures from present times: average frame time, the 1 % low
        // (frame rate at the 99th-percentile frame time), frames over 33 ms
        // (below 30 fps) and the worst frame. Null with fewer than 3 frames.
        internal static Dictionary<string, object> Figures(List<long> ticks)
        {
            if (ticks == null || ticks.Count < 3) return null;
            List<double> gaps = new List<double>();
            for (int i = 1; i < ticks.Count; i++) gaps.Add((ticks[i] - ticks[i - 1]) / 10000.0);
            double sum = 0; int over = 0;
            foreach (double g in gaps) { sum += g; if (g > 33.4) over++; }
            List<double> sorted = new List<double>(gaps); sorted.Sort();
            double avg = sum / gaps.Count;
            double p99 = sorted[Math.Min(sorted.Count - 1, (int)Math.Ceiling(sorted.Count * 0.99) - 1)];
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["frames"] = ticks.Count;
            r["seconds"] = Math.Round((ticks[ticks.Count - 1] - ticks[0]) / 1e7, 2);
            r["avg_ms"] = Math.Round(avg, 1);
            r["avg_fps"] = Math.Round(1000.0 / avg, 1);
            r["low_1pct_fps"] = Math.Round(1000.0 / p99, 1);
            r["worst_ms"] = Math.Round(sorted[sorted.Count - 1], 1);
            r["over_33ms"] = over;
            return r;
        }

#if WINRT_OCR
        [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IGraphicsCaptureItemInterop { IntPtr CreateForWindow(IntPtr window, ref Guid iid); IntPtr CreateForMonitor(IntPtr monitor, ref Guid iid); }
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);
        [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr inspectable);
        [DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr cls, ref Guid iid, out IntPtr factory);
        [DllImport("combase.dll")] static extern int WindowsCreateString([MarshalAs(UnmanagedType.LPWStr)] string s, int length, out IntPtr hstring);
#endif
    }
}
