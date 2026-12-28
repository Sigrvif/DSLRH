/**
 * The C# source of the Windows helper, compiled once by the machine's own
 * `csc.exe` (.NET Framework 4, present on every Windows 10) into the DSH
 * cache. The machine never receives a binary from the archive: it receives
 * this text, compiles it, and runs it. The helper is thin and mechanical —
 * launch, window policy, UI Automation reads and actions, posted keys,
 * `PrintWindow` capture — and speaks one JSON line per request over its
 * pipes. Written against C# 5, the dialect `csc.exe` speaks: no string
 * interpolation, no null-conditional operators, and every optional pattern
 * taken through `TryGetCurrentPattern`.
 * @module
 */

/**
 * The helper's source, as it is written to the cache and compiled.
 * @returns the C# text, with every string literal intact.
 */
export const HELPER_SOURCE = String.raw`// The DSLRH app-runner helper: it keeps the model's programs behind the
// window policy (never activated, at the bottom of the stack), reads their
// UI over UI Automation, posts input to their windows without ever touching
// the system input queue, and captures them with PrintWindow. One JSON line
// in, one JSON line out. Compiled by the machine's own csc.exe.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace Dsh.AppRunner
{
    sealed class Aid : Exception
    {
        public Aid(string message) : base(message) { }
    }

    static class Helper
    {
        static readonly object Gate = new object();
        static readonly object OutGate = new object();
        static readonly HashSet<int> Tracked = new HashSet<int>();
        static readonly HashSet<int> TakenPids = new HashSet<int>();
        static IntPtr LastUserForeground = IntPtr.Zero;
        static long LastRestoreTicks = 0;
        static volatile bool InInvoke = false;
        // The hook's callback is kept in a field: a delegate the collector can
        // always reach is the only thing keeping the native callback alive.
        static readonly WinEventProc EventCallback = OnWindowEvent;
        static Stream OutStream;
        static uint PumpThread;
        static int CurrentPid = Process.GetCurrentProcess().Id;

        // ---- JSON: one recursive-descent parser and one writer, so the
        // helper references nothing beyond the Framework assemblies. ----

        static int Pos;

        static void SkipSpaces(string text)
        {
            while (Pos < text.Length)
            {
                char c = text[Pos];
                if (c != ' ' && c != '\t' && c != '\r' && c != '\n') break;
                Pos++;
            }
        }

        static char Peek(string text)
        {
            if (Pos >= text.Length) throw new Aid("The request line ends in the middle.");
            return text[Pos];
        }

        public static object Parse(string text)
        {
            Pos = 0;
            SkipSpaces(text);
            object value = ParseValue(text);
            SkipSpaces(text);
            if (Pos != text.Length) throw new Aid("The request line carries more than one value.");
            return value;
        }

        static object ParseValue(string text)
        {
            SkipSpaces(text);
            char c = Peek(text);
            if (c == '{') return ParseObject(text);
            if (c == '[') return ParseArray(text);
            if (c == '"') return ParseString(text);
            if (text.IndexOf("true", Pos, StringComparison.Ordinal) == Pos) { Pos += 4; return true; }
            if (text.IndexOf("false", Pos, StringComparison.Ordinal) == Pos) { Pos += 5; return false; }
            if (text.IndexOf("null", Pos, StringComparison.Ordinal) == Pos) { Pos += 4; return null; }
            return ParseNumber(text);
        }

        static object ParseObject(string text)
        {
            Pos++;
            var map = new Dictionary<string, object>();
            SkipSpaces(text);
            if (Peek(text) == '}') { Pos++; return map; }
            while (true)
            {
                SkipSpaces(text);
                if (Peek(text) != '"') throw new Aid("An object member has no name.");
                string name = ParseString(text);
                SkipSpaces(text);
                if (Peek(text) != ':') throw new Aid("An object member has no colon.");
                Pos++;
                map[name] = ParseValue(text);
                SkipSpaces(text);
                char c = Peek(text);
                Pos++;
                if (c == '}') return map;
                if (c != ',') throw new Aid("An object member has no comma.");
            }
        }

        static object ParseArray(string text)
        {
            Pos++;
            var list = new List<object>();
            SkipSpaces(text);
            if (Peek(text) == ']') { Pos++; return list; }
            while (true)
            {
                list.Add(ParseValue(text));
                SkipSpaces(text);
                char c = Peek(text);
                Pos++;
                if (c == ']') return list;
                if (c != ',') throw new Aid("An array member has no comma.");
            }
        }

        static object ParseNumber(string text)
        {
            int start = Pos;
            if (Peek(text) == '-') Pos++;
            bool whole = true;
            while (Pos < text.Length)
            {
                char c = text[Pos];
                if (c >= '0' && c <= '9') { Pos++; continue; }
                if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') { whole = false; Pos++; continue; }
                break;
            }
            string digits = text.Substring(start, Pos - start);
            if (digits.Length == 0) throw new Aid("A number has no digits.");
            if (whole)
            {
                long value;
                if (long.TryParse(digits, out value)) return value;
            }
            double real;
            if (double.TryParse(digits, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out real)) return real;
            throw new Aid("A number does not read back.");
        }

        static string ParseString(string text)
        {
            Pos++;
            var sb = new StringBuilder();
            while (true)
            {
                if (Pos >= text.Length) throw new Aid("A string never closes.");
                char c = text[Pos++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (Pos >= text.Length) throw new Aid("An escape never closes.");
                char e = text[Pos++];
                if (e == '"') sb.Append('"');
                else if (e == '\\') sb.Append('\\');
                else if (e == '/') sb.Append('/');
                else if (e == 'b') sb.Append('\b');
                else if (e == 'f') sb.Append('\f');
                else if (e == 'n') sb.Append('\n');
                else if (e == 'r') sb.Append('\r');
                else if (e == 't') sb.Append('\t');
                else if (e == 'u')
                {
                    if (Pos + 4 > text.Length) throw new Aid("A character escape is too short.");
                    sb.Append((char)Convert.ToInt32(text.Substring(Pos, 4), 16));
                    Pos += 4;
                }
                else throw new Aid("An escape is not one the format knows.");
            }
        }

        static void WriteString(StringBuilder sb, string value)
        {
            sb.Append('"');
            foreach (char c in value)
            {
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c == '\b') sb.Append("\\b");
                else if (c == '\f') sb.Append("\\f");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            sb.Append('"');
        }

        static void WriteValue(StringBuilder sb, object value)
        {
            if (value == null) { sb.Append("null"); return; }
            if (value is bool) { sb.Append((bool)value ? "true" : "false"); return; }
            if (value is long) { sb.Append(((long)value).ToString(System.Globalization.CultureInfo.InvariantCulture)); return; }
            if (value is int) { sb.Append(((int)value).ToString(System.Globalization.CultureInfo.InvariantCulture)); return; }
            if (value is double)
            {
                double d = (double)value;
                sb.Append(d.ToString("0.############", System.Globalization.CultureInfo.InvariantCulture));
                return;
            }
            if (value is string) { WriteString(sb, (string)value); return; }
            var map = value as Dictionary<string, object>;
            if (map != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (KeyValuePair<string, object> member in map)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, member.Key);
                    sb.Append(':');
                    WriteValue(sb, member.Value);
                }
                sb.Append('}');
                return;
            }
            var list = value as List<object>;
            if (list != null)
            {
                sb.Append('[');
                for (int i = 0; i < list.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    WriteValue(sb, list[i]);
                }
                sb.Append(']');
                return;
            }
            throw new Aid("A value of the reply has no way to be written.");
        }

        static Dictionary<string, object> Map()
        {
            return new Dictionary<string, object>();
        }

        static void Send(Dictionary<string, object> value)
        {
            var sb = new StringBuilder();
            WriteValue(sb, value);
            byte[] bytes = new UTF8Encoding(false).GetBytes(sb.ToString());
            lock (OutGate)
            {
                OutStream.Write(bytes, 0, bytes.Length);
                OutStream.WriteByte((byte)'\n');
                OutStream.Flush();
            }
        }

        static long Long(object value, string what)
        {
            if (value is long) return (long)value;
            if (value is double) return (long)Math.Round((double)value);
            throw new Aid("The " + what + " is not a number.");
        }

        static int Int(object value, string what)
        {
            long l = Long(value, what);
            if (l < -2147483648 || l > 2147483647) throw new Aid("The " + what + " does not fit.");
            return (int)l;
        }

        static string Text(object value, string what)
        {
            if (value is string) return (string)value;
            throw new Aid("The " + what + " is not a text.");
        }

        static bool Flag(Dictionary<string, object> args, string name)
        {
            if (!args.ContainsKey(name)) return false;
            return args[name] is bool && (bool)args[name];
        }

        static Dictionary<string, object> ArgMap(Dictionary<string, object> parent, string name)
        {
            if (!parent.ContainsKey(name)) return null;
            return parent[name] as Dictionary<string, object>;
        }

        static List<object> ArgList(Dictionary<string, object> parent, string name)
        {
            if (!parent.ContainsKey(name)) return null;
            return parent[name] as List<object>;
        }

        // ---- Win32: only what the policy, the input and the capture need. ----

        [StructLayout(LayoutKind.Sequential)]
        struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        struct GUITHREADINFO { public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT caret; }

        [StructLayout(LayoutKind.Sequential)]
        struct MSG { public IntPtr Hwnd; public uint Message; public IntPtr WParam; public IntPtr LParam; public uint Time; public int PtX; public int PtY; }

        [StructLayout(LayoutKind.Sequential)]
        struct BITMAPINFOHEADER
        {
            public uint Size; public int Width; public int Height; public short Planes; public short BitCount;
            public uint Compression; public uint SizeImage; public int XPels; public int YPels; public uint ClrUsed; public uint ClrImportant;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct BITMAPINFO { public BITMAPINFOHEADER Header; public uint Colors; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct PROCESSENTRY32
        {
            public uint Size;
            public uint Usage;
            public uint ProcessId;
            public IntPtr DefaultHeapId;
            public uint ModuleId;
            public uint Threads;
            public uint ParentProcessId;
            public int PriorityClass;
            public uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string ExeFile;
        }

        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
        [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, POINT point, uint flags);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern IntPtr SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr data);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint one, uint other, bool attach);
        [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr hwnd);
        [DllImport("user32.dll")] static extern short VkKeyScanW(char character);
        [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint from, uint to, IntPtr module, WinEventProc proc, uint process, uint thread, uint flags);
        [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32.dll")] static extern int GetMessage(out MSG message, IntPtr hwnd, uint from, uint to);
        [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread, uint message, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr64(IntPtr hwnd, int index);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetWindowLong32(IntPtr hwnd, int index);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr64(IntPtr hwnd, int index, IntPtr value);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] static extern int SetWindowLong32(IntPtr hwnd, int index, IntPtr value);
        [DllImport("user32.dll")] static extern IntPtr GetWindowDC(IntPtr hwnd);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO info, uint usage, out IntPtr bits, IntPtr section, uint offset);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
        [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr to, int x, int y, int w, int h, IntPtr from, int sx, int sy, uint rop);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);

        delegate bool EnumProc(IntPtr hwnd, IntPtr data);
        delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, long idObject, long idChild, uint thread, uint time);

        const int GWL_STYLE = -16, GWL_EXSTYLE = -20;
        const long WS_CAPTION = 0x00C00000, WS_THICKFRAME = 0x00040000, WS_DISABLED = 0x08000000;
        const long WS_EX_NOACTIVATE = 0x08000000;
        const int SW_SHOWNOACTIVATE = 4;
        const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_FRAMECHANGED = 0x0020;
        const uint WM_QUIT = 0x0012, WM_CLOSE = 0x0010, WM_KEYDOWN = 0x0100, WM_KEYUP = 0x0101, WM_CHAR = 0x0102, WM_UNDO = 0x0304, EM_SETMODIFY = 0x00B9;
        const uint WM_MOUSEMOVE = 0x0200, WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202;
        const uint WM_RBUTTONDOWN = 0x0204, WM_RBUTTONUP = 0x0205, WM_MBUTTONDOWN = 0x0207, WM_MBUTTONUP = 0x0208;
        const uint WM_MOUSEWHEEL = 0x020A, WM_MOUSEHWHEEL = 0x020E;
        const uint VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12;
        const uint SRCCOPY = 0x00CC0020, PW_RENDERFULLCONTENT = 2, DIB_RGB_COLORS = 0;
        const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
        const uint EVENT_OBJECT_CREATE = 0x8000, EVENT_OBJECT_SHOW = 0x8002, WINEVENT_OUTOFCONTEXT = 0;
        const uint GA_ROOT = 2;
        const uint TH32CS_SNAPPROCESS = 0x00000002;

        static IntPtr WindowLong(IntPtr hwnd, int index)
        {
            return IntPtr.Size == 8 ? GetWindowLongPtr64(hwnd, index) : new IntPtr(GetWindowLong32(hwnd, index));
        }

        static IntPtr WindowStyle(IntPtr hwnd)
        {
            return WindowLong(hwnd, GWL_EXSTYLE);
        }

        static long BaseStyle(IntPtr hwnd)
        {
            return WindowLong(hwnd, GWL_STYLE).ToInt64();
        }

        static void SetWindowStyle(IntPtr hwnd, IntPtr style)
        {
            if (IntPtr.Size == 8) SetWindowLongPtr64(hwnd, GWL_EXSTYLE, style);
            else SetWindowLong32(hwnd, GWL_EXSTYLE, style);
        }

        static string ClassOf(IntPtr hwnd)
        {
            var text = new StringBuilder(256);
            GetClassName(hwnd, text, 256);
            return text.ToString();
        }

        // System-internal hidden/message/IME/helper windows created by GDI+,
        // .NET WinForms, UIRibbon, COM, or IME threads. Never show, resize,
        // or return them as a program's primary window.
        static bool IsInternalClass(string cls)
        {
            if (cls == null || cls.Length == 0) return false;
            if (cls == "IME" || cls == "MSCTFIME UI" || cls == "GDI+ Hook Window Class"
                || cls == "UIRibbonStdCompMgr" || cls == "tooltips_class32"
                || cls == "ComboLBox" || cls == "SysShadow"
                || cls == "OleMainThreadWndClass" || cls == "CicMarshalWndClass")
                return true;
            if (cls.StartsWith(".NET-BroadcastEventWindow")) return true;
            return false;
        }

        // Console host windows belong to a wrapper or a terminal, never to the
        // GUI program the model asked to start; the driver reports them only
        // as a diagnostic and never returns one as a target.
        static bool IsConsoleClass(string cls)
        {
            return cls == "ConsoleWindowClass" || cls == "CASCADIA_HOSTING_WINDOW_CLASS" || cls == "PseudoConsoleWindow";
        }

        // The parent-process map of every live process, from a Toolhelp snapshot.
        static Dictionary<int, int> ProcessParents()
        {
            var parents = new Dictionary<int, int>();
            IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) return parents;
            try
            {
                PROCESSENTRY32 entry = new PROCESSENTRY32();
                entry.Size = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                if (Process32First(snapshot, ref entry))
                {
                    do { parents[(int)entry.ProcessId] = (int)entry.ParentProcessId; }
                    while (Process32Next(snapshot, ref entry));
                }
            }
            finally { CloseHandle(snapshot); }
            return parents;
        }

        // The process and every live descendant, including a child whose
        // launcher already exited (its process entry keeps the parent id).
        static HashSet<int> ProcessTree(int root)
        {
            var tree = new HashSet<int>();
            if (root <= 0) return tree;
            tree.Add(root);
            var parents = ProcessParents();
            bool changed = true;
            while (changed)
            {
                changed = false;
                foreach (KeyValuePair<int, int> pair in parents)
                {
                    if (!tree.Contains(pair.Key) && tree.Contains(pair.Value))
                    {
                        tree.Add(pair.Key);
                        changed = true;
                    }
                }
            }
            return tree;
        }

        // Every process the helper tracks, roots and descendants alike.
        static HashSet<int> TrackedProcesses()
        {
            var roots = new List<int>();
            lock (Gate) { foreach (int root in Tracked) roots.Add(root); }
            var all = new HashSet<int>();
            if (roots.Count == 0) return all;
            var parents = ProcessParents();
            foreach (int root in roots) all.Add(root);
            bool changed = true;
            while (changed)
            {
                changed = false;
                foreach (KeyValuePair<int, int> pair in parents)
                {
                    if (!all.Contains(pair.Key) && all.Contains(pair.Value))
                    {
                        all.Add(pair.Key);
                        changed = true;
                    }
                }
            }
            return all;
        }

        static bool IsAppWindow(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
            if (IsInternalClass(ClassOf(hwnd))) return false;
            long baseStyle = BaseStyle(hwnd);
            bool hasFrame = (baseStyle & WS_CAPTION) != 0 || (baseStyle & WS_THICKFRAME) != 0;
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) return false;
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            if (IsWindowVisible(hwnd)) return hasFrame || (w > 1 && h > 1);
            return hasFrame && (baseStyle & WS_DISABLED) == 0;
        }

        static bool IsPinnedTracked(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return false;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (!TrackedProcesses().Contains((int)pid)) return false;
            lock (Gate) { return !TakenPids.Contains((int)pid); }
        }

        // The window policy: never activated, at the bottom of the stack.
        static void ApplyPolicy(IntPtr hwnd, bool pinned)
        {
            long style = WindowStyle(hwnd).ToInt64();
            if (pinned) style |= WS_EX_NOACTIVATE;
            else style &= ~WS_EX_NOACTIVATE;
            SetWindowStyle(hwnd, new IntPtr(style));
            SetWindowPos(hwnd, pinned ? (IntPtr)1 : IntPtr.Zero, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        }

        static void PinProcessBottom(int pid)
        {
            foreach (IntPtr w in WindowsOf((uint)pid))
            {
                string cls = ClassOf(w);
                if (IsWindowVisible(w) && !IsInternalClass(cls) && !IsConsoleClass(cls)) ApplyPolicy(w, true);
            }
        }

        static void PinAllPinnedBottom()
        {
            List<int> pinnedPids = new List<int>();
            HashSet<int> tracked = TrackedProcesses();
            lock (Gate)
            {
                foreach (int pid in tracked)
                {
                    if (!TakenPids.Contains(pid)) pinnedPids.Add(pid);
                }
            }
            foreach (int pid in pinnedPids) PinProcessBottom(pid);
        }

        // Reclaims foreground for the user's window if a pinned tracked window
        // stole focus (e.g. classic Win32 menu expansion, modal dialog open,
        // or EndDialog dropping foreground to zero).
        static void RestoreForeground(IntPtr target)
        {
            if (target == IntPtr.Zero || !IsWindow(target) || !IsWindowVisible(target) || IsIconic(target)) return;
            if (IsPinnedTracked(target)) return;
            IntPtr cur = GetForegroundWindow();
            if (cur == target) return;
            long now = Environment.TickCount;
            if (Math.Abs(now - LastRestoreTicks) < 40) return;
            LastRestoreTicks = now;
            uint curPid = 0;
            uint curThread = cur != IntPtr.Zero ? GetWindowThreadProcessId(cur, out curPid) : 0;
            uint tgtPid = 0;
            uint tgtThread = GetWindowThreadProcessId(target, out tgtPid);
            uint mine = GetCurrentThreadId();
            bool a1 = curThread != 0 && curThread != mine && AttachThreadInput(mine, curThread, true);
            bool a2 = tgtThread != 0 && tgtThread != mine && tgtThread != curThread && AttachThreadInput(mine, tgtThread, true);
            try { SetForegroundWindow(target); }
            finally
            {
                if (a2) AttachThreadInput(mine, tgtThread, false);
                if (a1) AttachThreadInput(mine, curThread, false);
            }
        }

        // New windows of a tracked program: flagged at once, shown without
        // taking the foreground, at the bottom of the stack. Hidden system
        // message windows are ignored so they never become visible or get
        // chosen over the real application window. Also watches foreground
        // transitions so a pinned program that self-activates (Win32 menus,
        // modal dialogs) is pushed back immediately.
        static void OnWindowEvent(IntPtr hook, uint evt, IntPtr hwnd, long idObject, long idChild, uint thread, uint time)
        {
            // A callback the helper cannot survive is a callback that must not
            // throw: the window it names can be gone before this runs.
            try
            {
                if (hwnd == IntPtr.Zero) return;
                if (evt == EVENT_SYSTEM_FOREGROUND)
                {
                    uint fpid;
                    GetWindowThreadProcessId(hwnd, out fpid);
                    bool fTracked, fTaken;
                    fTracked = TrackedProcesses().Contains((int)fpid);
                    lock (Gate) { fTaken = TakenPids.Contains((int)fpid); }
                    if (!fTracked && (int)fpid != CurrentPid)
                    {
                        if (IsWindowVisible(hwnd)) LastUserForeground = hwnd;
                        return;
                    }
                    if (fTracked && !fTaken && !InInvoke)
                    {
                        PinProcessBottom((int)fpid);
                        RestoreForeground(LastUserForeground);
                        PinProcessBottom((int)fpid);
                    }
                    return;
                }
                if (idObject != 0) return;
                if (evt != EVENT_OBJECT_CREATE && evt != EVENT_OBJECT_SHOW) return;
                if (GetAncestor(hwnd, GA_ROOT) != hwnd) return;
                uint pid;
                GetWindowThreadProcessId(hwnd, out pid);
                string cls = ClassOf(hwnd);
                if (IsInternalClass(cls) || IsConsoleClass(cls)) return;
                bool known, taken;
                known = TrackedProcesses().Contains((int)pid);
                lock (Gate) { taken = TakenPids.Contains((int)pid); }
                if (!known || taken) return;
                long baseStyle = BaseStyle(hwnd);
                bool hasFrame = (baseStyle & WS_CAPTION) != 0 || (baseStyle & WS_THICKFRAME) != 0;
                if (evt == EVENT_OBJECT_CREATE)
                {
                    ApplyPolicy(hwnd, true);
                    // Only reveal framed app windows on create; hidden unframed
                    // popups/parking windows stay hidden until the app shows them.
                    if (hasFrame && (baseStyle & WS_DISABLED) == 0)
                        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    else
                        return;
                }
                else
                {
                    ApplyPolicy(hwnd, true);
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                }
                // A framed program window that laid itself out degenerate while
                // hidden gets a usable size, still at the bottom and never activated.
                RECT shown;
                if (hasFrame && IsWindowVisible(hwnd) && GetWindowRect(hwnd, out shown)
                    && shown.Right - shown.Left < 40 && shown.Bottom - shown.Top < 40)
                    SetWindowPos(hwnd, (IntPtr)1, 120, 120, 960, 640, SWP_NOACTIVATE | SWP_FRAMECHANGED);
                ApplyPolicy(hwnd, true);
                if (!InInvoke && IsPinnedTracked(GetForegroundWindow()))
                {
                    RestoreForeground(LastUserForeground);
                    ApplyPolicy(hwnd, true);
                }
            }
            catch (Exception) { }
        }

        static List<IntPtr> WindowsOf(uint pid)
        {
            var found = new List<IntPtr>();
            EnumWindows(delegate(IntPtr hwnd, IntPtr data)
            {
                uint owner;
                GetWindowThreadProcessId(hwnd, out owner);
                if (owner == pid) found.Add(hwnd);
                return true;
            }, IntPtr.Zero);
            return found;
        }

        static string TitleOf(IntPtr hwnd)
        {
            var text = new StringBuilder(512);
            GetWindowText(hwnd, text, 512);
            return text.ToString();
        }

        // The foreground window, as the operation left it.
        static Dictionary<string, object> FocusReport(IntPtr before)
        {
            IntPtr now = GetForegroundWindow();
            uint pid = 0;
            if (now != IntPtr.Zero)
            {
                uint owner;
                GetWindowThreadProcessId(now, out owner);
                pid = owner;
            }
            bool ours;
            ours = TrackedProcesses().Contains((int)pid) || (int)pid == CurrentPid;
            var report = Map();
            report["changed"] = now != before;
            report["pid"] = (long)pid;
            report["title"] = now == IntPtr.Zero ? "" : TitleOf(now);
            report["ours"] = ours;
            return report;
        }

        // ---- UI Automation: the tree, the one action, and the text. ----

        static string RefOf(AutomationElement element)
        {
            int[] id = element.GetRuntimeId();
            var sb = new StringBuilder("uia");
            for (int i = 0; i < id.Length; i++) sb.Append('-').Append(id[i]);
            return sb.ToString();
        }

        static string Truncate(string value, int most)
        {
            if (value == null) return "";
            return value.Length <= most ? value : value.Substring(0, most);
        }

        static List<object> StatesOf(AutomationElement element)
        {
            var states = new List<object>();
            if (!element.Current.IsEnabled) states.Add("disabled");
            if (element.Current.HasKeyboardFocus) states.Add("focused");
            object boxed;
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out boxed))
            {
                var toggle = boxed as TogglePattern;
                if (toggle != null && toggle.Current.ToggleState == ToggleState.On) states.Add("checked");
            }
            if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out boxed))
            {
                var spread = boxed as ExpandCollapsePattern;
                if (spread != null)
                {
                    if (spread.Current.ExpandCollapseState == ExpandCollapseState.Expanded) states.Add("expanded");
                    else if (spread.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) states.Add("collapsed");
                }
            }
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out boxed))
            {
                var picked = boxed as SelectionItemPattern;
                if (picked != null && picked.Current.IsSelected) states.Add("selected");
            }
            return states;
        }

        static object ElementRecord(AutomationElement element, int depth, out bool clickable, out bool editable)
        {
            clickable = false;
            editable = false;
            var record = Map();
            record["ref"] = RefOf(element);
            ControlType kind = element.Current.ControlType;
            record["role"] = kind == null ? "element" : kind.ProgrammaticName.Replace("ControlType.", "");
            record["name"] = element.Current.Name == null ? "" : element.Current.Name;
            record["states"] = StatesOf(element);
            record["depth"] = (long)depth;
            string value = null;
            object boxed;
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out boxed))
            {
                var valued = boxed as ValuePattern;
                if (valued != null)
                {
                    editable = !valued.Current.IsReadOnly;
                    value = valued.Current.Value;
                }
            }
            else if (element.TryGetCurrentPattern(TextPattern.Pattern, out boxed))
            {
                var texted = boxed as TextPattern;
                if (texted != null)
                {
                    value = texted.DocumentRange.GetText(2000);
                    if (value != null && value.Length == 0) value = null;
                }
            }
            if (value != null && value.Length > 0) record["value"] = Truncate(value, 2000);
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out boxed)) clickable = true;
            else if (element.TryGetCurrentPattern(TogglePattern.Pattern, out boxed)) clickable = true;
            else if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out boxed)) clickable = true;
            // The flags go in only once decided: the driver requires the two
            // keys, and a constant false would misdescribe every element.
            record["clickable"] = clickable;
            record["editable"] = editable;
            System.Windows.Rect box = element.Current.BoundingRectangle;
            if (!box.IsEmpty && box.Width > 0 && box.Height > 0)
            {
                // The driver reads the box as [x, y, w, h], in that order.
                record["box"] = new List<object> { box.X, box.Y, box.Width, box.Height };
            }
            return record;
        }

        static void Walk(AutomationElement element, int depth, int max, List<object> list, ref bool truncated)
        {
            if (list.Count >= max) { truncated = true; return; }
            bool clickable, editable;
            object record;
            try { record = ElementRecord(element, depth, out clickable, out editable); }
            catch (ElementNotAvailableException) { return; }
            list.Add(record);
            if (depth >= 40) return;
            TreeWalker walker = TreeWalker.ControlViewWalker;
            AutomationElement child;
            try { child = walker.GetFirstChild(element); }
            catch (ElementNotAvailableException) { return; }
            while (child != null)
            {
                Walk(child, depth + 1, max, list, ref truncated);
                if (list.Count >= max) return;
                try { child = walker.GetNextSibling(child); }
                catch (ElementNotAvailableException) { return; }
            }
        }

        static AutomationElement ElementByRef(AutomationElement root, string reference)
        {
            TreeWalker walker = TreeWalker.ControlViewWalker;
            var pending = new List<AutomationElement>();
            pending.Add(root);
            while (pending.Count > 0)
            {
                AutomationElement at = pending[0];
                pending.RemoveAt(0);
                string candidate;
                try { candidate = RefOf(at); }
                catch (ElementNotAvailableException) { continue; }
                if (candidate == reference) return at;
                AutomationElement child;
                try { child = walker.GetFirstChild(at); }
                catch (ElementNotAvailableException) { continue; }
                while (child != null)
                {
                    pending.Add(child);
                    try { child = walker.GetNextSibling(child); }
                    catch (ElementNotAvailableException) { break; }
                }
                if (pending.Count > 20000) break;
            }
            throw new Aid("The element is not in the window's tree any more.");
        }

        static void Act(AutomationElement element)
        {
            object boxed;
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out boxed))
            {
                var invoke = boxed as InvokePattern;
                if (invoke != null) { invoke.Invoke(); return; }
            }
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out boxed))
            {
                var toggle = boxed as TogglePattern;
                if (toggle != null) { toggle.Toggle(); return; }
            }
            if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out boxed))
            {
                var spread = boxed as ExpandCollapsePattern;
                if (spread != null) { spread.Expand(); return; }
            }
            throw new Aid("The element takes no action.");
        }

        // ---- The operations. ----

        static string QuoteArgument(string one)
        {
            if (one.Length > 0 && one.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return one;
            return "\"" + one.Replace("\"", "\\\"") + "\"";
        }

        static Dictionary<string, object> Launch(Dictionary<string, object> args)
        {
            var info = new ProcessStartInfo();
            string fileName = Text(args["command"], "command");
            info.FileName = fileName;
            var words = ArgList(args, "args");
            var argv = new StringBuilder();
            if (words != null)
            {
                for (int i = 0; i < words.Count; i++)
                {
                    if (i > 0) argv.Append(' ');
                    argv.Append(QuoteArgument(Text(words[i], "an argument")));
                }
            }
            info.Arguments = argv.ToString();
            // CreateProcess cannot start a batch file directly; a .cmd/.bat
            // launcher wrapper runs through the command interpreter, whose
            // console window the policy and the target filter both ignore.
            string extension = Path.GetExtension(fileName).ToLowerInvariant();
            if (extension == ".cmd" || extension == ".bat")
            {
                string comspec = Environment.GetEnvironmentVariable("ComSpec");
                if (string.IsNullOrEmpty(comspec)) comspec = "cmd.exe";
                string inner = QuoteArgument(fileName) + (argv.Length > 0 ? " " + argv.ToString() : "");
                info.FileName = comspec;
                info.Arguments = "/d /s /c \"" + inner + "\"";
            }
            info.UseShellExecute = false;
            info.WindowStyle = ProcessWindowStyle.Hidden;
            if (args.ContainsKey("cwd") && args["cwd"] is string && ((string)args["cwd"]).Length > 0)
                info.WorkingDirectory = (string)args["cwd"];
            Process started;
            try { started = Process.Start(info); }
            catch (Exception failure) { throw new Aid("The program did not start: " + failure.Message); }
            if (started == null) throw new Aid("The program did not start.");
            lock (Gate) { Tracked.Add(started.Id); }
            var result = Map();
            result["pid"] = (long)started.Id;
            return result;
        }

        static IntPtr HwndOf(Dictionary<string, object> args)
        {
            IntPtr hwnd = new IntPtr(Long(args["hwnd"], "window"));
            if (hwnd == IntPtr.Zero) throw new Aid("The window is gone.");
            return hwnd;
        }

        static Dictionary<string, object> Windows(Dictionary<string, object> args)
        {
            var result = Map();
            var primary = new List<object>();
            var secondary = new List<object>();
            HashSet<int> pids = ProcessTree(Int(args["pid"], "process"));
            foreach (int eachPid in pids)
            {
                foreach (IntPtr hwnd in WindowsOf((uint)eachPid))
                {
                    if (!IsAppWindow(hwnd)) continue;
                    RECT rect;
                    if (!GetWindowRect(hwnd, out rect)) continue;
                    int w = rect.Right - rect.Left;
                    int h = rect.Bottom - rect.Top;
                    bool visible = IsWindowVisible(hwnd);
                    bool console = IsConsoleClass(ClassOf(hwnd));
                    string title = TitleOf(hwnd);
                    var entry = Map();
                    entry["hwnd"] = (long)hwnd.ToInt64();
                    entry["title"] = title;
                    entry["x"] = (long)rect.Left;
                    entry["y"] = (long)rect.Top;
                    entry["w"] = (long)w;
                    entry["h"] = (long)h;
                    entry["visible"] = visible;
                    entry["console"] = console;
                    if (visible && w > 40 && h > 40 && !console) primary.Add(entry);
                    else secondary.Add(entry);
                }
            }
            primary.AddRange(secondary);
            result["windows"] = primary;
            return result;
        }

        static Dictionary<string, object> Read(Dictionary<string, object> args)
        {
            IntPtr hwnd = HwndOf(args);
            var root = AutomationElement.FromHandle(hwnd);
            if (root == null) throw new Aid("The window answers nothing about itself.");
            var elements = new List<object>();
            bool truncated = false;
            int max = args.ContainsKey("max") ? Int(args["max"], "limit") : 400;
            Walk(root, 0, max, elements, ref truncated);
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) throw new Aid("The window is gone.");
            var window = Map();
            window["title"] = TitleOf(hwnd);
            window["x"] = (long)rect.Left;
            window["y"] = (long)rect.Top;
            window["w"] = (long)(rect.Right - rect.Left);
            window["h"] = (long)(rect.Bottom - rect.Top);
            var result = Map();
            result["window"] = window;
            result["elements"] = elements;
            result["truncated"] = truncated;
            return result;
        }

        static AutomationElement ElementAt(Dictionary<string, object> args)
        {
            IntPtr hwnd = HwndOf(args);
            var root = AutomationElement.FromHandle(hwnd);
            if (root == null) throw new Aid("The window answers nothing about itself.");
            return ElementByRef(root, Text(args["ref"], "element"));
        }

        static Dictionary<string, object> Invoke(Dictionary<string, object> args)
        {
            InInvoke = true;
            try { Act(ElementAt(args)); }
            finally { InInvoke = false; }
            return Map();
        }

        static Dictionary<string, object> SetValue(Dictionary<string, object> args)
        {
            var element = ElementAt(args);
            object boxed;
            if (!element.TryGetCurrentPattern(ValuePattern.Pattern, out boxed))
                throw new Aid("The element takes no text of its own.");
            var valued = boxed as ValuePattern;
            if (valued == null) throw new Aid("The element takes no text of its own.");
            try { valued.SetValue(Text(args["text"], "text")); }
            catch (InvalidOperationException) { throw new Aid("The element did not take the text."); }
            return Map();
        }

        // Posted keys act on the child that owns the target thread's keyboard
        // focus, not on the frame window, so resolve it first. A background
        // window's thread still knows its focus; without one the frame itself
        // is the best answer.
        static IntPtr FocusOf(IntPtr hwnd)
        {
            uint pid;
            uint thread = GetWindowThreadProcessId(hwnd, out pid);
            GUITHREADINFO info = new GUITHREADINFO();
            info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
            if (GetGUIThreadInfo(thread, ref info) && info.hwndFocus != IntPtr.Zero) return info.hwndFocus;
            return hwnd;
        }

        // Posted mouse messages act on the child under the point, so walk down
        // from the frame window, keeping the point in each target's own client
        // coordinates on the way.
        static IntPtr WindowAt(IntPtr hwnd, int x, int y, out int inX, out int inY)
        {
            POINT at = new POINT(); at.X = x; at.Y = y;
            IntPtr target = hwnd;
            for (int hops = 0; hops < 8; hops++)
            {
                IntPtr child = ChildWindowFromPointEx(target, at, 3);
                if (child == IntPtr.Zero || child == target) break;
                POINT basePoint = new POINT(); ClientToScreen(target, ref basePoint);
                POINT childPoint = new POINT(); ClientToScreen(child, ref childPoint);
                at.X += basePoint.X - childPoint.X;
                at.Y += basePoint.Y - childPoint.Y;
                target = child;
            }
            inX = at.X;
            inY = at.Y;
            return target;
        }

        static void PostTyped(IntPtr hwnd, char c)
        {
            // Text goes in as the character alone: a posted key down of a
            // letter types on classic edits as well, so the key wrapper here
            // would double every character.
            PostMessage(hwnd, WM_CHAR, new IntPtr(c), new IntPtr(1));
        }

        static Dictionary<string, object> Keys(Dictionary<string, object> args)
        {
            IntPtr hwnd = FocusOf(HwndOf(args));
            string text = Text(args["text"], "text");
            foreach (char c in text) PostTyped(hwnd, c);
            return Map();
        }

        static uint NamedKey(string name)
        {
            if (name == "Return" || name == "Enter") return 0x0D;
            if (name == "Tab") return 0x09;
            if (name == "Escape") return 0x1B;
            if (name == "Backspace") return 0x08;
            if (name == "Delete") return 0x2E;
            if (name == "Insert") return 0x2D;
            if (name == "Home") return 0x24;
            if (name == "End") return 0x23;
            if (name == "PageUp") return 0x21;
            if (name == "PageDown") return 0x22;
            if (name == "ArrowLeft" || name == "Left") return 0x25;
            if (name == "ArrowUp" || name == "Up") return 0x26;
            if (name == "ArrowRight" || name == "Right") return 0x27;
            if (name == "ArrowDown" || name == "Down") return 0x28;
            if (name == "Space") return 0x20;
            if (name == "Shift") return VK_SHIFT;
            if (name == "Control") return VK_CONTROL;
            if (name == "Alt") return VK_MENU;
            if (name == "LWin") return 0x5B;
            if (name.Length == 2 && name[0] == 'F')
            {
                int number;
                if (int.TryParse(name.Substring(1), out number) && number >= 1 && number <= 24) return (uint)(0x6F + number);
            }
            if (name.Length == 1)
            {
                char upper = char.ToUpperInvariant(name[0]);
                if ((upper >= 'A' && upper <= 'Z') || (upper >= '0' && upper <= '9')) return upper;
                short scan = VkKeyScanW(name[0]);
                if (scan >= 0) return (uint)(scan & 0xff);
            }
            throw new Aid("The key is not one this route can post.");
        }

        static void PostKey(IntPtr hwnd, uint code, bool down)
        {
            PostMessage(hwnd, down ? WM_KEYDOWN : WM_KEYUP, new IntPtr((long)code),
                down ? new IntPtr(1) : new IntPtr((long)0xC0000001));
        }

        static Dictionary<string, object> Key(Dictionary<string, object> args)
        {
            IntPtr hwnd = FocusOf(HwndOf(args));
            string name = Text(args["key"], "key");
            bool ctrl = Flag(args, "ctrl"), shift = Flag(args, "shift"), alt = Flag(args, "alt"), logo = Flag(args, "logo");
            string phase = args.ContainsKey("phase") && args["phase"] is string ? (string)args["phase"] : "";
            // Panel live-view key events arrive with phase="down"/"up" and the
            // resolved character in key (e.g. "P", "!"). Posted WM_KEYDOWN
            // loses Shift/case because GetKeyState(VK_SHIFT) is not updated;
            // route unmodified printable single characters through WM_CHAR.
            if ((phase == "down" || phase == "up") && !ctrl && !alt && !logo && name.Length == 1 && name[0] >= ' ')
            {
                if (phase == "down") PostTyped(hwnd, name[0]);
                return Map();
            }
            uint code = NamedKey(name);
            if (phase == "down" || phase == "up")
            {
                bool down = phase == "down";
                if (ctrl) PostKey(hwnd, VK_CONTROL, down);
                if (shift) PostKey(hwnd, VK_SHIFT, down);
                if (alt) PostKey(hwnd, VK_MENU, down);
                if (logo) PostKey(hwnd, 0x5B, down);
                PostKey(hwnd, code, down);
                return Map();
            }
            if (ctrl) PostKey(hwnd, VK_CONTROL, true);
            if (shift) PostKey(hwnd, VK_SHIFT, true);
            if (alt) PostKey(hwnd, VK_MENU, true);
            if (logo) PostKey(hwnd, 0x5B, true);
            PostKey(hwnd, code, true);
            PostKey(hwnd, code, false);
            if (logo) PostKey(hwnd, 0x5B, false);
            if (alt) PostKey(hwnd, VK_MENU, false);
            if (shift) PostKey(hwnd, VK_SHIFT, false);
            if (ctrl) PostKey(hwnd, VK_CONTROL, false);
            return Map();
        }

        static Dictionary<string, object> Mouse(Dictionary<string, object> args)
        {
            IntPtr hwnd = HwndOf(args);
            string kind = Text(args["kind"], "kind");
            int x = Int(args["x"], "x");
            int y = Int(args["y"], "y");
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) throw new Aid("The window is gone.");
            if (kind == "wheel" && x <= 0 && y <= 0)
            {
                x = (rect.Right - rect.Left) / 2;
                y = (rect.Bottom - rect.Top) / 2;
            }
            POINT origin = new POINT();
            ClientToScreen(hwnd, ref origin);
            int clientX, clientY;
            IntPtr target = WindowAt(hwnd, x + rect.Left - origin.X, y + rect.Top - origin.Y, out clientX, out clientY);
            IntPtr where = new IntPtr((clientY << 16) | (clientX & 0xffff));
            if (kind == "move") { PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, where); return Map(); }
            if (kind == "wheel")
            {
                int delta = Int(args["delta"], "delta");
                if (delta != 0 && Math.Abs(delta) < 120) delta = delta > 0 ? 120 : -120;
                bool horizontal = Flag(args, "horizontal");
                IntPtr screen = new IntPtr(((y + rect.Top) << 16) | ((x + rect.Left) & 0xffff));
                PostMessage(target, horizontal ? WM_MOUSEHWHEEL : WM_MOUSEWHEEL, new IntPtr(delta << 16), screen);
                return Map();
            }
            if (kind == "down" || kind == "up")
            {
                string button = args.ContainsKey("button") ? Text(args["button"], "button") : "left";
                uint message = kind == "down"
                    ? (button == "middle" ? WM_MBUTTONDOWN : button == "right" ? WM_RBUTTONDOWN : WM_LBUTTONDOWN)
                    : (button == "middle" ? WM_MBUTTONUP : button == "right" ? WM_RBUTTONUP : WM_LBUTTONUP);
                PostMessage(target, message, kind == "down" ? new IntPtr(button == "middle" ? 4 : button == "right" ? 2 : 1) : IntPtr.Zero, where);
                return Map();
            }
            throw new Aid("The input is not one this route can post.");
        }

        static Dictionary<string, object> Capture(Dictionary<string, object> args)
        {
            IntPtr hwnd = HwndOf(args);
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) throw new Aid("The window is gone.");
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            if (w <= 0 || h <= 0 || w > 8192 || h > 8192) throw new Aid("The window's size is not one that can be captured.");
            var info = new BITMAPINFO();
            info.Header.Size = 40;
            info.Header.Width = w;
            info.Header.Height = -h;
            info.Header.Planes = 1;
            info.Header.BitCount = 32;
            info.Header.Compression = 0;
            IntPtr hdc = GetWindowDC(hwnd);
            if (hdc == IntPtr.Zero) throw new Aid("The window's surface is not readable.");
            IntPtr memory = CreateCompatibleDC(hdc);
            IntPtr bits;
            IntPtr bitmap = CreateDIBSection(memory, ref info, DIB_RGB_COLORS, out bits, IntPtr.Zero, 0);
            IntPtr before = IntPtr.Zero;
            bool drawn = false;
            if (bitmap != IntPtr.Zero && bits != IntPtr.Zero)
            {
                before = SelectObject(memory, bitmap);
                drawn = PrintWindow(hwnd, memory, PW_RENDERFULLCONTENT);
                if (!drawn)
                {
                    IntPtr surface = GetWindowDC(hwnd);
                    if (surface != IntPtr.Zero)
                    {
                        drawn = BitBlt(memory, 0, 0, w, h, surface, 0, 0, SRCCOPY);
                        ReleaseDC(hwnd, surface);
                    }
                }
            }
            byte[] pixels = null;
            if (drawn)
            {
                pixels = new byte[w * h * 4];
                Marshal.Copy(bits, pixels, 0, pixels.Length);
            }
            if (before != IntPtr.Zero) SelectObject(memory, before);
            if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
            if (memory != IntPtr.Zero) DeleteDC(memory);
            ReleaseDC(hwnd, hdc);
            if (pixels == null) throw new Aid("The window's picture could not be taken.");
            var result = Map();
            result["width"] = (long)w;
            result["height"] = (long)h;
            result["bgra"] = Convert.ToBase64String(pixels);
            return result;
        }

        // The user asked for the window: the flag comes off, the window comes
        // to the front and takes the keyboard. This operation is never the
        // model's to call.
        static Dictionary<string, object> Take(Dictionary<string, object> args)
        {
            IntPtr hwnd = HwndOf(args);
            uint tpid;
            GetWindowThreadProcessId(hwnd, out tpid);
            lock (Gate) { TakenPids.Add((int)tpid); }
            ApplyPolicy(hwnd, false);
            IntPtr foreground = GetForegroundWindow();
            uint foregroundThread = 0;
            if (foreground != IntPtr.Zero)
            {
                uint owner;
                foregroundThread = GetWindowThreadProcessId(foreground, out owner);
            }
            uint mine = GetCurrentThreadId();
            bool attach = foregroundThread != 0 && foregroundThread != mine;
            if (attach) AttachThreadInput(mine, foregroundThread, true);
            BringWindowToTop(hwnd);
            bool raised = SetForegroundWindow(hwnd);
            SetFocus(hwnd);
            if (attach) AttachThreadInput(mine, foregroundThread, false);
            var result = Map();
            result["raised"] = raised;
            return result;
        }

        // The user asked to send the window back: flagged again, at the
        // bottom, without leaving the screen.
        static Dictionary<string, object> Back(Dictionary<string, object> args)
        {
            IntPtr hwnd = HwndOf(args);
            uint bpid;
            GetWindowThreadProcessId(hwnd, out bpid);
            lock (Gate) { TakenPids.Remove((int)bpid); }
            ApplyPolicy(hwnd, true);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            PinProcessBottom((int)bpid);
            return Map();
        }

        static Dictionary<string, object> Close(Dictionary<string, object> args)
        {
            int pid = Int(args["pid"], "process");
            HashSet<int> tree = ProcessTree(pid);
            foreach (int eachPid in tree)
            {
                foreach (IntPtr hwnd in WindowsOf((uint)eachPid))
                {
                    if (IsAppWindow(hwnd)) PostMessage(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                }
            }
            bool closed = true;
            var alive = new List<int>();
            foreach (int eachPid in tree)
            {
                try
                {
                    Process running = Process.GetProcessById(eachPid);
                    if (!running.HasExited) alive.Add(eachPid);
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
            }
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(5000);
            while (alive.Count > 0 && DateTime.UtcNow < deadline)
            {
                Thread.Sleep(50);
                alive.RemoveAll(delegate(int eachPid)
                {
                    try { return Process.GetProcessById(eachPid).HasExited; }
                    catch (ArgumentException) { return true; }
                    catch (InvalidOperationException) { return true; }
                });
            }
            foreach (int eachPid in alive)
            {
                try
                {
                    Process running = Process.GetProcessById(eachPid);
                    if (!running.HasExited)
                    {
                        running.Kill();
                        closed = false;
                    }
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
            }
            lock (Gate)
            {
                foreach (int eachPid in tree)
                {
                    Tracked.Remove(eachPid);
                    TakenPids.Remove(eachPid);
                }
                Tracked.Remove(pid);
                TakenPids.Remove(pid);
            }
            var result = Map();
            result["closed"] = closed;
            return result;
        }

        static Dictionary<string, object> Quit(Dictionary<string, object> args)
        {
            PostThreadMessage(PumpThread, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            return Map();
        }

        // ---- The self-test: each primitive against Notepad, one verdict each. ----

        static Dictionary<string, object> Verdict(string op, bool ok, string note)
        {
            var one = Map();
            one["op"] = op;
            one["ok"] = ok;
            one["note"] = note;
            return one;
        }

        static Dictionary<string, object> SelfTest(Dictionary<string, object> args)
        {
            var verdicts = new List<object>();
            Process notepad = null;
            try
            {
                var info = new ProcessStartInfo();
                info.FileName = "notepad.exe";
                info.UseShellExecute = false;
                info.WindowStyle = ProcessWindowStyle.Hidden;
                notepad = Process.Start(info);
                lock (Gate) { Tracked.Add(notepad.Id); }
                IntPtr hwnd = IntPtr.Zero;
                for (int waited = 0; waited < 5000 && hwnd == IntPtr.Zero; waited += 100)
                {
                    Thread.Sleep(100);
                    foreach (IntPtr candidate in WindowsOf((uint)notepad.Id))
                    {
                        if (IsAppWindow(candidate) && IsWindowVisible(candidate)) { hwnd = candidate; break; }
                    }
                }
                bool launched = hwnd != IntPtr.Zero;
                verdicts.Add(Verdict("launch", launched, launched ? "the window appeared" : "no window within five seconds"));
                if (!launched) throw new Aid("The self-test cannot go on without a window.");
                var root = AutomationElement.FromHandle(hwnd);
                var elements = new List<object>();
                bool truncated = false;
                if (root != null) Walk(root, 0, 200, elements, ref truncated);
                bool readable = elements.Count > 0;
                verdicts.Add(Verdict("read", readable, readable ? elements.Count + " elements" : "the tree answered nothing"));
                // The typed route: the text goes in as characters, and reads back.
                bool typed = false;
                string typedNote = "";
                try
                {
                    ValuePattern valued = null;
                    object boxed;
                    if (root.TryGetCurrentPattern(ValuePattern.Pattern, out boxed))
                        valued = boxed as ValuePattern;
                    if (valued == null)
                    {
                        AutomationElement edit = root.FindFirst(TreeScope.Children,
                            new PropertyCondition(AutomationElement.IsValuePatternAvailableProperty, true));
                        if (edit != null && edit.TryGetCurrentPattern(ValuePattern.Pattern, out boxed))
                            valued = boxed as ValuePattern;
                    }
                    object texted = null;
                    if (valued != null)
                    {
                        valued.SetValue("dsh");
                        PostTyped(FocusOf(hwnd), 'x');
                    }
                    else
                    {
                        // This build exposes no editable Value element: read the
                        // posted characters back through the document's Text.
                        AutomationElement document = root.FindFirst(TreeScope.Descendants,
                            new PropertyCondition(AutomationElement.IsTextPatternAvailableProperty, true));
                        if (document == null || !document.TryGetCurrentPattern(TextPattern.Pattern, out texted) || texted == null)
                            throw new Aid("no editable element");
                        foreach (char c in new char[] { 'd', 's', 'h', 'x' }) PostTyped(FocusOf(hwnd), c);
                    }
                    Thread.Sleep(300);
                    string readBack = valued != null ? valued.Current.Value : ((TextPattern)texted).DocumentRange.GetText(2000);
                    typed = valued != null ? readBack == "dshx" : (readBack != null && readBack.EndsWith("dshx"));
                    typedNote = typed ? "the posted characters reached the edit" : "the text read back as " + (readBack == null ? "(nothing)" : readBack);
                }
                catch (Exception failure) { typedNote = failure.Message; }
                verdicts.Add(Verdict("keys", typed, typedNote));
                verdicts.Add(Verdict("key", PostMessage(hwnd, WM_KEYDOWN, new IntPtr(0x0D), new IntPtr(1)) && PostMessage(hwnd, WM_KEYUP, new IntPtr(0x0D), new IntPtr((long)0xC0000001)), "posted; what the program makes of it is its own"));
                verdicts.Add(Verdict("mouse", PostMessage(hwnd, WM_LBUTTONDOWN, new IntPtr(1), new IntPtr((150 << 16) | 150)) && PostMessage(hwnd, WM_LBUTTONUP, IntPtr.Zero, new IntPtr((150 << 16) | 150)), "posted; what the program makes of it is its own"));
                try
                {
                    var asked = Map();
                    asked["hwnd"] = hwnd.ToInt64();
                    var taken = Capture(asked);
                    long w = Long(taken["width"], "width");
                    bool pictured = w > 0 && Long(taken["height"], "height") > 0 && ((string)taken["bgra"]).Length > 100;
                    verdicts.Add(Verdict("capture", pictured, pictured ? w + "x" + Long(taken["height"], "height") : "the picture came back empty"));
                }
                catch (Exception failure) { verdicts.Add(Verdict("capture", false, failure.Message)); }
                // The typed test modified the text; clear the edit's modified
                // flag (and undo what undoes), so the close test is a clean
                // close and not a save prompt.
                for (int undos = 0; undos < 16; undos++) PostMessage(FocusOf(hwnd), WM_UNDO, IntPtr.Zero, IntPtr.Zero);
                PostMessage(FocusOf(hwnd), EM_SETMODIFY, IntPtr.Zero, IntPtr.Zero);
                ApplyPolicy(hwnd, true);
                bool pinned = (WindowStyle(hwnd).ToInt64() & WS_EX_NOACTIVATE) != 0;
                ApplyPolicy(hwnd, false);
                bool freed = (WindowStyle(hwnd).ToInt64() & WS_EX_NOACTIVATE) == 0;
                verdicts.Add(Verdict("policy", pinned && freed, pinned && freed ? "the flag goes on and off" : "the flag did not read back"));
                foreach (IntPtr one in WindowsOf((uint)notepad.Id)) PostMessage(one, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                bool gone = notepad.WaitForExit(5000);
                if (!gone) notepad.Kill();
                verdicts.Add(Verdict("close", gone, gone ? "the window closed" : "the program had to be killed"));
            }
            catch (Exception failure)
            {
                verdicts.Add(Verdict("selftest", false, failure.Message));
            }
            finally
            {
                if (notepad != null)
                {
                    try { if (!notepad.HasExited) notepad.Kill(); } catch (Exception) { }
                    lock (Gate) { Tracked.Remove(notepad.Id); }
                }
            }
            var result = Map();
            result["verdicts"] = verdicts;
            return result;
        }

        static Dictionary<string, object> Run(string op, Dictionary<string, object> args)
        {
            if (op == "launch") return Launch(args);
            if (op == "windows") return Windows(args);
            if (op == "read") return Read(args);
            if (op == "invoke") return Invoke(args);
            if (op == "setvalue") return SetValue(args);
            if (op == "keys") return Keys(args);
            if (op == "key") return Key(args);
            if (op == "mouse") return Mouse(args);
            if (op == "capture") return Capture(args);
            if (op == "show") return Take(args);
            if (op == "hide") return Back(args);
            if (op == "close") return Close(args);
            if (op == "selftest") return SelfTest(args);
            if (op == "quit") return Quit(args);
            throw new Aid("The operation is not one the helper knows.");
        }

        // One request line: the id, the operation, and the foreground window
        // it left behind.
        static void Serve(string line)
        {
            var request = Parse(line) as Dictionary<string, object>;
            if (request == null) throw new Aid("The request is not an object.");
            long id = Long(request["id"], "id");
            string op = Text(request["op"], "op");
            var args = ArgMap(request, "args") ?? Map();
            IntPtr before = GetForegroundWindow();
            if (before != IntPtr.Zero && !IsPinnedTracked(before))
            {
                uint bpid;
                GetWindowThreadProcessId(before, out bpid);
                if ((int)bpid != CurrentPid && IsWindowVisible(before)) LastUserForeground = before;
            }
            var reply = Map();
            reply["id"] = id;
            try
            {
                reply["ok"] = true;
                reply["result"] = Run(op, args);
            }
            catch (Aid failure)
            {
                reply["ok"] = false;
                reply["error"] = failure.Message;
            }
            catch (Exception failure)
            {
                reply["ok"] = false;
                reply["error"] = failure.GetType().Name + ": " + failure.Message;
            }
            if (op != "show" && op != "selftest" && op != "quit")
            {
                IntPtr after = GetForegroundWindow();
                if (op == "invoke") PinAllPinnedBottom();
                if (after != before && (after == IntPtr.Zero || IsPinnedTracked(after)))
                {
                    PinAllPinnedBottom();
                    IntPtr restoreTo = (before != IntPtr.Zero && !IsPinnedTracked(before)) ? before : LastUserForeground;
                    RestoreForeground(restoreTo);
                    PinAllPinnedBottom();
                }
            }
            reply["focus"] = FocusReport(before);
            Send(reply);
        }

        static int Main()
        {
            PumpThread = GetCurrentThreadId();
            OutStream = Console.OpenStandardOutput();
            IntPtr initialFg = GetForegroundWindow();
            if (initialFg != IntPtr.Zero && IsWindowVisible(initialFg)) LastUserForeground = initialFg;
            IntPtr hook = SetWinEventHook(EVENT_OBJECT_CREATE, EVENT_OBJECT_SHOW, IntPtr.Zero,
                EventCallback, 0, 0, WINEVENT_OUTOFCONTEXT);
            IntPtr fgHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero,
                EventCallback, 0, 0, WINEVENT_OUTOFCONTEXT);
            var reader = new Thread(delegate()
            {
                Stream input = Console.OpenStandardInput();
                while (true)
                {
                    var bytes = new List<byte>();
                    int one = input.ReadByte();
                    while (one != -1 && one != '\n')
                    {
                        if (one != '\r') bytes.Add((byte)one);
                        one = input.ReadByte();
                    }
                    if (one == -1 && bytes.Count == 0) break;
                    if (bytes.Count == 0) continue;
                    try { Serve(new UTF8Encoding(false).GetString(bytes.ToArray())); }
                    catch (Exception failure)
                    {
                        // The request dies, the helper does not: answer with the
                        // failure and keep reading, unless the stream itself is
                        // gone.
                        try
                        {
                            var reply = Map();
                            reply["error"] = failure.Message;
                            Send(reply);
                        }
                        catch (Exception) { break; }
                    }
                }
                Environment.Exit(0);
            });
            reader.IsBackground = true;
            reader.Start();
            MSG message = new MSG();
            while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { }
            if (fgHook != IntPtr.Zero) UnhookWinEvent(fgHook);
            if (hook != IntPtr.Zero) UnhookWinEvent(hook);
            return 0;
        }
    }
}
`

/**
 * The references `csc.exe` needs beyond its own defaults, by where they are
 * looked up: the UI Automation assemblies out of the GAC, and WindowsBase —
 * the boxes UI Automation reports — out of the Framework's WPF folder.
 */
export interface HelperReferences {
  /** Looked up in `%WINDIR%\Microsoft.NET\assembly\GAC_MSIL\<name>\v4.0_4.0.0.0__31bf3856ad364e35`. */
  readonly gac: readonly string[]
  /** Looked up in the Framework directory's `WPF` folder. */
  readonly wpf: readonly string[]
}

/** The assemblies the helper is compiled against. */
export const HELPER_REFERENCES: HelperReferences = {
  gac: ['UIAutomationClient', 'UIAutomationTypes'],
  wpf: ['WindowsBase'],
}
