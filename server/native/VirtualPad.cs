// Virtual Xbox 360 controller through the ViGEmBus driver.
//
// Talks to the bus directly with DeviceIoControl, using the interface from
// ViGEmClient's BusShared.h and Common.h (MIT). No client DLL is shipped.
// The bus unplugs every pad owned by a handle when that handle closes, so a
// crashed host never leaves a pad plugged in.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

internal sealed class VirtualPad : IDisposable
{
    // {96E42B22-F5E9-42F8-B043-ED0F932F014F} GUID_DEVINTERFACE_BUSENUM_VIGEM
    internal static readonly Guid BusInterface = new Guid("96E42B22-F5E9-42F8-B043-ED0F932F014F");
    internal const uint CommonVersion = 0x0001;
    const uint DeviceBusExtender = 0x2A;
    const int MaxSerial = 16;

    internal static uint Ioctl(uint function, bool read)
    {
        uint access = read ? 3u : 2u; // FILE_READ_DATA | FILE_WRITE_DATA, or FILE_WRITE_DATA
        return (DeviceBusExtender << 16) | (access << 14) | (function << 2); // METHOD_BUFFERED = 0
    }
    internal static readonly uint IoctlPlugin = Ioctl(0x801, false);
    internal static readonly uint IoctlUnplug = Ioctl(0x802, false);
    internal static readonly uint IoctlCheckVersion = Ioctl(0x803, false);
    internal static readonly uint IoctlWaitReady = Ioctl(0x804, false);
    internal static readonly uint IoctlXusbSubmit = Ioctl(0x801 + 0x201, false);

    // XUSB_GAMEPAD button bits from Common.h.
    internal static ushort ButtonBit(string name)
    {
        switch (name)
        {
            case "up": return 0x0001;
            case "down": return 0x0002;
            case "left": return 0x0004;
            case "right": return 0x0008;
            case "start": return 0x0010;
            case "back": return 0x0020;
            case "ls": return 0x0040;
            case "rs": return 0x0080;
            case "lb": return 0x0100;
            case "rb": return 0x0200;
            case "guide": return 0x0400;
            case "a": return 0x1000;
            case "b": return 0x2000;
            case "x": return 0x4000;
            case "y": return 0x8000;
            default: return 0;
        }
    }

    internal struct State
    {
        public ushort Buttons;
        public byte LeftTrigger, RightTrigger;
        public short LX, LY, RX, RY;
    }

    // XUSB_SUBMIT_REPORT: Size, SerialNo, XUSB_REPORT (12 bytes) = 20 bytes.
    internal static byte[] SubmitBytes(uint serial, State s)
    {
        var b = new byte[20];
        BitConverter.GetBytes(20u).CopyTo(b, 0);
        BitConverter.GetBytes(serial).CopyTo(b, 4);
        BitConverter.GetBytes(s.Buttons).CopyTo(b, 8);
        b[10] = s.LeftTrigger;
        b[11] = s.RightTrigger;
        BitConverter.GetBytes(s.LX).CopyTo(b, 12);
        BitConverter.GetBytes(s.LY).CopyTo(b, 14);
        BitConverter.GetBytes(s.RX).CopyTo(b, 16);
        BitConverter.GetBytes(s.RY).CopyTo(b, 18);
        return b;
    }

    // VIGEM_PLUGIN_TARGET: Size, SerialNo, TargetType (Xbox360Wired = 0), VendorId, ProductId = 16 bytes.
    internal static byte[] PluginBytes(uint serial)
    {
        var b = new byte[16];
        BitConverter.GetBytes(16u).CopyTo(b, 0);
        BitConverter.GetBytes(serial).CopyTo(b, 4);
        BitConverter.GetBytes(0u).CopyTo(b, 8);
        BitConverter.GetBytes((ushort)0x045E).CopyTo(b, 12);
        BitConverter.GetBytes((ushort)0x028E).CopyTo(b, 14);
        return b;
    }

    internal static byte[] SizeSerial(uint value)
    {
        var b = new byte[8];
        BitConverter.GetBytes(8u).CopyTo(b, 0);
        BitConverter.GetBytes(value).CopyTo(b, 4);
        return b;
    }

    // Stick values arrive as -1..1 and triggers as 0..1.
    internal static short Axis(double v)
    {
        if (double.IsNaN(v)) return 0;
        v = Math.Max(-1, Math.Min(1, v));
        return (short)Math.Round(v < 0 ? v * 32768 : v * 32767);
    }
    internal static byte Trigger(double v)
    {
        if (double.IsNaN(v)) return 0;
        return (byte)Math.Round(Math.Max(0, Math.Min(1, v)) * 255);
    }

