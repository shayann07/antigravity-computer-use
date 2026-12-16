// The approved window's newest frame from Windows Graphics Capture, read back
// from the GPU and drawn straight into a caller's canvas. It is much cheaper
// than copying the screen, so a burst video keeps its frame rate inside a busy
// game. Only that window's own pixels are captured, even when it is covered.
// Built only when the WinRT metadata exists (WINRT_OCR); without it, Open
// returns null and the caller copies the screen as before.
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
#if WINRT_OCR
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
#endif

namespace Axon
{
    internal sealed class WindowFrames : IDisposable
    {
#if WINRT_OCR
        IntPtr dev, ctx, staging;
        int stagingW, stagingH;
        Direct3D11CaptureFramePool pool;
        GraphicsCaptureSession session;
        Direct3D11CaptureFrame latest;

        internal int Width { get; private set; }
        internal int Height { get; private set; }

        WindowFrames() { }

        // Starts capturing and waits up to waitMs for the first frame. Null
        // when capture is unavailable or no frame arrived.
        internal static WindowFrames Open(IntPtr window, int waitMs)
        {
            WindowFrames f = new WindowFrames();
            try
            {
                f.Start(window);
                long until = Environment.TickCount + waitMs;
                while (!f.Drain() && Environment.TickCount < until) Thread.Sleep(2);
                if (f.latest == null) { f.Dispose(); return null; }
                return f;
            }
            catch { f.Dispose(); return null; }
        }