    readonly SafeFileHandle bus;
    readonly uint serial;
    bool disposed;

    VirtualPad(SafeFileHandle bus, uint serial) { this.bus = bus; this.serial = serial; }

    internal uint Serial { get { return serial; } }

    // Returns null when the bus is present; otherwise a stable reason code.
    internal static string Unavailable()
    {
        string path = BusPath();
        if (path == null) return "gamepad_driver_missing";
        using (var h = OpenBus(path))
        {
            if (h.IsInvalid) return "gamepad_driver_unreachable";
            return Call(h, IoctlCheckVersion, SizeSerial(CommonVersion)) ? null : "gamepad_driver_incompatible";
        }
    }

    internal static VirtualPad Plug()
    {
        string path = BusPath();
        if (path == null) throw new InvalidOperationException("gamepad_driver_missing");
        var h = OpenBus(path);
        if (h.IsInvalid) { h.Dispose(); throw new InvalidOperationException("gamepad_driver_unreachable"); }
        if (!Call(h, IoctlCheckVersion, SizeSerial(CommonVersion))) { h.Dispose(); throw new InvalidOperationException("gamepad_driver_incompatible"); }
        for (uint s = 1; s <= MaxSerial; s++)
        {
            if (!Call(h, IoctlPlugin, PluginBytes(s))) continue;
            if (!Call(h, IoctlWaitReady, SizeSerial(s)) && Marshal.GetLastWin32Error() != 87)
            {
                Call(h, IoctlUnplug, SizeSerial(s));
                continue;
            }
            // A new pad shows stale stick values until a report differs from
            // the driver's last one, and an all-rest report does not: send an
            // unnoticeable nudge, then rest, so a game never reads a phantom stick.
            var pad = new VirtualPad(h, s);
            var nudge = new State(); nudge.LX = 1;
            pad.Submit(nudge);
            System.Threading.Thread.Sleep(20);
            pad.Submit(new State());
            return pad;
        }
        h.Dispose();
        throw new InvalidOperationException("gamepad_slots_full");
    }

    internal void Submit(State s)
    {
        if (disposed) throw new ObjectDisposedException("VirtualPad");
        if (!Call(bus, IoctlXusbSubmit, SubmitBytes(serial, s)))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "gamepad_submit_failed");
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        try { Call(bus, IoctlXusbSubmit, SubmitBytes(serial, new State())); } catch { }
        try { Call(bus, IoctlUnplug, SizeSerial(serial)); } catch { }
        bus.Dispose();
    }

    static bool Call(SafeFileHandle h, uint code, byte[] input)
    {
        uint got;
        return DeviceIoControl(h, code, input, (uint)input.Length, IntPtr.Zero, 0, out got, IntPtr.Zero);
    }

    static SafeFileHandle OpenBus(string path)
    {
        // GENERIC_READ | GENERIC_WRITE, share read/write, OPEN_EXISTING.
        return CreateFile(path, 0xC0000000, 3, IntPtr.Zero, 3, 0x80, IntPtr.Zero);
    }

    static string BusPath()
    {
        Guid g = BusInterface;
        IntPtr set = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, 0x12); // PRESENT | DEVICEINTERFACE
        if (set == new IntPtr(-1)) return null;
        try
        {
            var data = new SP_DEVICE_INTERFACE_DATA();
            data.cbSize = Marshal.SizeOf(typeof(SP_DEVICE_INTERFACE_DATA));
            if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, 0, ref data)) return null;
            uint need;
            SetupDiGetDeviceInterfaceDetail(set, ref data, IntPtr.Zero, 0, out need, IntPtr.Zero);
            if (need == 0) return null;
            IntPtr buf = Marshal.AllocHGlobal((int)need);
            try
            {
                Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6);
                if (!SetupDiGetDeviceInterfaceDetail(set, ref data, buf, need, out need, IntPtr.Zero)) return null;
                return Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + 4));
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        finally { SetupDiDestroyDeviceInfoList(set); }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }

    [DllImport("setupapi.dll", SetLastError = true)]
    static extern IntPtr SetupDiGetClassDevs(ref Guid classGuid, IntPtr enumerator, IntPtr parent, int flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr info, ref Guid g, int index, ref SP_DEVICE_INTERFACE_DATA data);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, uint size, out uint need, IntPtr info);
    [DllImport("setupapi.dll")]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] input, uint inSize, IntPtr output, uint outSize, out uint got, IntPtr overlapped);
}