        void Start(IntPtr window)
        {
            int level;
            int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out dev, out level, out ctx);
            if (hr < 0) hr = D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out dev, out level, out ctx);
            Marshal.ThrowExceptionForHR(hr);
            Guid dxgiId = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c"); IntPtr dxgi;
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(dev, ref dxgiId, out dxgi));
            IntPtr inspectable;
            try { Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out inspectable)); }
            finally { Marshal.Release(dxgi); }
            IDirect3DDevice device = (IDirect3DDevice)Marshal.GetObjectForIUnknown(inspectable);
            Marshal.Release(inspectable);
            IntPtr name; WindowsCreateString("Windows.Graphics.Capture.GraphicsCaptureItem", 44, out name);
            Guid interopId = typeof(IGraphicsCaptureItemInterop).GUID; IntPtr factory;
            try { Marshal.ThrowExceptionForHR(RoGetActivationFactory(name, ref interopId, out factory)); }
            finally { WindowsDeleteString(name); }
            IGraphicsCaptureItemInterop interop = (IGraphicsCaptureItemInterop)Marshal.GetObjectForIUnknown(factory);
            Marshal.Release(factory);
            Guid itemId = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
            IntPtr itemPtr = interop.CreateForWindow(window, ref itemId);
            GraphicsCaptureItem item = (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(itemPtr);
            Marshal.Release(itemPtr);
            pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, item.Size);
            session = pool.CreateCaptureSession(item);
            try { session.IsCursorCaptureEnabled = false; } catch { }
            try { session.IsBorderRequired = false; } catch { }
            session.StartCapture();
        }

        // Keeps only the newest waiting frame. True when one arrived.
        bool Drain()
        {
            bool got = false;
            while (true)
            {
                Direct3D11CaptureFrame next = pool.TryGetNextFrame();
                if (next == null) return got;
                if (latest != null) latest.Dispose();
                latest = next; got = true;
                Width = latest.ContentSize.Width; Height = latest.ContentSize.Height;
            }
        }

        // Draws the newest frame (or the last one, when the window has not
        // changed) scaled into dest. False when there is nothing to draw.
        internal bool DrawLatest(Graphics g, Rectangle dest)
        {
            Drain();
            if (latest == null) return false;
            IntPtr tex = Texture(latest.Surface);
            try
            {
                uint[] desc = new uint[11];
                Call<GetDescFn>(tex, 10)(tex, desc);
                int w = (int)desc[0], h = (int)desc[1];
                if (staging == IntPtr.Zero || stagingW != w || stagingH != h)
                {
                    if (staging != IntPtr.Zero) { Marshal.Release(staging); staging = IntPtr.Zero; }
                    // Same size and format, readable by the CPU: usage staging,
                    // no bind flags, CPU read access.
                    uint[] sd = { (uint)w, (uint)h, 1, 1, desc[4], 1, 0, 3, 0, 0x20000, 0 };
                    Marshal.ThrowExceptionForHR(Call<CreateTexture2DFn>(dev, 5)(dev, sd, IntPtr.Zero, out staging));
                    stagingW = w; stagingH = h;
                }
                Call<CopyResourceFn>(ctx, 47)(ctx, staging, tex);
                Mapped m;
                Marshal.ThrowExceptionForHR(Call<MapFn>(ctx, 14)(ctx, staging, 0, 1, 0, out m));
                try
                {
                    int cw = Math.Min(w, Width), ch = Math.Min(h, Height);
                    if (cw <= 0 || ch <= 0) return false;
                    using (Bitmap view = new Bitmap(cw, ch, (int)m.RowPitch, PixelFormat.Format32bppRgb, m.Data))
                        g.DrawImage(view, dest);
                    return true;
                }
                finally { Call<UnmapFn>(ctx, 15)(ctx, staging, 0); }
            }
            finally { Marshal.Release(tex); }
        }

        static IntPtr Texture(IDirect3DSurface surface)
        {
            IDirect3DDxgiInterfaceAccess access = (IDirect3DDxgiInterfaceAccess)(object)surface;
            Guid texId = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
            return access.GetInterface(ref texId);
        }

        public void Dispose()
        {
            if (latest != null) { latest.Dispose(); latest = null; }
            if (session != null) { session.Dispose(); session = null; }
            if (pool != null) { pool.Dispose(); pool = null; }
            if (staging != IntPtr.Zero) { Marshal.Release(staging); staging = IntPtr.Zero; }
            if (ctx != IntPtr.Zero) { Marshal.Release(ctx); ctx = IntPtr.Zero; }
            if (dev != IntPtr.Zero) { Marshal.Release(dev); dev = IntPtr.Zero; }
        }

        static T Call<T>(IntPtr obj, int slot) where T : class
        {
            IntPtr vtbl = Marshal.ReadIntPtr(obj);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size), typeof(T));
        }

        [StructLayout(LayoutKind.Sequential)] struct Mapped { public IntPtr Data; public uint RowPitch, DepthPitch; }
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GetDescFn(IntPtr self, [Out] uint[] desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateTexture2DFn(IntPtr self, uint[] desc, IntPtr data, out IntPtr texture);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void CopyResourceFn(IntPtr self, IntPtr dst, IntPtr src);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MapFn(IntPtr self, IntPtr resource, uint sub, int type, uint flags, out Mapped mapped);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void UnmapFn(IntPtr self, IntPtr resource, uint sub);

        [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IDirect3DDxgiInterfaceAccess { IntPtr GetInterface(ref Guid iid); }
        [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IGraphicsCaptureItemInterop { IntPtr CreateForWindow(IntPtr window, ref Guid iid); IntPtr CreateForMonitor(IntPtr monitor, ref Guid iid); }
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);
        [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr inspectable);
        [DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr cls, ref Guid iid, out IntPtr factory);
        [DllImport("combase.dll")] static extern int WindowsCreateString([MarshalAs(UnmanagedType.LPWStr)] string s, int length, out IntPtr hstring);
        [DllImport("combase.dll")] static extern int WindowsDeleteString(IntPtr hstring);
#else
        internal int Width { get { return 0; } }
        internal int Height { get { return 0; } }
        internal static WindowFrames Open(IntPtr window, int waitMs) { return null; }
        internal bool DrawLatest(Graphics g, Rectangle dest) { return false; }
        public void Dispose() { }
#endif
    }
}
