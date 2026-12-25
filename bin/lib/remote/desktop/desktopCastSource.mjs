/**
 * Tiến trình phát hình ảnh màn hình trực tiếp và điều khiển từ xa trên Windows (Desktop Scenecast).
 * Tương thích C# 5 / .NET Framework 4.5+ / PowerShell 5.1:
 * - Chụp màn hình bằng Desktop Duplication, lùi Graphics.CopyFromScreen khi không dùng được (desktopCastCaptureSource.mjs).
 * - Con trỏ: gửi vị trí + hình riêng để FE vẽ tức thì; người xem chưa hỗ trợ / đường JPEG thì lồng vào khung hình (GetCursorInfo + DrawIcon).
 * - Hỗ trợ đa màn hình: lấy danh sách màn hình và chuyển đổi màn hình cần chụp theo thời gian thực.
 * - Co ảnh về chiều rộng tối đa (giữ tỉ lệ), nén ảnh sang định dạng JPEG nhẹ, tái sử dụng vùng đệm Bitmap/I420 để tránh GC pause.
 * - So sánh nguyên khung (memcmp) để chỉ gửi khi hình đổi hoặc giữ nhịp định kỳ (1 FPS): thay đổi nhỏ như con trỏ, gõ chữ cũng phải đi ngay
 *   (đo 03/11/2026: ảnh thu nhỏ 64x36 + ngưỡng làm chúng chờ tới nhịp 1 s). Đường JPEG thì đổi nhỏ giới hạn 5 khung/giây, đỡ tải máy chủ.
 * - Nhận lệnh chuột, bàn phím, phím tắt hệ thống (hotkeys) và đồng bộ Clipboard hai chiều qua stdin / stdout.
 * - Phát hiện vùng màn hình bảo mật Windows (hộp thoại UAC / màn hình khóa) và báo trạng thái về giao diện.
 * - Hỗ trợ thay đổi độ phân giải, chất lượng nén JPEG, giới hạn FPS (tới 60 FPS) và chọn màn hình theo thời gian thực.
 * - Luồng video + âm thanh: có `pipe` → mở named pipe gửi khung thô I420 + âm thanh PCM 16-bit 48 kHz cho tiến trình WebRTC.
 */

import { DESKTOP_CAST_CAPTURE_CSHARP } from './desktopCastCaptureSource.mjs';

export const DESKTOP_CAST_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

namespace AivinDesktopCast {
  static class Native {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern IntPtr LoadCursor(IntPtr hInstance, IntPtr lpCursorName);
    [DllImport("user32.dll")] public static extern IntPtr CopyIcon(IntPtr hIcon);
    [DllImport("user32.dll")] public static extern IntPtr CreateCursor(IntPtr hInst, int xHotSpot, int yHotSpot, int nWidth, int nHeight, byte[] pvANDPlane, byte[] pvXORPlane);
    [DllImport("user32.dll")] public static extern bool DestroyCursor(IntPtr hCursor);
    [DllImport("user32.dll")] public static extern bool SetSystemCursor(IntPtr hcur, uint id);
    [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, IntPtr pvParam, uint fWinIni);
    [DllImport("user32.dll", EntryPoint = "mouse_event")] static extern void mouse_event_native(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll", EntryPoint = "keybd_event")] static extern void keybd_event_native(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    // Dấu của phiên (humanInput.mjs): mọi thao tác tiến trình này bơm vào mang tag bí mật trong dwExtraInfo — hộp xác nhận của Aivin nhận ra
    // thao tác của người đang điều khiển từ xa (đã được chủ máy đồng ý), phân biệt với SendInput / UI Automation của AI. Tham số dwExtraInfo
    // của nơi gọi bị bỏ qua, luôn dùng tag.
    public static UIntPtr InputTag = UIntPtr.Zero;
    public static void mouse_event(uint dwFlags, int dx, int dy, int dwData, int dwExtraInfo) { mouse_event_native(dwFlags, dx, dy, dwData, InputTag); }
    public static void keybd_event(byte bVk, ushort bScan, uint dwFlags, UIntPtr dwExtraInfo) { keybd_event_native(bVk, (byte)bScan, dwFlags, InputTag); }

    /**
     * Per-monitor v2 (Win10 1703+) → per-monitor (8.1) → system aware. Chỉ system aware thì máy nhiều màn hình khác tỷ lệ phóng (100 % + 150 %)
     * bị Windows ảo hoá toạ độ ở màn hình phụ: ảnh chụp / con trỏ / click lệch nhau.
     */
    public static void UsePerMonitorDpi() {
      try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
      try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }
      try { SetProcessDPIAware(); } catch { }
    }
    [DllImport("user32.dll")] public static extern short VkKeyScan(char ch);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);

    // Gõ chữ: keybd_event chỉ mang được 1 byte mã quét (BYTE bScan) → chữ ngoài Latin-1 (ư ơ đ ạ ế…) bị cắt thành ký tự rác.
    // SendInput + KEYEVENTF_UNICODE mang đủ 16 bit mỗi đơn vị UTF-16.
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
    [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
    public const uint INPUT_KEYBOARD = 1;

    // Ô nhập chữ đang có tiêu điểm: cửa sổ trước mặt có caret hệ thống (ô Win32, Office, Chromium / Edge đều tạo caret cho trợ năng).
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int left; public int top; public int right; public int bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct GUITHREADINFO {
      public int cbSize; public uint flags; public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture;
      public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret; public RECT rcCaret;
    }
    [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO info);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr pid);

    // Phát hiện vùng màn hình bảo mật (UAC / Lock Screen)
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);

    // Đồng bộ Clipboard
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] public static extern bool OpenClipboard(IntPtr hWndNewOwner);
    [DllImport("user32.dll")] public static extern bool CloseClipboard();
    [DllImport("user32.dll")] public static extern bool EmptyClipboard();
    [DllImport("user32.dll")] public static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] public static extern IntPtr GetClipboardData(uint uFormat);
    [DllImport("user32.dll")] public static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalLock(IntPtr hMem);
    [DllImport("kernel32.dll")] public static extern bool GlobalUnlock(IntPtr hMem);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalFree(IntPtr hMem);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int x; public int y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct CURSORINFO {
      public int cbSize;
      public int flags;
      public IntPtr hCursor;
      public POINT ptScreenPos;
    }

    [DllImport("user32.dll")] public static extern bool GetCursorInfo(out CURSORINFO pci);
    [DllImport("user32.dll")] public static extern bool DrawIcon(IntPtr hDC, int X, int Y, IntPtr hIcon);
    [DllImport("msvcrt.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int memcmp(IntPtr a, IntPtr b, UIntPtr count);
    [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")] public static extern void CopyMemory(IntPtr dst, IntPtr src, uint count);
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
    [DllImport("kernel32.dll")] public static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
    [DllImport("user32.dll")] public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO info);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] public static extern int GetObject(IntPtr obj, int size, out BITMAP bm);
    [DllImport("gdi32.dll")] public static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint lines, [Out] int[] bits, ref BITMAPINFOHEADER info, uint usage);
    [DllImport("ole32.dll")] public static extern void CoTaskMemFree(IntPtr p);

    [StructLayout(LayoutKind.Sequential)]
    public struct ICONINFO { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAP { public int bmType; public int bmWidth; public int bmHeight; public int bmWidthBytes; public ushort bmPlanes; public ushort bmBitsPixel; public IntPtr bmBits; }

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFOHEADER {
      public int biSize; public int biWidth; public int biHeight; public ushort biPlanes; public ushort biBitCount;
      public int biCompression; public int biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter; public int biClrUsed; public int biClrImportant;
    }

    public const int CURSOR_SHOWING = 0x00000001;

    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x01000;

    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;
  }

  static class Out {
    static readonly object gate = new object();
    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    // stdin/stdout là ống (không console): Console.In/Out mặc định theo bảng mã OEM (437…) còn Node đọc/ghi UTF-8 — 06/11/2026 gõ
    // "tôi đang gõ tiếng Việt" từ xa ra "t├┤i ─æang g├╡ ti├ß║┐ng". Mở luồng chuẩn với UTF-8 (không BOM) khai rõ ràng.
    static readonly UTF8Encoding utf8 = new UTF8Encoding(false);
    static readonly StreamWriter stdout = new StreamWriter(Console.OpenStandardOutput(), utf8);
    public static readonly StreamReader Stdin = new StreamReader(Console.OpenStandardInput(), utf8);

    public static void Send(Dictionary<string, object> msg) {
      string line = json.Serialize(msg);
      lock (gate) { stdout.WriteLine(line); stdout.Flush(); }
    }

    public static Dictionary<string, object> Parse(string text) {
      if (string.IsNullOrEmpty(text)) return new Dictionary<string, object>();
      return json.Deserialize<Dictionary<string, object>>(text);
    }

    public static Dictionary<string, object> Msg(string t) {
      var d = new Dictionary<string, object>();
      d["t"] = t;
      return d;
    }
  }

  /** Đưa nội dung vào clipboard của máy rồi bấm Ctrl + V. Không ghi được clipboard thì không bấm: bấm sẽ dán nội dung cũ vào chỗ người dùng đang đứng. */
  public static class CastPaste {
    public static bool Run(Func<System.Windows.Forms.DataObject> build, bool notifyOnFail) {
      bool ok = false;
      ClipboardSync.ExpectOwnWrite();
      var sta = new Thread(() => {
        try {
          System.Windows.Forms.Clipboard.SetDataObject(build(), true, 10, 100);
          ok = true;
        } catch { }
      });
      sta.SetApartmentState(ApartmentState.STA);
      sta.Start();
      bool done = sta.Join(3000) && ok;
      if (done) ClipboardSync.OwnWriteDone();
      if (done) PressPaste();
      else if (notifyOnFail) Out.Send(Out.Msg("paste_failed"));
      return done;
    }

    static void PressPaste() {
      Thread.Sleep(60);
      Native.keybd_event(0x11, 0, 0, UIntPtr.Zero);
      Thread.Sleep(20);
      Native.keybd_event(0x56, 0, 0, UIntPtr.Zero);
      Thread.Sleep(30);
      Native.keybd_event(0x56, 0, Native.KEYEVENTF_KEYUP, UIntPtr.Zero);
      Thread.Sleep(15);
      Native.keybd_event(0x11, 0, Native.KEYEVENTF_KEYUP, UIntPtr.Zero);
    }

    /** Chỉ dạng ảnh, không kèm dạng tệp: có dạng tệp thì nhiều ứng dụng coi là gửi tệp đính kèm thay vì chèn ảnh. Dạng PNG giữ trong suốt; dạng bitmap nền trắng vì ứng dụng cũ vẽ vùng trong suốt thành đen. */
    public static System.Windows.Forms.DataObject ImageData(byte[] bytes) {
      var data = new System.Windows.Forms.DataObject();
      using (var input = new MemoryStream(bytes))
      using (var src = Image.FromStream(input)) {
        var flat = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(flat)) {
          g.Clear(Color.White);
          g.DrawImage(src, 0, 0, src.Width, src.Height);
        }
        data.SetImage(flat);
        var png = new MemoryStream();
        src.Save(png, ImageFormat.Png);
        png.Position = 0;
        data.SetData("PNG", false, png);
      }
      return data;
    }

    public static System.Windows.Forms.DataObject FileData(string filePath) {
      var data = new System.Windows.Forms.DataObject();
      var list = new System.Collections.Specialized.StringCollection();
      list.Add(filePath);
      data.SetFileDropList(list);
      return data;
    }

    public static System.Windows.Forms.DataObject HtmlData(string html, string plain) {
      var data = new System.Windows.Forms.DataObject();
      data.SetData(System.Windows.Forms.DataFormats.Html, false, new MemoryStream(BuildCfHtml(html)));
      if (!string.IsNullOrEmpty(plain)) data.SetData(System.Windows.Forms.DataFormats.UnicodeText, plain);
      return data;
    }

    /** Định dạng CF_HTML của Windows: phần đầu ghi vị trí theo BYTE của bản UTF-8, lệch một byte là ứng dụng đọc sai. */
    public static byte[] BuildCfHtml(string html) {
      const string pre = "<!DOCTYPE html><html><body><!--StartFragment-->";
      const string post = "<!--EndFragment--></body></html>";
      const string layout = "Version:0.9\r\nStartHTML:{0:D10}\r\nEndHTML:{1:D10}\r\nStartFragment:{2:D10}\r\nEndFragment:{3:D10}\r\n";
      int headerLength = string.Format(layout, 0, 0, 0, 0).Length;
      int fragmentStart = headerLength + pre.Length;
      int fragmentEnd = fragmentStart + Encoding.UTF8.GetByteCount(html);
      int end = fragmentEnd + post.Length;
      return Encoding.UTF8.GetBytes(string.Format(layout, headerLength, end, fragmentStart, fragmentEnd) + pre + html + post);
    }
  }

  /**
   * Thả tệp thật vào vị trí trên màn hình: mở một thao tác kéo tệp của Windows rồi đưa chuột tới đích, nên ứng dụng nhận như người kéo thật
   * (vùng tải lên sáng lên, nhận nhiều tệp một lần). Thao tác kéo phải bắt đầu từ một cửa sổ của chính mình: nút chuột được nhấn trên ô gần như
   * trong suốt này, không chạm vào thứ gì của người dùng.
   */
  public static class CastDrop {
    const int SOURCE_SIZE = 16;
    const int SOURCE_OFFSET = 36;
    const int MOVE_STEPS = 10;
    const int MOVE_STEP_MS = 25;
    const int HOVER_TICKS = 8;
    const int HOVER_TICK_MS = 40;
    const int WINDOW_WAIT_MS = 2000;
    const int START_WAIT_MS = 1000;
    const int FINISH_WAIT_MS = 8000;

    sealed class SourceWindow : Form {
      readonly DataObject data;
      public volatile bool Started;
      public DragDropEffects Result = DragDropEffects.None;

      public SourceWindow(DataObject payload, int centerX, int centerY) {
        data = payload;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Bounds = new Rectangle(centerX - SOURCE_SIZE / 2, centerY - SOURCE_SIZE / 2, SOURCE_SIZE, SOURCE_SIZE);
        Opacity = 0.02;
        BackColor = Color.Black;
      }

      protected override bool ShowWithoutActivation { get { return true; } }

      protected override CreateParams CreateParams {
        get {
          var p = base.CreateParams;
          p.ExStyle |= 0x08000000 | 0x00000080; // Không lấy tiêu điểm, không hiện trong Alt + Tab.
          return p;
        }
      }

      protected override void OnMouseDown(MouseEventArgs e) {
        base.OnMouseDown(e);
        Started = true;
        try { Result = DoDragDrop(data, DragDropEffects.Copy | DragDropEffects.Move); } catch { }
        Close();
      }
    }

    static int Away(int target, int min, int max) {
      int start = target - SOURCE_OFFSET;
      return start - SOURCE_SIZE < min ? Math.Min(target + SOURCE_OFFSET, max - SOURCE_SIZE) : start;
    }

    /** Di chuột từng bước rồi dừng một lúc ở đích: trang web và ứng dụng cần vài sự kiện rê mới bật vùng thả. Luôn nhả nút, kể cả khi lỗi. */
    static void Drive(SourceWindow window, int fromX, int fromY, int toX, int toY) {
      Native.SetCursorPos(fromX, fromY);
      Thread.Sleep(80);
      Native.mouse_event(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
      try {
        var waited = System.Diagnostics.Stopwatch.StartNew();
        while (!window.Started && waited.ElapsedMilliseconds < START_WAIT_MS && CastHost.Running) Thread.Sleep(10);
        if (!window.Started) return;
        Thread.Sleep(80);
        for (int i = 1; i <= MOVE_STEPS && CastHost.Running; i++) {
          Native.SetCursorPos(fromX + (toX - fromX) * i / MOVE_STEPS, fromY + (toY - fromY) * i / MOVE_STEPS);
          Thread.Sleep(MOVE_STEP_MS);
        }
        for (int i = 0; i < HOVER_TICKS && CastHost.Running; i++) {
          Native.SetCursorPos(toX + (i % 2 == 0 ? 1 : 0), toY);
          Thread.Sleep(HOVER_TICK_MS);
        }
        Native.SetCursorPos(toX, toY);
        Thread.Sleep(60);
      } finally {
        Native.mouse_event(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
        // Con trỏ do chính phiên kéo tới đích thả: không tính là người ở máy vừa dùng chuột.
        Native.POINT p;
        if (Native.GetCursorPos(out p)) LocalPointerGuard.Placed(p.x, p.y);
      }
    }

    /** Trả về đúng khi ứng dụng ở đích nhận thả. */
    public static bool Run(IList<string> paths, int targetX, int targetY) {
      var list = new System.Collections.Specialized.StringCollection();
      foreach (var path in paths) list.Add(path);
      var data = new DataObject();
      data.SetFileDropList(list);

      var area = System.Windows.Forms.Screen.FromPoint(new Point(targetX, targetY)).Bounds;
      int fromX = Away(targetX, area.Left, area.Right);
      int fromY = Away(targetY, area.Top, area.Bottom);

      SourceWindow window = null;
      var shown = new ManualResetEvent(false);
      var host = new Thread(() => {
        try {
          window = new SourceWindow(data, fromX, fromY);
          window.Shown += (sender, e) => shown.Set();
          Application.Run(window);
        } catch { shown.Set(); }
      });
      host.IsBackground = true;
      host.SetApartmentState(ApartmentState.STA);
      host.Start();
      if (!shown.WaitOne(WINDOW_WAIT_MS) || window == null) return false;

      Drive(window, fromX, fromY, targetX, targetY);
      if (!window.Started) {
        try { window.BeginInvoke(new Action(window.Close)); } catch { }
        return false;
      }
      host.Join(FINISH_WAIT_MS);
      return window.Result != DragDropEffects.None;
    }
  }

  /** Named pipe một chiều gửi khung thô I420 + âm thanh PCM cho tiến trình Node (một khách). Khách rớt → chờ khách mới. */
  static class RawPipe {
    static readonly object gate = new object();
    static NamedPipeServerStream pipe;
    public static volatile bool Connected;
    static int videoBusy = 0;
    static readonly byte[] videoHeader = new byte[12];
    static byte[] audioPacket = new byte[12 + 1920];

    /** Khung thô là toàn bộ màn hình: chỉ đúng tài khoản đang chạy mới mở được, không nhận kết nối qua mạng. */
    static PipeSecurity OwnerOnly() {
      var security = new PipeSecurity();
      security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
      security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
      return security;
    }

    public static void Start(string name) {
      var t = new Thread(() => {
        while (CastHost.Running) {
          try {
            var p = new NamedPipeServerStream(name, PipeDirection.Out, 1, PipeTransmissionMode.Byte, PipeOptions.None, 0, 8 * 1024 * 1024, OwnerOnly());
            p.WaitForConnection();
            lock (gate) { pipe = p; Connected = true; }
            while (CastHost.Running && p.IsConnected) Thread.Sleep(200);
          } catch {
            Thread.Sleep(300);
          } finally {
            lock (gate) { Connected = false; if (pipe != null) { try { pipe.Dispose(); } catch { } pipe = null; } }
          }
        }
      });
      t.IsBackground = true;
      t.Start();
    }

    /** Ghi khung hình video I420: nếu đường ống đang bận ghi khung trước thì bỏ qua khung mới để không chặn âm thanh. */
    public static void Write(int width, int height, byte[] data) {
      if (data == null || !Connected) return;
      if (Interlocked.CompareExchange(ref videoBusy, 1, 0) != 0) return;
      try {
        bool locked = false;
        try {
          Monitor.TryEnter(gate, 5, ref locked);
          if (!locked || pipe == null || !Connected) return;
          BitConverter.GetBytes(width).CopyTo(videoHeader, 0);
          BitConverter.GetBytes(height).CopyTo(videoHeader, 4);
          BitConverter.GetBytes(data.Length).CopyTo(videoHeader, 8);
          pipe.Write(videoHeader, 0, 12);
          pipe.Write(data, 0, data.Length);
        } catch {
          Connected = false;
          try { if (pipe != null) pipe.Dispose(); } catch { }
          pipe = null;
        } finally {
          if (locked) Monitor.Exit(gate);
        }
      } finally {
        Interlocked.Exchange(ref videoBusy, 0);
      }
    }

    /** Ghi khúc âm thanh 10 ms: gộp header + mẫu vào 1 lần Write nguyên tử để giảm độ trễ và tránh tách gói. */
    public static void WriteAudio(int sampleRate, int channels, byte[] pcm) {
      if (pcm == null || pcm.Length == 0 || channels <= 0 || sampleRate <= 0 || !Connected) return;
      lock (gate) {
        if (pipe == null || !Connected) return;
        try {
          int total = 12 + pcm.Length;
          if (audioPacket.Length < total) audioPacket = new byte[total];
          BitConverter.GetBytes(-channels).CopyTo(audioPacket, 0);
          BitConverter.GetBytes(sampleRate).CopyTo(audioPacket, 4);
          BitConverter.GetBytes(pcm.Length).CopyTo(audioPacket, 8);
          Buffer.BlockCopy(pcm, 0, audioPacket, 12, pcm.Length);
          pipe.Write(audioPacket, 0, total);
        } catch {
          Connected = false;
          try { if (pipe != null) pipe.Dispose(); } catch { }
          pipe = null;
        }
      }
    }
  }

  public static class CastScreen {
    static byte[] i420Raw;
    static byte[] scaleRaw;
    static byte[] scaleOut;
    static byte[] i420Out;
    static Bitmap scaleBuffer;
    static Bitmap thumbBmp;
    static byte[] thumbRaw;

    /** Kiểm tra tiến trình có truy cập được vùng màn hình nhận thao tác không (false = đang ở hộp thoại UAC hoặc màn hình khóa). */
    public static bool IsSecureDesktop() {
      IntPtr hDesk = IntPtr.Zero;
      try {
        hDesk = Native.OpenInputDesktop(0, false, 0x0100u);
        return hDesk == IntPtr.Zero;
      } catch {
        return false;
      } finally {
        if (hDesk != IntPtr.Zero) Native.CloseDesktop(hDesk);
      }
    }

    /** BGRX 32 bit → I420: tái sử dụng mảng đệm tĩnh (tránh GC LOH) và chia luồng song song theo cặp hàng chẵn/lẻ. */
    public static byte[] ToI420(Bitmap bmp, out int w, out int h) {
      w = bmp.Width & ~1;
      h = bmp.Height & ~1;
      int width = w;
      int height = h;
      var data = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        int stride = Math.Abs(data.Stride);
        int rawLen = stride * height;
        if (i420Raw == null || i420Raw.Length < rawLen) i420Raw = new byte[rawLen];
        byte[] raw = i420Raw;
        Marshal.Copy(data.Scan0, raw, 0, rawLen);
        int ySize = width * height;
        int totalLen = ySize + ySize / 2;
        if (i420Out == null || i420Out.Length != totalLen) i420Out = new byte[totalLen];
        byte[] outBuf = i420Out;
        int cw = width / 2;
        int uBase = ySize;
        int vBase = ySize + ySize / 4;
        int pairs = height / 2;

        Parallel.For(0, pairs, pair => {
          int y0 = pair * 2;
          int y1 = y0 + 1;
          int row0 = y0 * stride;
          int row1 = row0 + stride;
          int yRow0 = y0 * width;
          int yRow1 = y1 * width;
          int cRow = pair * cw;
          for (int x = 0; x < width; x += 2) {
            int i0 = row0 + x * 4;
            int i1 = i0 + 4;
            int i2 = row1 + x * 4;
            int i3 = i2 + 4;

            int b0 = raw[i0], g0 = raw[i0 + 1], r0 = raw[i0 + 2];
            int b1 = raw[i1], g1 = raw[i1 + 1], r1 = raw[i1 + 2];
            int b2 = raw[i2], g2 = raw[i2 + 1], r2 = raw[i2 + 2];
            int b3 = raw[i3], g3 = raw[i3 + 1], r3 = raw[i3 + 2];

            outBuf[yRow0 + x] = (byte)(((66 * r0 + 129 * g0 + 25 * b0 + 128) >> 8) + 16);
            outBuf[yRow0 + x + 1] = (byte)(((66 * r1 + 129 * g1 + 25 * b1 + 128) >> 8) + 16);
            outBuf[yRow1 + x] = (byte)(((66 * r2 + 129 * g2 + 25 * b2 + 128) >> 8) + 16);
            outBuf[yRow1 + x + 1] = (byte)(((66 * r3 + 129 * g3 + 25 * b3 + 128) >> 8) + 16);

            int bAvg = (b0 + b1 + b2 + b3) >> 2;
            int gAvg = (g0 + g1 + g2 + g3) >> 2;
            int rAvg = (r0 + r1 + r2 + r3) >> 2;
            int ci = cRow + (x >> 1);
            outBuf[uBase + ci] = (byte)(((-38 * rAvg - 74 * gAvg + 112 * bAvg + 128) >> 8) + 128);
            outBuf[vBase + ci] = (byte)(((112 * rAvg - 94 * gAvg - 18 * bAvg + 128) >> 8) + 128);
          }
        });
        return outBuf;
      } finally {
        bmp.UnlockBits(data);
      }
    }

    public static Rectangle GetBounds(int monitor) {
      if (monitor < 0 || monitor >= Screen.AllScreens.Length) {
        return SystemInformation.VirtualScreen;
      }
      return Screen.AllScreens[monitor].Bounds;
    }

    public static List<Dictionary<string, object>> GetScreens() {
      var list = new List<Dictionary<string, object>>();
      var all = Screen.AllScreens;
      for (int i = 0; i < all.Length; i++) {
        var s = all[i];
        var d = new Dictionary<string, object>();
        d["index"] = i;
        d["name"] = "Màn hình " + (i + 1) + (s.Primary ? " (Chính)" : "");
        d["primary"] = s.Primary;
        d["width"] = s.Bounds.Width;
        d["height"] = s.Bounds.Height;
        d["x"] = s.Bounds.X;
        d["y"] = s.Bounds.Y;
        list.Add(d);
      }
      return list;
    }

    /** Chụp vùng màn hình vào ảnh có sẵn (không kèm con trỏ). */
    public static void CopyScreen(Bitmap dst, Rectangle r) {
      try {
        using (var g = Graphics.FromImage(dst)) {
          g.CopyFromScreen(r.Left, r.Top, 0, 0, r.Size);
        }
      } catch {
      }
    }

    const int CURSOR_PATCH = 128;
    static Bitmap cursorPatch;
    static byte[] cursorSaved;
    static Rectangle cursorSavedRect = Rectangle.Empty;

    /**
     * Vẽ con trỏ thật của Windows thẳng lên khung, chỉ đụng vùng CURSOR_PATCH quanh con trỏ; RestoreCursorPatch trả vùng đó về như cũ sau khi
     * khung đã gửi (khung còn dùng để so thay đổi và lần sau chỉ con trỏ đổi thì không chụp lại). Trước đây chép nguyên khung sang bản sao rồi vẽ:
     * đo 13/11/2026 tốn 19,4 ms mỗi khung 1920×1080, là khâu đắt nhất của bộ quay. Trả về false khi không vẽ gì.
     */
    public static bool DrawCursorInPlace(Bitmap frame, Rectangle r) {
      cursorSavedRect = Rectangle.Empty;
      try {
        Native.CURSORINFO pci;
        pci.cbSize = Marshal.SizeOf(typeof(Native.CURSORINFO));
        if (!Native.GetCursorInfo(out pci) || (pci.flags & Native.CURSOR_SHOWING) == 0) return false;
        IntPtr shape = SystemCursorHider.ShapeOf(pci.hCursor);
        var hot = CursorTracker.Hotspot(shape);
        int cursorX = pci.ptScreenPos.x - hot.X - r.Left;
        int cursorY = pci.ptScreenPos.y - hot.Y - r.Top;
        var area = Rectangle.Intersect(new Rectangle(cursorX, cursorY, CURSOR_PATCH, CURSOR_PATCH), new Rectangle(0, 0, frame.Width, frame.Height));
        if (area.Width <= 0 || area.Height <= 0) return false;
        if (cursorPatch == null) cursorPatch = new Bitmap(CURSOR_PATCH, CURSOR_PATCH, PixelFormat.Format32bppRgb);
        int rowBytes = area.Width * 4;
        if (cursorSaved == null) cursorSaved = new byte[CURSOR_PATCH * CURSOR_PATCH * 4];
        CopyRegion(frame, area, cursorSaved, true);
        CopyRegion(cursorPatch, new Rectangle(0, 0, area.Width, area.Height), cursorSaved, false);
        using (var g = Graphics.FromImage(cursorPatch)) {
          IntPtr hdc = g.GetHdc();
          try {
            Native.DrawIcon(hdc, cursorX - area.X, cursorY - area.Y, shape);
          } finally {
            g.ReleaseHdc(hdc);
          }
        }
        var drawn = new byte[area.Height * rowBytes];
        CopyRegion(cursorPatch, new Rectangle(0, 0, area.Width, area.Height), drawn, true);
        CopyRegion(frame, area, drawn, false);
        cursorSavedRect = area;
        return true;
      } catch {
        return false;
      }
    }

    /** Trả vùng dưới con trỏ về ảnh màn hình thật (xem DrawCursorInPlace). */
    public static void RestoreCursorPatch(Bitmap frame) {
      if (cursorSavedRect.IsEmpty) return;
      try { CopyRegion(frame, cursorSavedRect, cursorSaved, false); } catch { }
      cursorSavedRect = Rectangle.Empty;
    }

    /** Chép từng hàng giữa một vùng của bitmap 32bpp và mảng liền (hàng nối tiếp, mỗi hàng area.Width * 4 byte). */
    static void CopyRegion(Bitmap bmp, Rectangle area, byte[] buffer, bool toBuffer) {
      var data = bmp.LockBits(area, toBuffer ? ImageLockMode.ReadOnly : ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
      try {
        int rowBytes = area.Width * 4;
        for (int y = 0; y < area.Height; y++) {
          var row = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
          if (toBuffer) Marshal.Copy(row, buffer, y * rowBytes, rowBytes);
          else Marshal.Copy(buffer, y * rowBytes, row, rowBytes);
        }
      } finally {
        bmp.UnlockBits(data);
      }
    }

    /** Song tuyến tính chia theo hàng trên nhiều nhân: GDI+ DrawImage chỉ chạy một nhân, đo 14 ms mỗi khung từ 1080p xuống 1280, là khâu đắt nhất của bộ quay. */
    static void ScaleBilinear(Bitmap src, Bitmap dst) {
      int sw = src.Width, sh = src.Height, dw = dst.Width, dh = dst.Height;
      var sd = src.LockBits(new Rectangle(0, 0, sw, sh), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        var dd = dst.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
        try {
          int sStride = Math.Abs(sd.Stride), dStride = Math.Abs(dd.Stride);
          int sLen = sStride * sh, dLen = dStride * dh;
          if (scaleRaw == null || scaleRaw.Length < sLen) scaleRaw = new byte[sLen];
          if (scaleOut == null || scaleOut.Length < dLen) scaleOut = new byte[dLen];
          byte[] raw = scaleRaw, output = scaleOut;
          Marshal.Copy(sd.Scan0, raw, 0, sLen);
          long xStep = ((long)(sw - 1) << 16) / Math.Max(1, dw - 1);
          long yStep = ((long)(sh - 1) << 16) / Math.Max(1, dh - 1);
          Parallel.For(0, dh, y => {
            long fy = y * yStep;
            int sy = (int)(fy >> 16);
            int wy = (int)((fy >> 8) & 0xFF);
            int row0 = sy * sStride;
            int row1 = (sy + 1 < sh ? sy + 1 : sy) * sStride;
            int o = y * dStride;
            for (int x = 0; x < dw; x++, o += 4) {
              long fx = x * xStep;
              int sx = (int)(fx >> 16);
              int wx = (int)((fx >> 8) & 0xFF);
              int a = sx * 4;
              int b = (sx + 1 < sw ? sx + 1 : sx) * 4;
              for (int c = 0; c < 3; c++) {
                int top = raw[row0 + a + c] * (256 - wx) + raw[row0 + b + c] * wx;
                int bottom = raw[row1 + a + c] * (256 - wx) + raw[row1 + b + c] * wx;
                output[o + c] = (byte)((top * (256 - wy) + bottom * wy) >> 16);
              }
              output[o + 3] = 255;
            }
          });
          Marshal.Copy(output, 0, dd.Scan0, dLen);
        } finally {
          dst.UnlockBits(dd);
        }
      } finally {
        src.UnlockBits(sd);
      }
    }

    // Thu nhỏ mạnh (mỗi điểm đích phủ từ ~1,33 điểm nguồn trở lên: QHD/4K/HiDPI xuống 1280–1920) thì song tuyến tính 2 điểm bỏ sót điểm
    // nguồn, chữ nét mảnh bị răng cưa / đứt nét — lấy trung bình vùng (01/12/2026). Thu nhẹ hơn thì song tuyến tính vẫn nét hơn.
    const double AREA_SCALE_MAX_RATIO = 0.75;

    /** Bảng một trục cho trung bình vùng: điểm đích i phủ nguồn [start, end], trọng số điểm đầu / cuối theo 1/256 điểm, tổng = total. */
    static void AreaAxis(int sn, int dn, int[] start, int[] end, int[] wFirst, int[] wLast, int[] total) {
      for (int i = 0; i < dn; i++) {
        long p0 = (long)i * sn * 256 / dn, p1 = (long)(i + 1) * sn * 256 / dn;
        int s0 = (int)(p0 >> 8), s1 = (int)((p1 - 1) >> 8);
        if (s1 >= sn) s1 = sn - 1;
        start[i] = s0; end[i] = s1; total[i] = (int)(p1 - p0);
        if (s0 == s1) { wFirst[i] = (int)(p1 - p0); wLast[i] = 0; }
        else { wFirst[i] = 256 - (int)(p0 & 255); wLast[i] = (int)(p1 - ((long)s1 << 8)); }
      }
    }

    /** Trung bình vùng (lọc hộp có trọng số mép) chia theo hàng đích trên nhiều nhân; mỗi luồng giữ một mảng cộng dồn riêng. */
    static void ScaleArea(Bitmap src, Bitmap dst) {
      int sw = src.Width, sh = src.Height, dw = dst.Width, dh = dst.Height;
      var xs = new int[dw]; var xe = new int[dw]; var xf = new int[dw]; var xl = new int[dw]; var xt = new int[dw];
      var ys = new int[dh]; var ye = new int[dh]; var yf = new int[dh]; var yl = new int[dh]; var yt = new int[dh];
      AreaAxis(sw, dw, xs, xe, xf, xl, xt);
      AreaAxis(sh, dh, ys, ye, yf, yl, yt);
      var sd = src.LockBits(new Rectangle(0, 0, sw, sh), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        var dd = dst.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
        try {
          int sStride = Math.Abs(sd.Stride), dStride = Math.Abs(dd.Stride);
          int sLen = sStride * sh, dLen = dStride * dh;
          if (scaleRaw == null || scaleRaw.Length < sLen) scaleRaw = new byte[sLen];
          if (scaleOut == null || scaleOut.Length < dLen) scaleOut = new byte[dLen];
          byte[] raw = scaleRaw, output = scaleOut;
          Marshal.Copy(sd.Scan0, raw, 0, sLen);
          Parallel.For(0, dh, () => new int[dw * 3], (y, loop, acc) => {
            Array.Clear(acc, 0, acc.Length);
            for (int sy = ys[y]; sy <= ye[y]; sy++) {
              int wy = sy == ys[y] ? yf[y] : (sy == ye[y] ? yl[y] : 256);
              if (wy <= 0) continue;
              int row = sy * sStride;
              for (int x = 0; x < dw; x++) {
                int b = 0, g = 0, r = 0;
                for (int sx = xs[x]; sx <= xe[x]; sx++) {
                  int wx = sx == xs[x] ? xf[x] : (sx == xe[x] ? xl[x] : 256);
                  int p = row + sx * 4;
                  b += raw[p] * wx; g += raw[p + 1] * wx; r += raw[p + 2] * wx;
                }
                int t = xt[x], k = x * 3;
                // Trung bình hàng giữ 8 bit lẻ (x256) để cộng dồn theo cột không mất chính xác.
                acc[k] += (int)(((long)b << 8) / t) * wy;
                acc[k + 1] += (int)(((long)g << 8) / t) * wy;
                acc[k + 2] += (int)(((long)r << 8) / t) * wy;
              }
            }
            long div = (long)yt[y] << 8;
            int o = y * dStride;
            for (int x = 0; x < dw; x++, o += 4) {
              int k = x * 3;
              output[o] = (byte)Math.Min(255L, (acc[k] + div / 2) / div);
              output[o + 1] = (byte)Math.Min(255L, (acc[k + 1] + div / 2) / div);
              output[o + 2] = (byte)Math.Min(255L, (acc[k + 2] + div / 2) / div);
              output[o + 3] = 255;
            }
            return acc;
          }, acc => { });
          Marshal.Copy(output, 0, dd.Scan0, dLen);
        } finally {
          dst.UnlockBits(dd);
        }
      } finally {
        src.UnlockBits(sd);
      }
    }

    public static Bitmap Scale(Bitmap src, int maxWidth) {
      return ScaleInto(src, maxWidth, ref scaleBuffer);
    }

    /** Thu nhỏ vào bộ đệm riêng của nơi gọi: ảnh nét (độ rộng khác video) dùng chung một bộ đệm thì mỗi lượt đổi cỡ lại cấp phát hàng chục MB. */
    public static Bitmap ScaleInto(Bitmap src, int maxWidth, ref Bitmap buffer) {
      if (src.Width <= maxWidth) return src;
      int h = (int)Math.Round(src.Height * (double)maxWidth / src.Width);
      if (buffer == null || buffer.Width != maxWidth || buffer.Height != h) {
        if (buffer != null) buffer.Dispose();
        buffer = new Bitmap(maxWidth, h, PixelFormat.Format32bppRgb);
      }
      if ((double)maxWidth / src.Width <= AREA_SCALE_MAX_RATIO) ScaleArea(src, buffer);
      else ScaleBilinear(src, buffer);
      return buffer;
    }

    public static byte[] Jpeg(Bitmap bmp, int quality) {
      var encoders = ImageCodecInfo.GetImageEncoders();
      ImageCodecInfo codec = null;
      for (int i = 0; i < encoders.Length; i++) {
        if (encoders[i].MimeType == "image/jpeg") { codec = encoders[i]; break; }
      }
      if (codec == null) {
        using (var ms = new MemoryStream()) { bmp.Save(ms, ImageFormat.Jpeg); return ms.ToArray(); }
      }
      var p = new EncoderParameters(1);
      p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
      using (var ms = new MemoryStream()) {
        bmp.Save(ms, codec, p);
        return ms.ToArray();
      }
    }

    public static byte[] Thumb(Bitmap src) {
      var t = new byte[64 * 36];
      if (thumbBmp == null) thumbBmp = new Bitmap(64, 36, PixelFormat.Format24bppRgb);
      using (var g = Graphics.FromImage(thumbBmp)) {
        g.DrawImage(src, 0, 0, 64, 36);
      }
      var data = thumbBmp.LockBits(new Rectangle(0, 0, 64, 36), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
      try {
        int stride = Math.Abs(data.Stride);
        int len = stride * 36;
        if (thumbRaw == null || thumbRaw.Length < len) thumbRaw = new byte[len];
        Marshal.Copy(data.Scan0, thumbRaw, 0, len);
        for (int y = 0; y < 36; y++) {
          int rowOffset = y * stride;
          int outOffset = y * 64;
          for (int x = 0; x < 64; x++) {
            int idx = rowOffset + x * 3;
            int b = thumbRaw[idx];
            int gVal = thumbRaw[idx + 1];
            int r = thumbRaw[idx + 2];
            t[outOffset + x] = (byte)((r * 3 + gVal * 6 + b) / 10);
          }
        }
      } finally {
        thumbBmp.UnlockBits(data);
      }
      return t;
    }

    public static double Diff(byte[] a, byte[] b) {
      if (a == null || b == null) return 255;
      long s = 0;
      for (int i = 0; i < a.Length; i++) s += Math.Abs(a[i] - b[i]);
      return (double)s / a.Length;
    }

    /** Hai khung giống hệt từng điểm ảnh — ~0,3 ms ở 1080p, rẻ hơn tạo ảnh thu nhỏ. */
    public static bool SameFrame(Bitmap a, Bitmap b) {
      if (a == null || b == null || a.Width != b.Width || a.Height != b.Height) return false;
      var rect = new Rectangle(0, 0, a.Width, a.Height);
      var da = a.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        var db = b.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        try {
          return Native.memcmp(da.Scan0, db.Scan0, (UIntPtr)(ulong)((long)Math.Abs(da.Stride) * a.Height)) == 0;
        } finally {
          b.UnlockBits(db);
        }
      } finally {
        a.UnlockBits(da);
      }
    }
  }

  /**
   * Người ngồi trước máy được ưu tiên chuột (12/11/2026: chủ máy không di được chuột vì một thiết bị khác đang mở xem màn hình, mỗi lần rê ở
   * đó là con trỏ bị kéo về). Phiên ghi lại vị trí con trỏ sau mỗi lần tự đặt; con trỏ đã rời chỗ đó thì người ở máy vừa dùng chuột, thao tác
   * chuột từ xa bị bỏ trong HOLD_MS kể từ lần dời gần nhất. Nhả nút vẫn chạy để không kẹt nút.
   */
  /**
   * Bản sao khung gốc (không kèm con trỏ) của lần so gần nhất (01/12/2026). So với khung mới để biết vùng nào đổi: đổi nhỏ (con trỏ soạn
   * thảo nhấp nháy, gõ vài chữ, đồng hồ) không hoãn ảnh nét, và khi ảnh nét đang phủ thì chỉ gửi mảnh ảnh nét vùng đó.
   */
  public class StillRef {
    const int BLOCK_PX = 16;
    // Dải dòng đổi cao quá phần này của khung thì coi là đổi lớn luôn, khỏi dò cột (dò cột cả khung tốn vài chục ms).
    const double TALL_BAND_RATIO = 0.6;

    byte[] bytes;
    GCHandle pin;
    int width, height, stride;
    public bool Active { get { return bytes != null; } }

    public void Take(Bitmap frame) {
      int w = frame.Width, h = frame.Height;
      var d = frame.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        int s = Math.Abs(d.Stride);
        if (bytes == null || bytes.Length != s * h) {
          Clear();
          bytes = new byte[s * h];
          pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        }
        width = w;
        height = h;
        stride = s;
        Marshal.Copy(d.Scan0, bytes, 0, s * h);
      } finally {
        frame.UnlockBits(d);
      }
    }

    /** Chép lại các dòng của những vùng đã xử lý vào bản giữ. */
    public void Refresh(Bitmap frame, List<Rectangle> areas) {
      if (bytes == null || frame.Width != width || frame.Height != height || areas.Count == 0) return;
      var d = frame.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        foreach (var area in areas) {
          int bottom = Math.Min(height, area.Bottom);
          for (int y = Math.Max(0, area.Top); y < bottom; y++) Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), bytes, y * stride, width * 4);
        }
      } finally {
        frame.UnlockBits(d);
      }
    }

    public void Clear() {
      if (pin.IsAllocated) pin.Free();
      bytes = null;
    }

    /**
     * Các vùng khác bản giữ (toạ độ khung gốc), mỗi cụm dòng đổi gần nhau một hình chữ nhật: hai chỗ đổi xa nhau (con trỏ soạn thảo giữa
     * màn hình + vòng xoay ở góc) không bị tính thành một vùng lớn. Rỗng = giống hệt; khác cỡ / chưa giữ = cả khung.
     */
    public List<Rectangle> Dirty(Bitmap frame) {
      var areas = new List<Rectangle>();
      var whole = new Rectangle(0, 0, frame.Width, frame.Height);
      if (bytes == null || frame.Width != width || frame.Height != height) {
        areas.Add(whole);
        return areas;
      }
      var d = frame.LockBits(whole, ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        long a = d.Scan0.ToInt64();
        long b = pin.AddrOfPinnedObject().ToInt64();
        int fs = d.Stride;
        bool[] rows = ChangedRows(a, fs, b, width * 4);
        for (int y = 0; y < height; y++) {
          if (!rows[y]) continue;
          int top = y, bottom = y;
          for (y++; y < height && y - bottom <= BLOCK_PX; y++) if (rows[y]) bottom = y;
          areas.Add(Columns(a, fs, b, top, bottom));
          y = bottom;
        }
        return areas;
      } finally {
        frame.UnlockBits(d);
      }
    }

    /** Hình chữ nhật của một cụm dòng đổi [top, bottom]: dò cột đầu / cuối khác nhau theo ô BLOCK_PX. */
    Rectangle Columns(long a, int fs, long b, int top, int bottom) {
      if (bottom - top + 1 > height * TALL_BAND_RATIO) return new Rectangle(0, top, width, bottom - top + 1);
      int blocks = (width + BLOCK_PX - 1) / BLOCK_PX;
      int lb = blocks, rb = -1;
      for (int y = top; y <= bottom; y++) {
        long ra = a + (long)y * fs, rbase = b + (long)y * stride;
        for (int k = 0; k < lb; k++) {
          if (!SameBlock(ra, rbase, k)) { lb = k; break; }
        }
        for (int k = blocks - 1; k > rb; k--) {
          if (!SameBlock(ra, rbase, k)) { rb = k; break; }
        }
      }
      int x0 = lb * BLOCK_PX;
      int x1 = Math.Min(width, (rb + 1) * BLOCK_PX);
      return new Rectangle(x0, top, x1 - x0, bottom - top + 1);
    }

    /**
     * Dòng nào đổi. Chia dải dòng cho nhiều luồng: so tuần tự cả khung 4K mất ~20–30 ms (đọc 2 × 33 MB), mà khi ảnh nét bật thì mỗi khung
     * đổi đều phải so.
     */
    bool[] ChangedRows(long a, int fs, long b, int rowBytes) {
      int chunks = Math.Max(1, Math.Min(Environment.ProcessorCount, 8));
      int per = (height + chunks - 1) / chunks;
      var rows = new bool[height];
      int h = height, s = stride;
      Parallel.For(0, chunks, c => {
        int end = Math.Min(h, (c + 1) * per);
        for (int y = c * per; y < end; y++) rows[y] = !Same(a + (long)y * fs, b + (long)y * s, rowBytes);
      });
      return rows;
    }

    bool SameBlock(long rowA, long rowB, int k) {
      int px = Math.Min(BLOCK_PX, width - k * BLOCK_PX);
      long off = (long)k * BLOCK_PX * 4;
      return Same(rowA + off, rowB + off, px * 4);
    }

    static bool Same(long a, long b, int count) {
      return Native.memcmp(new IntPtr(a), new IntPtr(b), (UIntPtr)(uint)count) == 0;
    }
  }

  public static class LocalPointerGuard {
    public const int TOLERANCE_PX = 4;
    public const int HOLD_MS = 1500;
    static readonly object gate = new object();
    static readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
    static bool placed;
    static int lastX, lastY;
    static long localUntil = -1;

    /** Đồng hồ chung của luồng đọc lệnh và luồng canh con trỏ ẩn. */
    public static long Now() { return clock.ElapsedMilliseconds; }

    public static void Reset() { lock (gate) { placed = false; localUntil = -1; } }

    /** Gọi ngay sau khi phiên tự đặt con trỏ, với vị trí đọc lại (Windows có thể kẹp vào mép màn hình). */
    public static void Placed(int x, int y) { lock (gate) { placed = true; lastX = x; lastY = y; } }

    /** Đúng khi người ở máy vừa dùng chuột (x, y: vị trí hiện tại; nowMs: đồng hồ tăng dần). */
    public static bool LocalActive(int x, int y, long nowMs) {
      lock (gate) {
        if (placed && (Math.Abs(x - lastX) > TOLERANCE_PX || Math.Abs(y - lastY) > TOLERANCE_PX)) localUntil = nowMs + HOLD_MS;
        lastX = x;
        lastY = y;
        return localUntil >= 0 && nowMs < localUntil;
      }
    }
  }

  /**
   * Ẩn con trỏ trên màn hình máy trong lúc người xem từ xa đang điều khiển chuột (12/11/2026: chủ máy thấy con trỏ nhảy theo người xem,
   * khó chịu). Windows không có lệnh ẩn con trỏ toàn máy: thay các con trỏ chuẩn bằng con trỏ trong suốt (SetSystemCursor), trả lại bằng
   * SPI_SETCURSORS (nạp lại bộ con trỏ người dùng đang chọn). Hiện lại khi người ở máy động vào chuột, khi người xem thôi thao tác chuột
   * IDLE_SHOW_MS, khi phiên dừng hay tiến trình thoát; đầu mỗi phiên cũng trả lại một lần phòng phiên trước chết giữa chừng (CLI cũng tự trả
   * khi tiến trình này chết). Người xem vẫn thấy hình con trỏ thật nhờ bản sao chụp trước khi ẩn (ShapeOf). Con trỏ riêng của ứng dụng
   * (không thuộc bộ chuẩn) không ẩn được.
   */
  public static class SystemCursorHider {
    public const int IDLE_SHOW_MS = 3000;
    const int POLL_MS = 50;
    const uint SPI_SETCURSORS = 0x0057;
    static readonly uint[] Ids = { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651, 32671, 32672 };
    static readonly object gate = new object();
    static readonly Dictionary<IntPtr, IntPtr> originals = new Dictionary<IntPtr, IntPtr>();
    static volatile bool hidden;
    static long lastRemoteMs;
    static Thread watcher;

    public static bool Hidden { get { return hidden; } }

    public static void Init() {
      Restore();
      AppDomain.CurrentDomain.ProcessExit += delegate { Show(); };
    }

    /** Người xem vừa thao tác chuột (đã qua LocalPointerGuard): ẩn con trỏ trên máy nếu chưa ẩn. */
    public static void RemoteInput() {
      lock (gate) {
        lastRemoteMs = LocalPointerGuard.Now();
        if (hidden) return;
        for (int i = 0; i < Ids.Length; i++) {
          IntPtr sys = Native.LoadCursor(IntPtr.Zero, new IntPtr((int)Ids[i]));
          if (sys == IntPtr.Zero) continue;
          if (!originals.ContainsKey(sys)) {
            IntPtr copy = Native.CopyIcon(sys);
            if (copy != IntPtr.Zero) originals[sys] = copy;
          }
          IntPtr blank = Blank();
          if (blank != IntPtr.Zero && !Native.SetSystemCursor(blank, Ids[i])) Native.DestroyCursor(blank);
        }
        hidden = true;
        Notify(true);
        if (watcher == null) {
          watcher = new Thread(Watch);
          watcher.IsBackground = true;
          watcher.Start();
        }
      }
    }

    public static void Show() {
      lock (gate) {
        if (!hidden) return;
        hidden = false;
        Restore();
        Notify(false);
      }
    }

    /** Hình thật của con trỏ để gửi / vẽ cho người xem trong lúc con trỏ trên máy đang bị ẩn. */
    public static IntPtr ShapeOf(IntPtr handle) {
      IntPtr copy;
      lock (gate) {
        if (hidden && originals.TryGetValue(handle, out copy)) return copy;
      }
      return handle;
    }

    static void Restore() {
      try { Native.SystemParametersInfo(SPI_SETCURSORS, 0, IntPtr.Zero, 0); } catch { }
    }

    static IntPtr Blank() {
      var and = new byte[32 * 32 / 8];
      for (int i = 0; i < and.Length; i++) and[i] = 0xFF;
      return Native.CreateCursor(IntPtr.Zero, 0, 0, 32, 32, and, new byte[32 * 32 / 8]);
    }

    static void Watch() {
      while (true) {
        Thread.Sleep(POLL_MS);
        if (!hidden) continue;
        try {
          Native.POINT p;
          bool local = Native.GetCursorPos(out p) && LocalPointerGuard.LocalActive(p.x, p.y, LocalPointerGuard.Now());
          long idle;
          lock (gate) idle = LocalPointerGuard.Now() - lastRemoteMs;
          if (local || idle > IDLE_SHOW_MS) Show();
        } catch {
        }
      }
    }

    static void Notify(bool value) {
      try {
        var msg = Out.Msg("cursor_hidden");
        msg["hidden"] = value;
        Out.Send(msg);
      } catch {
      }
    }
  }

  public static class CastHost {
    const long JPEG_SMALL_CHANGE_INTERVAL_MS = 200;
    const double JPEG_BIG_CHANGE_DIFF = 4.5;
    const long JPEG_IDLE_REFRESH_MS = 8000;
    const long SCREENS_REFRESH_MS = 2000;
    const int RATIO_SCALE = 65535;
    static volatile bool running = true;
    public static bool Running { get { return running; } }
    static volatile bool jpegEnabled = true;
    static volatile bool refreshRequested = false;
    static bool rawEnabled = false;
    static volatile int currentMonitor = -1;
    static Rectangle currentBounds;
    public static Rectangle CurrentBounds { get { return currentBounds; } }
    static int currentImageWidth = 0;
    static int currentImageHeight = 0;
    static volatile int targetMaxFps = 15;
    static volatile int targetMaxWidth = 1366;
    static volatile int targetQuality = 65;
    // Ảnh mở màn (12/11/2026): một ảnh JPEG nét lúc mở phiên trên mạng đã biết là tốt, người xem giữ trên khung tới khi video đủ nét.
    // 0 = không có; gửi xong một lần thì về 0.
    static volatile int leadInWidth = 0;
    static volatile int leadInQuality = 80;
    // Ảnh nét lúc đứng yên (01/12/2026): video giữ băng thông thấp nên màn hình tĩnh vẫn mờ (bộ mã hoá chỉ nhận khung giữ nhịp 1 lần/giây,
    // ước lượng băng thông không tăng). Màn hình yên đủ still_image_after_ms kể từ lần đổi thật cuối -> gửi MỘT ảnh JPEG nét (độ rộng /
    // chất lượng riêng) đánh dấu still; người xem phủ lên video tới khung có chg. 0 = tắt (người xem cũ không xin thì không gửi).
    static volatile int stillImageWidth = 0;
    static volatile int stillImageQuality = 85;
    static volatile int stillImageAfterMs = 700;
    static volatile bool stillResend = false;
    // Mảnh vá ảnh nét: vùng đổi không quá STILL_PATCH_MAX_AREA diện tích khung thì chỉ gửi mảnh nét vùng đó (cách nhau ít nhất
    // STILL_PATCH_MIN_GAP_MS). Mảnh vá dồn quá STILL_PATCH_BUDGET_BYTES trong STILL_PATCH_WINDOW_MS (đang chạy video / cuộn trong một khung
    // nhỏ) thì thôi vá, bỏ ảnh nét về video. Toạ độ mảnh căn theo STILL_PATCH_ALIGN điểm ảnh của ảnh nét = trùng lưới khối JPEG của ảnh gốc.
    const double STILL_PATCH_MAX_AREA = 0.12;
    const long STILL_PATCH_MIN_GAP_MS = 100;
    const long STILL_PATCH_WINDOW_MS = 2000;
    const long STILL_PATCH_BUDGET_BYTES = 600 * 1024;
    const int STILL_PATCH_ALIGN = 16;
    // Đổi nhỏ không hoãn ảnh nét, nhưng vùng nhỏ chạy liên tục (video nhỏ) đã làm vượt ngân sách vá thì trong khoảng này đổi nhỏ cũng tính
    // là đổi thật, khỏi lặp gửi ảnh nét rồi bỏ.
    const long STILL_OVER_BUDGET_COOLDOWN_MS = 10000;
    static readonly StillRef stillRef = new StillRef();
    static int stillIdSeq = 0;
    static Bitmap stillScaleBuffer;
    // Thao tác vừa thực thi (bấm, phím, cuộn...) đánh thức vòng quay đang ngủ giữa hai khung: chụp ngay phản hồi của máy thay vì chờ hết
    // nhịp khung (66 ms ở 15 khung/giây, 125 ms ở 8). Hai lần gửi vẫn cách nhau ít nhất INPUT_WAKE_MIN_GAP_MS (12/11/2026).
    static readonly AutoResetEvent inputWake = new AutoResetEvent(false);
    const int INPUT_WAKE_MIN_GAP_MS = 16;
    // Đo bấm -> thấy hình đổi (12/11/2026): số thao tác (iseq) người xem gửi kèm, vừa thực thi xong thì ghi lại; khung đầu tiên có thay đổi
    // sau đó mang iseq + iseq_ms (từ lúc thực thi tới lúc gửi khung: ứng dụng phản hồi + chụp) để người xem tính độ trễ.
    static int inputEchoSeq = 0;
    static long inputEchoAtMs = 0;
    static readonly System.Diagnostics.Stopwatch echoClock = System.Diagnostics.Stopwatch.StartNew();
    static bool lastSecureDesktop = false;
    static long lastScreensMs = -SCREENS_REFRESH_MS;

    public static void Run(string argsJson) {
      Native.UsePerMonitorDpi();
      // Máy bận (đo 13/11/2026: CPU 50–95 %) thì luồng quay mức thường bị giành CPU, khung tới chậm từng đợt; trên mức thường vẫn nhường ứng dụng
      // người dùng đang dùng (không lên High / Realtime).
      try { System.Diagnostics.Process.GetCurrentProcess().PriorityClass = System.Diagnostics.ProcessPriorityClass.AboveNormal; } catch { }
      try { Thread.CurrentThread.Priority = ThreadPriority.AboveNormal; } catch { }
      SystemCursorHider.Init();
      Native.timeBeginPeriod(1);
      var a = Out.Parse(argsJson);
      long inputTag;
      if (a.ContainsKey("input_tag") && long.TryParse(Convert.ToString(a["input_tag"]), out inputTag) && inputTag > 0 && inputTag <= 0xFFFFFFFFL) Native.InputTag = new UIntPtr((ulong)inputTag);
      currentMonitor = a.ContainsKey("monitor") ? Convert.ToInt32(a["monitor"]) : -1;
      targetMaxFps = a.ContainsKey("max_fps") ? Convert.ToInt32(a["max_fps"]) : 15;
      if (targetMaxFps < 1) targetMaxFps = 1;
      if (targetMaxFps > 60) targetMaxFps = 60;
      targetMaxWidth = a.ContainsKey("max_width") ? Convert.ToInt32(a["max_width"]) : 1366;
      targetQuality = a.ContainsKey("quality") ? Convert.ToInt32(a["quality"]) : 65;
      string pipeName = a.ContainsKey("pipe") ? Convert.ToString(a["pipe"]) : "";
      if (!string.IsNullOrEmpty(pipeName)) { rawEnabled = true; RawPipe.Start(pipeName); }
      if (a.ContainsKey("audio") && a["audio"] is bool) LoopbackAudio.SetEnabled((bool)a["audio"]);
      if (rawEnabled) LoopbackAudio.Start();
      ClipboardSync.Init();

      currentBounds = CastScreen.GetBounds(currentMonitor);

      // Luồng đọc lệnh điều khiển từ xa từ stdin
      var inputThread = new Thread(ReadInputLoop);
      inputThread.IsBackground = true;
      inputThread.Start();
      inputExecutor = new Thread(ExecuteInputLoop);
      inputExecutor.IsBackground = true;
      inputExecutor.Start();

      var readyMsg = Out.Msg("ready");
      readyMsg["monitor"] = currentMonitor;
      readyMsg["screens"] = CastScreen.GetScreens();
      readyMsg["bounds"] = new Dictionary<string, object> {
        { "x", currentBounds.X }, { "y", currentBounds.Y },
        { "width", currentBounds.Width }, { "height", currentBounds.Height }
      };
      Out.Send(readyMsg);

      var clock = System.Diagnostics.Stopwatch.StartNew();
      var source = new FrameSource();
      var hostStats = new HostStats();
      CursorTracker.Start();
      byte[] lastJpegThumb = null;
      bool changePending = false;
      int lastCursorSeq = -1;
      long lastSendMs = 0;
      long lastJpegMs = 0;
      bool jpegSettled = false;
      long lastAuxCheckMs = 0;
      long lastRealChangeMs = 0;
      bool stillSent = false;
      bool patchPending = false;
      long lastPatchMs = 0;
      long patchWindowMs = 0;
      long patchWindowBytes = 0;
      long smallChangeHoldsUntilMs = 0;

      while (running) {
        long frameStartMs = clock.ElapsedMilliseconds;
        long targetFrameInterval = 1000 / Math.Max(1, targetMaxFps);
        try {
          if (frameStartMs - lastAuxCheckMs >= 250) {
            lastAuxCheckMs = frameStartMs;
            ClipboardSync.Poll();
            bool sec = CastScreen.IsSecureDesktop();
            if (sec != lastSecureDesktop) {
              lastSecureDesktop = sec;
              var secMsg = Out.Msg("secure_desktop");
              secMsg["active"] = sec;
              Out.Send(secMsg);
            }
          }
          currentBounds = CastScreen.GetBounds(currentMonitor);
          if (source.Capture(currentBounds, (int)targetFrameInterval, frameStartMs)) {
            changePending = true;
            hostStats.OnChange(source.Frame, clock.ElapsedMilliseconds);
          }
          bool cursorInFrame = CursorTracker.DrawInFrame;
          int cursorSeq = CursorTracker.Seq;
          bool cursorMoved = cursorInFrame && cursorSeq != lastCursorSeq;
          if (cursorMoved) changePending = true;
          long nowMs = clock.ElapsedMilliseconds;
          bool forceKeepAlive = (nowMs - lastSendMs) >= 1000;
          bool refresh = refreshRequested;
          if (refresh) {
            refreshRequested = false;
            lastScreensMs = -SCREENS_REFRESH_MS;
            // Người xem mới vào / đổi thông số: màn hình đang yên vẫn được gửi lại ảnh nét.
            stillSent = false;
          }
          if (stillResend) { stillResend = false; stillSent = false; }

          bool jpegMode = jpegEnabled || !rawEnabled;
          bool sendChange = changePending;
          if (sendChange && jpegMode && lastJpegThumb != null && (nowMs - lastSendMs) < JPEG_SMALL_CHANGE_INTERVAL_MS) {
            sendChange = CastScreen.Diff(CastScreen.Thumb(source.Frame), lastJpegThumb) > JPEG_BIG_CHANGE_DIFF;
          }

          if (sendChange || forceKeepAlive || refresh) {
            changePending = false;
            lastSendMs = nowMs;
            lastCursorSeq = cursorSeq;
            // Mỗi ảnh JPEG là nguyên màn hình đi qua máy chủ. Màn hình đứng yên chỉ gửi gói giữ nhịp không ảnh; sau lần đổi cuối gửi lại một ảnh phòng ảnh trước bị rơi (đường này không gửi lại), rồi thưa hẳn.
            bool changed = sendChange || refresh;
            bool withJpeg = jpegMode && (changed || !jpegSettled || nowMs - lastJpegMs >= JPEG_IDLE_REFRESH_MS);
            jpegSettled = !changed;
            if (withJpeg) {
              lastJpegMs = nowMs;
              lastJpegThumb = CastScreen.Thumb(source.Frame);
            }
            long sendStartMs = clock.ElapsedMilliseconds;
            frameEchoSeq = sendChange ? Interlocked.Exchange(ref inputEchoSeq, 0) : 0;
            // Đổi nhỏ: ảnh nét đang phủ thì vùng đó đi bằng mảnh vá (khung không mang chg), chưa phủ thì không tính lại thời gian chờ
            // (con trỏ nhấp nháy / vòng xoay đổi liên tục sẽ chặn ảnh nét mãi). Con trỏ vẽ vào khung mà di chuyển là đổi thật: bản giữ
            // không có con trỏ nên không dò ra vùng đổi.
            bool realChange = sendChange;
            if (sendChange) {
              List<Rectangle> dirty = rawEnabled && (stillImageWidth > 0 || stillSent) ? stillRef.Dirty(source.Frame) : null;
              bool small = dirty != null && !cursorMoved && IsSmallPatch(dirty, source.Frame);
              if (small && stillSent) {
                realChange = false;
                patchPending = true;
              } else {
                if (!small || nowMs < smallChangeHoldsUntilMs) ReleaseStill(nowMs, ref lastRealChangeMs, ref stillSent, ref patchPending);
                if (small) stillRef.Refresh(source.Frame, dirty);
                else if (dirty != null) stillRef.Take(source.Frame);
              }
            }
            frameChanged = realChange;
            SendFrame(source.Frame, cursorInFrame, withJpeg, nowMs, hostStats);
            hostStats.AddLoad(clock.ElapsedMilliseconds - sendStartMs);
          }
          // Xét cả ở vòng vừa gửi khung: thứ chuyển động liên tục (vòng xoay) làm vòng nào cũng có khung.
          if (rawEnabled && !stillSent && stillImageWidth > 0 && lastSendMs > 0 && nowMs - lastRealChangeMs >= stillImageAfterMs) {
            stillSent = true;
            patchPending = false;
            long sendStartMs = clock.ElapsedMilliseconds;
            SendStill(source.Frame, cursorInFrame, nowMs);
            hostStats.AddLoad(clock.ElapsedMilliseconds - sendStartMs);
          }
          if (stillSent && patchPending && nowMs - lastPatchMs >= STILL_PATCH_MIN_GAP_MS) {
            patchPending = false;
            lastPatchMs = nowMs;
            if (nowMs - patchWindowMs >= STILL_PATCH_WINDOW_MS) { patchWindowMs = nowMs; patchWindowBytes = 0; }
            List<Rectangle> dirty = stillRef.Dirty(source.Frame);
            if (dirty.Count > 0) {
              bool small = IsSmallPatch(dirty, source.Frame);
              bool overBudget = patchWindowBytes >= STILL_PATCH_BUDGET_BYTES;
              if (small && !overBudget) {
                long sendStartMs = clock.ElapsedMilliseconds;
                patchWindowBytes += SendStillPatches(source.Frame, dirty, cursorInFrame, nowMs);
                stillRef.Refresh(source.Frame, dirty);
                hostStats.AddLoad(clock.ElapsedMilliseconds - sendStartMs);
              } else {
                // Đổi quá mức vá: gửi ngay một khung mang chg để người xem bỏ ảnh nét, màn hình yên lại thì có ảnh nét mới.
                if (overBudget) smallChangeHoldsUntilMs = nowMs + STILL_OVER_BUDGET_COOLDOWN_MS;
                ReleaseStill(nowMs, ref lastRealChangeMs, ref stillSent, ref patchPending);
                frameChanged = true;
                lastSendMs = nowMs;
                SendFrame(source.Frame, cursorInFrame, jpegMode, nowMs, hostStats);
              }
            }
          }
        } catch (Exception ex) {
          var warnMsg = Out.Msg("warn");
          warnMsg["error"] = ex.Message;
          Out.Send(warnMsg);
        }

        long sleepMs = targetFrameInterval - (clock.ElapsedMilliseconds - frameStartMs);
        if (sleepMs > 0) {
          if (inputWake.WaitOne((int)sleepMs)) {
            long gapMs = INPUT_WAKE_MIN_GAP_MS - (clock.ElapsedMilliseconds - lastSendMs);
            if (gapMs > 0) Thread.Sleep((int)gapMs);
          }
        } else if (!source.UsingDxgi) Thread.Sleep(1);
      }
      source.Dispose();
      StopInput();
      try { if (inputExecutor != null) inputExecutor.Join(2000); } catch { }

      var stoppedMsg = Out.Msg("stopped");
      Out.Send(stoppedMsg);
    }

    static int frameEchoSeq = 0;
    static bool frameChanged = false;

    static void SendFrame(Bitmap frame, bool cursorInFrame, bool jpegMode, long nowMs, HostStats hostStats) {
      // Con trỏ vẽ thẳng lên khung rồi trả lại vùng đó ngay sau khi gửi (CastScreen.DrawCursorInPlace).
      bool drawn = cursorInFrame && CastScreen.DrawCursorInPlace(frame, currentBounds);
      try {
        SendFrameCore(frame, jpegMode, nowMs, hostStats);
      } finally {
        if (drawn) CastScreen.RestoreCursorPatch(frame);
      }
    }

    static void SendFrameCore(Bitmap frame, bool jpegMode, long nowMs, HostStats hostStats) {
      Bitmap encodeBmp = frame;
      if (leadInWidth > 0) SendLeadIn(encodeBmp, nowMs);
      if (encodeBmp.Width > targetMaxWidth) {
        encodeBmp = CastScreen.Scale(encodeBmp, targetMaxWidth);
      }
      currentImageWidth = encodeBmp.Width;
      currentImageHeight = encodeBmp.Height;
      if (rawEnabled && RawPipe.Connected) {
        int rw, rh;
        byte[] i420 = CastScreen.ToI420(encodeBmp, out rw, out rh);
        RawPipe.Write(rw, rh, i420);
      }
      var frameMsg = Out.Msg(jpegMode ? "frame" : "meta");
      if (jpegMode) frameMsg["image"] = Convert.ToBase64String(CastScreen.Jpeg(encodeBmp, targetQuality));
      frameMsg["width"] = currentImageWidth;
      frameMsg["height"] = currentImageHeight;
      frameMsg["screenWidth"] = currentBounds.Width;
      frameMsg["screenHeight"] = currentBounds.Height;
      frameMsg["screenX"] = currentBounds.X;
      frameMsg["screenY"] = currentBounds.Y;
      frameMsg["monitor"] = currentMonitor;
      // Danh sách màn hình ít khi đổi: không gửi và không tra lại ở mọi khung.
      if (nowMs - lastScreensMs >= SCREENS_REFRESH_MS) {
        lastScreensMs = nowMs;
        frameMsg["screens"] = CastScreen.GetScreens();
      }
      frameMsg["ts"] = nowMs;
      frameMsg["stats"] = hostStats.Snapshot(nowMs);
      if (frameEchoSeq > 0) {
        frameMsg["iseq"] = frameEchoSeq;
        frameMsg["iseq_ms"] = echoClock.ElapsedMilliseconds - Interlocked.Read(ref inputEchoAtMs);
        frameEchoSeq = 0;
      }
      if (lastSecureDesktop) frameMsg["secureDesktop"] = true;
      // Khung mang nội dung mới (không phải giữ nhịp / làm mới): người xem bỏ ảnh nét đang phủ để thấy video.
      if (frameChanged) frameMsg["chg"] = true;
      frameChanged = false;
      Out.Send(frameMsg);
    }

    static bool IsSmallPatch(List<Rectangle> dirty, Bitmap frame) {
      double area = 0;
      foreach (var r in dirty) area += (double)r.Width * r.Height;
      return area <= STILL_PATCH_MAX_AREA * frame.Width * frame.Height;
    }

    /**
     * Màn hình đổi thật: thôi ảnh nét. Ảnh nét đang phủ thì báo kết thúc (still + end, không ảnh) qua kênh ảnh nét tin cậy — cờ chg đi kênh
     * khung không gửi lại, rơi gói thì người xem kẹt ảnh nét cũ tới ảnh nét sau.
     */
    static void ReleaseStill(long nowMs, ref long lastRealChangeMs, ref bool stillSent, ref bool patchPending) {
      lastRealChangeMs = nowMs;
      if (stillSent && stillRef.Active) {
        var msg = StillMsg(currentImageWidth, currentImageHeight, nowMs);
        msg["end"] = true;
        Out.Send(msg);
      }
      stillSent = false;
      patchPending = false;
    }

    static Dictionary<string, object> StillMsg(int width, int height, long nowMs) {
      var msg = Out.Msg("frame");
      msg["width"] = width;
      msg["height"] = height;
      msg["screenWidth"] = currentBounds.Width;
      msg["screenHeight"] = currentBounds.Height;
      msg["screenX"] = currentBounds.X;
      msg["screenY"] = currentBounds.Y;
      msg["monitor"] = currentMonitor;
      msg["ts"] = nowMs;
      msg["still"] = true;
      msg["sid"] = stillIdSeq;
      if (lastSecureDesktop) msg["secureDesktop"] = true;
      return msg;
    }

    /**
     * Ảnh nét lúc đứng yên: khung gốc (kèm con trỏ nếu vẽ vào khung) thu về still_image_width, JPEG still_image_quality, đánh dấu still +
     * sid (số ảnh nét, mảnh vá mang cùng số). Giữ bản sao khung gốc để dò vùng đổi cho mảnh vá.
     */
    static void SendStill(Bitmap frame, bool cursorInFrame, long nowMs) {
      stillRef.Take(frame);
      stillIdSeq++;
      bool drawn = cursorInFrame && CastScreen.DrawCursorInPlace(frame, currentBounds);
      try {
        Bitmap stillBmp = CastScreen.ScaleInto(frame, stillImageWidth, ref stillScaleBuffer);
        var msg = StillMsg(stillBmp.Width, stillBmp.Height, nowMs);
        msg["image"] = Convert.ToBase64String(CastScreen.Jpeg(stillBmp, stillImageQuality));
        Out.Send(msg);
      } finally {
        if (drawn) CastScreen.RestoreCursorPatch(frame);
      }
    }

    /**
     * Mảnh vá ảnh nét: thu cả khung về độ rộng ảnh nét (cùng bộ thu nhỏ với ảnh gốc nên vùng không đổi khớp từng điểm ảnh), cắt từng vùng
     * đổi (nới 1 điểm ảnh cho bộ lọc tràn biên, căn lưới STILL_PATCH_ALIGN), JPEG cùng chất lượng. Mỗi gói mang patch + px/py (toạ độ trong
     * ảnh nét) + sw/sh (cỡ ảnh nét). Trả về tổng số byte JPEG để tính ngân sách.
     */
    static long SendStillPatches(Bitmap frame, List<Rectangle> dirty, bool cursorInFrame, long nowMs) {
      bool drawn = cursorInFrame && CastScreen.DrawCursorInPlace(frame, currentBounds);
      try {
        Bitmap full = CastScreen.ScaleInto(frame, stillImageWidth, ref stillScaleBuffer);
        double k = (double)full.Width / frame.Width;
        int a = STILL_PATCH_ALIGN;
        long sent = 0;
        foreach (var area in dirty) {
          int x0 = Math.Max(0, ((int)Math.Floor(area.Left * k) - 1) / a * a);
          int y0 = Math.Max(0, ((int)Math.Floor(area.Top * k) - 1) / a * a);
          int x1 = Math.Min(full.Width, ((int)Math.Ceiling(area.Right * k) + 1 + a - 1) / a * a);
          int y1 = Math.Min(full.Height, ((int)Math.Ceiling(area.Bottom * k) + 1 + a - 1) / a * a);
          if (x1 <= x0 || y1 <= y0) continue;
          byte[] jpeg;
          using (var crop = full.Clone(new Rectangle(x0, y0, x1 - x0, y1 - y0), PixelFormat.Format32bppRgb)) {
            jpeg = CastScreen.Jpeg(crop, stillImageQuality);
          }
          var msg = StillMsg(x1 - x0, y1 - y0, nowMs);
          msg["patch"] = true;
          msg["px"] = x0;
          msg["py"] = y0;
          msg["sw"] = full.Width;
          msg["sh"] = full.Height;
          msg["image"] = Convert.ToBase64String(jpeg);
          Out.Send(msg);
          sent += jpeg.Length;
        }
        return sent;
      } finally {
        if (drawn) CastScreen.RestoreCursorPatch(frame);
      }
    }

    /** Ảnh mở màn: ảnh đầy đủ ở độ rộng xin (không quá màn hình thật), chất lượng cao, gửi một lần, đánh dấu lead_in để người xem giữ lại. */
    static void SendLeadIn(Bitmap src, long nowMs) {
      int lw = leadInWidth;
      leadInWidth = 0;
      Bitmap leadBmp = src.Width > lw ? CastScreen.Scale(src, lw) : src;
      var leadMsg = Out.Msg("frame");
      leadMsg["image"] = Convert.ToBase64String(CastScreen.Jpeg(leadBmp, leadInQuality));
      leadMsg["width"] = leadBmp.Width;
      leadMsg["height"] = leadBmp.Height;
      leadMsg["screenWidth"] = currentBounds.Width;
      leadMsg["screenHeight"] = currentBounds.Height;
      leadMsg["screenX"] = currentBounds.X;
      leadMsg["screenY"] = currentBounds.Y;
      leadMsg["monitor"] = currentMonitor;
      leadMsg["ts"] = nowMs;
      leadMsg["lead_in"] = true;
      Out.Send(leadMsg);
    }

    /**
     * Đọc lệnh từ stdin trên một luồng, thực thi trên luồng khác (ExecuteInputLoop). Trước đây đọc + thực thi chung một luồng: lệnh "stop"
     * nằm sau các thao tác còn xếp hàng (một lần kéo thả, gõ dài…) nên chúng vẫn chạy hết sau khi chủ máy bấm ngắt. Nay đọc thấy "stop" (hoặc
     * stdin đóng — daemon chết) là dừng ngay, bỏ phần còn xếp hàng.
     */
    static readonly Queue<Dictionary<string, object>> inputQueue = new Queue<Dictionary<string, object>>();
    static Thread inputExecutor;

    static void StopInput() {
      running = false;
      lock (inputQueue) { inputQueue.Clear(); Monitor.PulseAll(inputQueue); }
    }

    static void ReadInputLoop() {
      try {
        string line;
        while (running && (line = Out.Stdin.ReadLine()) != null) {
          line = line.Trim();
          if (string.IsNullOrEmpty(line)) continue;
          if (line == "stop") break;
          var cmd = Out.Parse(line);
          string op = cmd.ContainsKey("op") ? Convert.ToString(cmd["op"]) : "";
          if (op == "stop") break;
          lock (inputQueue) { inputQueue.Enqueue(cmd); Monitor.Pulse(inputQueue); }
        }
      } catch {
      } finally {
        StopInput();
      }
    }

    static void ExecuteInputLoop() {
      try {
        while (true) {
          Dictionary<string, object> cmd;
          lock (inputQueue) {
            while (running && inputQueue.Count == 0) Monitor.Wait(inputQueue, 500);
            if (!running) break;
            cmd = inputQueue.Dequeue();
          }
          string op = cmd.ContainsKey("op") ? Convert.ToString(cmd["op"]) : "";
          if (op == "input") {
            HandleInput(cmd);
            string act = cmd.ContainsKey("action") ? Convert.ToString(cmd["action"]) : "";
            if (cmd.ContainsKey("iseq")) {
              try {
                int seq = Convert.ToInt32(cmd["iseq"]);
                if (seq > 0) {
                  Interlocked.Exchange(ref inputEchoAtMs, echoClock.ElapsedMilliseconds);
                  Interlocked.Exchange(ref inputEchoSeq, seq);
                }
              } catch { }
            }
            // Di chuột: con trỏ người xem tự vẽ, không cần khung ngay; đồng bộ clipboard không đổi màn hình.
            if (act != "move" && act != "clipboard") inputWake.Set();
          }
          else if (op == "config") HandleConfig(cmd);
          else if (op == "refresh") refreshRequested = true;
        }
      } catch {
        running = false;
      } finally {
        // Dừng phiên hoặc daemon chết (stdin đóng) lúc người xem đang kéo: không để nút chuột / phím bổ trợ kẹt xuống trên máy.
        ReleaseHeldInput();
        SystemCursorHider.Show();
      }
    }

    static void HandleConfig(Dictionary<string, object> cmd) {
      try {
        if (cmd.ContainsKey("max_fps")) {
          int fps = Convert.ToInt32(cmd["max_fps"]);
          if (fps >= 1 && fps <= 60) targetMaxFps = fps;
        }
        if (cmd.ContainsKey("quality")) {
          int q = Convert.ToInt32(cmd["quality"]);
          if (q >= 10 && q <= 95) targetQuality = q;
        }
        if (cmd.ContainsKey("max_width")) {
          int w = Convert.ToInt32(cmd["max_width"]);
          if (w >= 640 && w <= 2560) {
            // Đổi độ rộng lúc màn hình đứng yên: phải có khung mới ngay, không chờ nhịp giữ.
            if (w != targetMaxWidth) refreshRequested = true;
            targetMaxWidth = w;
          }
        }
        if (cmd.ContainsKey("lead_in_width")) {
          int lw = Convert.ToInt32(cmd["lead_in_width"]);
          int lq = cmd.ContainsKey("lead_in_quality") ? Convert.ToInt32(cmd["lead_in_quality"]) : 80;
          if (lw >= 640 && lw <= 2560 && lq >= 10 && lq <= 95) {
            leadInQuality = lq;
            leadInWidth = lw;
            refreshRequested = true;
          }
        }
        if (cmd.ContainsKey("still_image_width")) {
          int sw = Convert.ToInt32(cmd["still_image_width"]);
          int sq = cmd.ContainsKey("still_image_quality") ? Convert.ToInt32(cmd["still_image_quality"]) : stillImageQuality;
          int sa = cmd.ContainsKey("still_image_after_ms") ? Convert.ToInt32(cmd["still_image_after_ms"]) : stillImageAfterMs;
          if ((sw == 0 || (sw >= 640 && sw <= 3840)) && sq >= 10 && sq <= 95 && sa >= 100 && sa <= 30000) {
            if (sw != stillImageWidth || sq != stillImageQuality) stillResend = true;
            stillImageQuality = sq;
            stillImageAfterMs = sa;
            stillImageWidth = sw;
          }
        }
        if (cmd.ContainsKey("jpeg") && cmd["jpeg"] is bool) {
          jpegEnabled = (bool)cmd["jpeg"];
          refreshRequested = true;
        }
        if (cmd.ContainsKey("cursor") && cmd["cursor"] is bool) {
          CursorTracker.SetDrawInFrame((bool)cmd["cursor"]);
          refreshRequested = true;
        }
        if (cmd.ContainsKey("audio") && cmd["audio"] is bool) {
          LoopbackAudio.SetEnabled((bool)cmd["audio"]);
        }
        if (cmd.ContainsKey("monitor")) {
          int m = Convert.ToInt32(cmd["monitor"]);
          if (m >= -1 && m < Screen.AllScreens.Length) {
            currentMonitor = m;
          }
        }
        var ack = Out.Msg("config_ack");
        ack["max_fps"] = targetMaxFps;
        ack["quality"] = targetQuality;
        ack["max_width"] = targetMaxWidth;
        ack["monitor"] = currentMonitor;
        Out.Send(ack);
      } catch {
      }
    }

    static byte KeyNameToVk(string name) {
      if (string.IsNullOrEmpty(name)) return 0;
      switch (name.ToLower().Trim()) {
        case "win": case "windows": case "lwin": case "meta": case "cmd": return 0x5B;
        case "rwin": return 0x5C;
        case "ctrl": case "control": case "lctrl": return 0x11;
        case "rctrl": return 0xA3;
        case "alt": case "menu": case "lalt": return 0x12;
        case "ralt": return 0xA5;
        case "shift": case "lshift": return 0x10;
        case "rshift": return 0xA1;
        case "tab": return 0x09;
        case "escape": case "esc": return 0x1B;
        case "enter": case "return": return 0x0D;
        case "backspace": return 0x08;
        case "space": return 0x20;
        case "delete": case "del": return 0x2E;
        case "insert": case "ins": return 0x2D;
        case "home": return 0x24;
        case "end": return 0x23;
        case "pageup": return 0x21;
        case "pagedown": return 0x22;
        case "up": case "arrowup": return 0x26;
        case "down": case "arrowdown": return 0x28;
        case "left": case "arrowleft": return 0x25;
        case "right": case "arrowright": return 0x27;
        case "f1": return 0x70;
        case "f2": return 0x71;
        case "f3": return 0x72;
        case "f4": return 0x73;
        case "f5": return 0x74;
        case "f6": return 0x75;
        case "f7": return 0x76;
        case "f8": return 0x77;
        case "f9": return 0x78;
        case "f10": return 0x79;
        case "f11": return 0x7A;
        case "f12": return 0x7B;
        case "printscreen": case "prtsc": return 0x2C;
        case "capslock": return 0x14;
        case "numlock": return 0x90;
        case "scrolllock": return 0x91;
        case "contextmenu": case "apps": return 0x5D;
        default:
          if (name.Length == 1) {
            char ch = char.ToUpperInvariant(name[0]);
            if (ch >= 'A' && ch <= 'Z') return (byte)ch;
            if (ch >= '0' && ch <= '9') return (byte)ch;
            short vks = Native.VkKeyScan(name[0]);
            if (vks != -1) return (byte)(vks & 0xFF);
          }
          return 0;
      }
    }

    /**
     * Phím thuộc cụm mở rộng phải gắn cờ extended. Thiếu cờ, Windows hiểu mũi tên / Home / End... là phím số bên phải:
     * NumLock đang bật thì Shift bị huỷ để phím đó vẫn là di chuyển, nên Shift + mũi tên chỉ di chuyển, không bôi đen.
     */
    static bool IsExtendedKey(byte vk) {
      return (vk >= 0x21 && vk <= 0x28) || vk == 0x2C || vk == 0x2D || vk == 0x2E
        || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x90 || vk == 0xA3 || vk == 0xA5;
    }

    static void SendKey(byte vk, bool up) {
      uint flags = (IsExtendedKey(vk) ? Native.KEYEVENTF_EXTENDEDKEY : 0) | (up ? Native.KEYEVENTF_KEYUP : 0);
      Native.keybd_event(vk, (byte)Native.MapVirtualKey(vk, 0), flags, UIntPtr.Zero);
    }

    static List<byte> ExtractModifiers(Dictionary<string, object> cmd) {
      var list = new List<byte>();
      if (!cmd.ContainsKey("modifiers") || cmd["modifiers"] == null) return list;
      System.Collections.ArrayList raw = cmd["modifiers"] as System.Collections.ArrayList;
      if (raw != null) {
        for (int i = 0; i < raw.Count; i++) {
          byte vk = KeyNameToVk(Convert.ToString(raw[i]));
          if (vk != 0 && !list.Contains(vk)) list.Add(vk);
        }
      }
      return list;
    }

    static void PressModifiers(List<byte> mods) {
      for (int i = 0; i < mods.Count; i++) {
        SendKey(mods[i], false);
      }
      if (mods.Count > 0) Thread.Sleep(8);
    }

    static void ReleaseModifiers(List<byte> mods) {
      for (int i = mods.Count - 1; i >= 0; i--) {
        SendKey(mods[i], true);
      }
    }

    static int wheelAccY = 0;
    static int wheelAccX = 0;

    static void FlushWheelAccumulator() {
      if (Math.Abs(wheelAccY) >= 40) {
        int sign = wheelAccY > 0 ? 1 : -1;
        Native.mouse_event(Native.MOUSEEVENTF_WHEEL, 0, 0, -sign * 120, 0);
      }
      wheelAccY = 0;
      if (Math.Abs(wheelAccX) >= 40) {
        int sign = wheelAccX > 0 ? 1 : -1;
        Native.mouse_event(Native.MOUSEEVENTF_HWHEEL, 0, 0, sign * 120, 0);
      }
      wheelAccX = 0;
    }

    // Nút + phím bổ trợ đang giữ qua mousedown (chỉ luồng đọc lệnh đụng tới). Gói mouseup không đủ để biết cần nhả gì: người xem có thể thả Ctrl trước khi thả chuột.
    static readonly List<int> heldButtons = new List<int>();
    static readonly List<byte> heldModifiers = new List<byte>();
    // Thao tác chuột từ xa bị bỏ khi người ở máy đang dùng chuột (LocalPointerGuard). Nhả nút xử lý riêng.
    static readonly HashSet<string> PointerActions = new HashSet<string> { "move", "click", "dblclick", "rightclick", "mousedown", "scroll" };

    static void PlaceCursor(int x, int y) {
      Native.SetCursorPos(x, y);
      Native.POINT p;
      if (Native.GetCursorPos(out p)) LocalPointerGuard.Placed(p.x, p.y);
    }

    static bool LocalPointerActive() {
      Native.POINT p;
      return Native.GetCursorPos(out p) && LocalPointerGuard.LocalActive(p.x, p.y, LocalPointerGuard.Now());
    }

    static void MouseButton(int button, bool down) {
      uint flag = button == 2 ? (down ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_RIGHTUP)
        : button == 1 ? (down ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_MIDDLEUP)
        : (down ? Native.MOUSEEVENTF_LEFTDOWN : Native.MOUSEEVENTF_LEFTUP);
      Native.mouse_event(flag, 0, 0, 0, 0);
    }

    static void ReleaseHeldModifiers() {
      ReleaseModifiers(heldModifiers);
      heldModifiers.Clear();
    }

    static void ReleaseHeldInput() {
      for (int i = heldButtons.Count - 1; i >= 0; i--) MouseButton(heldButtons[i], false);
      heldButtons.Clear();
      ReleaseHeldModifiers();
      FlushWheelAccumulator();
    }

    static void HandleInput(Dictionary<string, object> cmd) {
      try {
        string action = cmd.ContainsKey("action") ? Convert.ToString(cmd["action"]) : "";
        if (action == "release_all") {
          ReleaseHeldInput();
          return;
        }
        double rx = cmd.ContainsKey("x") ? Convert.ToDouble(cmd["x"]) : 0;
        double ry = cmd.ContainsKey("y") ? Convert.ToDouble(cmd["y"]) : 0;
        var mods = ExtractModifiers(cmd);

        int targetX = currentBounds.X;
        int targetY = currentBounds.Y;
        if (cmd.ContainsKey("rx") && cmd.ContainsKey("ry")) {
          // Toạ độ theo tỷ lệ: đúng cả khi độ rộng khung vừa đổi (chế độ Tự động) hoặc video bị hạ độ phân giải.
          targetX += (int)Math.Round(Convert.ToDouble(cmd["rx"]) / RATIO_SCALE * (currentBounds.Width - 1));
          targetY += (int)Math.Round(Convert.ToDouble(cmd["ry"]) / RATIO_SCALE * (currentBounds.Height - 1));
        } else if (currentImageWidth > 0 && currentImageHeight > 0) {
          targetX += (int)Math.Round((rx / currentImageWidth) * currentBounds.Width);
          targetY += (int)Math.Round((ry / currentImageHeight) * currentBounds.Height);
        }

        bool pointer = PointerActions.Contains(action);
        bool localPointer = (pointer || action.Equals("mouseup")) && LocalPointerActive();
        if (pointer && localPointer) return;
        if (pointer) SystemCursorHider.RemoteInput();

        if (action == "move") {
          PlaceCursor(targetX, targetY);
        } else if (action == "click") {
          int button = cmd.ContainsKey("button") ? Convert.ToInt32(cmd["button"]) : 0;
          PlaceCursor(targetX, targetY);
          Thread.Sleep(10);
          PressModifiers(mods);
          try {
            if (button == 2) {
              Native.mouse_event(Native.MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, 0);
              Thread.Sleep(15);
              Native.mouse_event(Native.MOUSEEVENTF_RIGHTUP, 0, 0, 0, 0);
            } else if (button == 1) {
              Native.mouse_event(Native.MOUSEEVENTF_MIDDLEDOWN, 0, 0, 0, 0);
              Thread.Sleep(15);
              Native.mouse_event(Native.MOUSEEVENTF_MIDDLEUP, 0, 0, 0, 0);
            } else {
              Native.mouse_event(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
              Thread.Sleep(15);
              Native.mouse_event(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
            }
          } finally {
            ReleaseModifiers(mods);
          }
          if (button == 0) ProbeInputFocus();
        } else if (action == "dblclick") {
          PlaceCursor(targetX, targetY);
          Thread.Sleep(10);
          PressModifiers(mods);
          try {
            Native.mouse_event(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            Native.mouse_event(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
            Thread.Sleep(40);
            Native.mouse_event(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            Native.mouse_event(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
          } finally {
            ReleaseModifiers(mods);
          }
        } else if (action == "rightclick") {
          PlaceCursor(targetX, targetY);
          Thread.Sleep(10);
          PressModifiers(mods);
          try {
            Native.mouse_event(Native.MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, 0);
            Thread.Sleep(15);
            Native.mouse_event(Native.MOUSEEVENTF_RIGHTUP, 0, 0, 0, 0);
          } finally {
            ReleaseModifiers(mods);
          }
        } else if (action == "mousedown") {
          int button = cmd.ContainsKey("button") ? Convert.ToInt32(cmd["button"]) : 0;
          PlaceCursor(targetX, targetY);
          var newMods = new List<byte>();
          for (int i = 0; i < mods.Count; i++) {
            if (!heldModifiers.Contains(mods[i])) newMods.Add(mods[i]);
          }
          PressModifiers(newMods);
          heldModifiers.AddRange(newMods);
          MouseButton(button, true);
          if (!heldButtons.Contains(button)) heldButtons.Add(button);
        } else if (action == "mouseup") {
          int button = cmd.ContainsKey("button") ? Convert.ToInt32(cmd["button"]) : 0;
          // Gói không toạ độ = chỉ nhả tại chỗ (AI đang bấm trên máy): không kéo con trỏ đi.
          // Người ở máy đang dùng chuột mà phiên không giữ nút này (lần bấm từ xa đã bị bỏ): không thả nút người đó có thể đang giữ.
          if (localPointer && !heldButtons.Contains(button)) return;
          if (!localPointer && (cmd.ContainsKey("rx") || cmd.ContainsKey("x"))) PlaceCursor(targetX, targetY);
          MouseButton(button, false);
          heldButtons.Remove(button);
          if (heldButtons.Count == 0) ReleaseHeldModifiers();
          if (button == 0) ProbeInputFocus();
        } else if (action == "scroll") {
          int deltaY = cmd.ContainsKey("deltaY") ? Convert.ToInt32(cmd["deltaY"]) : 0;
          int deltaX = cmd.ContainsKey("deltaX") ? Convert.ToInt32(cmd["deltaX"]) : 0;
          PlaceCursor(targetX, targetY);
          PressModifiers(mods);
          try {
            if (deltaY != 0) {
              if (Math.Abs(deltaY) >= 120) {
                Native.mouse_event(Native.MOUSEEVENTF_WHEEL, 0, 0, -deltaY, 0);
                wheelAccY = 0;
              } else if (Math.Abs(deltaY) >= 70) {
                int sign = deltaY > 0 ? 1 : -1;
                Native.mouse_event(Native.MOUSEEVENTF_WHEEL, 0, 0, -sign * 120, 0);
                wheelAccY = 0;
              } else {
                wheelAccY += deltaY;
                if (Math.Abs(wheelAccY) >= 120) {
                  int steps = wheelAccY / 120;
                  Native.mouse_event(Native.MOUSEEVENTF_WHEEL, 0, 0, -steps * 120, 0);
                  wheelAccY %= 120;
                }
              }
            }
            if (deltaX != 0) {
              if (Math.Abs(deltaX) >= 120) {
                Native.mouse_event(Native.MOUSEEVENTF_HWHEEL, 0, 0, deltaX, 0);
                wheelAccX = 0;
              } else if (Math.Abs(deltaX) >= 70) {
                int sign = deltaX > 0 ? 1 : -1;
                Native.mouse_event(Native.MOUSEEVENTF_HWHEEL, 0, 0, sign * 120, 0);
                wheelAccX = 0;
              } else {
                wheelAccX += deltaX;
                if (Math.Abs(wheelAccX) >= 120) {
                  int steps = wheelAccX / 120;
                  Native.mouse_event(Native.MOUSEEVENTF_HWHEEL, 0, 0, steps * 120, 0);
                  wheelAccX %= 120;
                }
              }
            }
          } finally {
            ReleaseModifiers(mods);
          }
        } else if (action == "type") {
          string text = cmd.ContainsKey("text") ? Convert.ToString(cmd["text"]) : "";
          if (!string.IsNullOrEmpty(text)) TypeUnicode(text);
        } else if (action == "clipboard") {
          string text = cmd.ContainsKey("text") ? Convert.ToString(cmd["text"]) : "";
          if (!string.IsNullOrEmpty(text)) ClipboardSync.SetText(text);
        } else if (action == "paste") {
          string text = cmd.ContainsKey("text") ? Convert.ToString(cmd["text"]) : "";
          if (!string.IsNullOrEmpty(text)) {
            if (ClipboardSync.SetText(text)) {
              Native.keybd_event(0x11, 0, 0, UIntPtr.Zero);
              Thread.Sleep(8);
              Native.keybd_event(0x56, 0, 0, UIntPtr.Zero);
              Thread.Sleep(15);
              Native.keybd_event(0x56, 0, Native.KEYEVENTF_KEYUP, UIntPtr.Zero);
              Native.keybd_event(0x11, 0, Native.KEYEVENTF_KEYUP, UIntPtr.Zero);
            } else {
              TypeUnicode(text);
            }
          }
        } else if (action == "paste_image") {
          string b64 = cmd.ContainsKey("data") ? Convert.ToString(cmd["data"]) : "";
          if (!string.IsNullOrEmpty(b64)) {
            ClickIfAsked(cmd, targetX, targetY);
            CastPaste.Run(() => CastPaste.ImageData(Convert.FromBase64String(b64)), true);
          }
        } else if (action == "paste_html") {
          string html = cmd.ContainsKey("html") ? Convert.ToString(cmd["html"]) : "";
          string plain = cmd.ContainsKey("text") ? Convert.ToString(cmd["text"]) : "";
          if (!string.IsNullOrEmpty(html)) CastPaste.Run(() => CastPaste.HtmlData(html, plain), true);
        } else if (action == "paste_file") {
          string filePath = cmd.ContainsKey("path") ? Convert.ToString(cmd["path"]) : "";
          bool asImage = cmd.ContainsKey("as_image") && Convert.ToBoolean(cmd["as_image"]);
          if (!string.IsNullOrEmpty(filePath) && System.IO.File.Exists(filePath)) {
            ClickIfAsked(cmd, targetX, targetY);
            // Ảnh từ clipboard của người xem: dán như ảnh, tệp lưu tạm không còn cần nữa. Không đọc được thì dán như tệp.
            if (asImage && CastPaste.Run(() => CastPaste.ImageData(System.IO.File.ReadAllBytes(filePath)), false)) {
              try { System.IO.File.Delete(filePath); } catch { }
            } else {
              CastPaste.Run(() => CastPaste.FileData(filePath), true);
            }
          }
        } else if (action == "drop_files") {
          var dropPaths = new List<string>();
          var rawPaths = cmd.ContainsKey("paths") ? cmd["paths"] as System.Collections.ArrayList : null;
          if (rawPaths != null) foreach (var item in rawPaths) {
            string one = Convert.ToString(item);
            if (System.IO.File.Exists(one)) dropPaths.Add(one);
          }
          if (dropPaths.Count > 0 && !CastDrop.Run(dropPaths, targetX, targetY)) Out.Send(Out.Msg("drop_refused"));
        } else if (action == "key") {
          string key = cmd.ContainsKey("key") ? Convert.ToString(cmd["key"]) : "";
          HandleSpecialKey(key);
        } else if (action == "hotkey") {
          System.Collections.ArrayList keys = cmd.ContainsKey("keys") ? cmd["keys"] as System.Collections.ArrayList : null;
          if (keys != null && keys.Count > 0) {
            var vks = new List<byte>();
            for (int i = 0; i < keys.Count; i++) {
              byte vk = KeyNameToVk(Convert.ToString(keys[i]));
              if (vk != 0) vks.Add(vk);
            }
            // Giữ tổ hợp thì trình duyệt lặp ~30 lần/giây: chậm hơn nhịp đó là lệnh dồn lại, nhả tay rồi vùng chọn vẫn chạy tiếp. Tổ hợp có Win giữ nhịp chậm vì shell xử lý chậm.
            bool withWin = vks.Contains(0x5B) || vks.Contains(0x5C);
            int stepMs = withWin ? 10 : 2;
            int holdMs = withWin ? 40 : 12;
            for (int i = 0; i < vks.Count; i++) {
              SendKey(vks[i], false);
              Thread.Sleep(stepMs);
            }
            Thread.Sleep(holdMs);
            for (int i = vks.Count - 1; i >= 0; i--) {
              SendKey(vks[i], true);
              Thread.Sleep(stepMs);
            }
          }
        }
      } catch {
      }
    }

    /** Gõ nguyên văn: mỗi đơn vị UTF-16 một cặp nhấn / nhả KEYEVENTF_UNICODE (cặp đại diện của emoji đi liền nhau), gửi theo lô. */
    static void TypeUnicode(string text) {
      const int chunk = 64;
      int size = Marshal.SizeOf(typeof(Native.INPUT));
      int start = 0;
      while (start < text.Length) {
        int end = Math.Min(text.Length, start + chunk);
        // Không cắt đôi một cặp đại diện giữa hai lô.
        if (end < text.Length && char.IsHighSurrogate(text[end - 1])) end--;
        var inputs = new Native.INPUT[(end - start) * 2];
        for (int i = start; i < end; i++) {
          int k = (i - start) * 2;
          inputs[k].type = Native.INPUT_KEYBOARD;
          inputs[k].u.ki = new Native.KEYBDINPUT { wVk = 0, wScan = text[i], dwFlags = Native.KEYEVENTF_UNICODE, dwExtraInfo = (IntPtr)(long)Native.InputTag.ToUInt64() };
          inputs[k + 1].type = Native.INPUT_KEYBOARD;
          inputs[k + 1].u.ki = new Native.KEYBDINPUT { wVk = 0, wScan = text[i], dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP, dwExtraInfo = (IntPtr)(long)Native.InputTag.ToUInt64() };
        }
        Native.SendInput((uint)inputs.Length, inputs, size);
        start = end;
      }
    }

    static int focusProbeSeq = 0;

    /** Lần dò đầu sau cú nhấp / khoảng cách giữa các lần dò / hạn chót: quá hạn vẫn chưa thấy ô nhập mới báo "không phải". */
    const int FocusProbeFirstMs = 40;
    const int FocusProbeStepMs = 60;
    const int FocusProbeDeadlineMs = 700;

    /**
     * Sau cú nhấp trái của người xem: chờ ứng dụng nhận tiêu điểm rồi báo ô đang chọn có phải ô nhập chữ không — trình duyệt
     * trên điện thoại dựa vào đó tự mở bàn phím ảo. Dò lặp tới hạn chót, thấy ô nhập là báo ngay: ứng dụng chậm / trang đặt
     * tiêu điểm bằng JS / máy đang bận nhận tiêu điểm sau hơn 100 ms, và Chromium chỉ dựng cây trợ năng ở lần hỏi đầu tiên
     * (lần đó chỉ thấy khung cửa sổ) — trước 17/11/2026 dò 2 lần trong 130 ms nên những ca này báo nhầm "không phải ô nhập".
     */
    static void ProbeInputFocus() {
      int seq = Interlocked.Increment(ref focusProbeSeq);
      ThreadPool.QueueUserWorkItem(_ => {
        try {
          var waited = System.Diagnostics.Stopwatch.StartNew();
          Thread.Sleep(FocusProbeFirstMs);
          bool editable;
          while (true) {
            if (seq != focusProbeSeq) return;
            editable = FocusIsEditable();
            if (editable || waited.ElapsedMilliseconds + FocusProbeStepMs > FocusProbeDeadlineMs) break;
            Thread.Sleep(FocusProbeStepMs);
          }
          if (seq != focusProbeSeq) return;
          var msg = new Dictionary<string, object>();
          msg["t"] = "input_focus";
          msg["editable"] = editable;
          Out.Send(msg);
        } catch {
        }
      });
    }

    static bool HasSystemCaret() {
      var info = new Native.GUITHREADINFO();
      info.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
      IntPtr fg = Native.GetForegroundWindow();
      uint tid = fg == IntPtr.Zero ? 0 : Native.GetWindowThreadProcessId(fg, IntPtr.Zero);
      return tid != 0 && Native.GetGUIThreadInfo(tid, ref info) && info.hwndCaret != IntPtr.Zero;
    }

    /** Ô đang có tiêu điểm nhận chữ gõ vào không: caret hệ thống (ứng dụng Win32 cổ điển), không thì hỏi UI Automation. */
    public static bool FocusIsEditable() {
      return HasSystemCaret() || FocusedIsTextInput();
    }

    /** Chromium / Edge / Electron chỉ tạo caret hệ thống khi bật trợ năng, Notepad Win 11 có caret lúc có lúc không → hỏi UI Automation. */
    static bool FocusedIsTextInput() {
      try {
        var fe = AutomationElement.FocusedElement;
        return fe != null && IsTextInput(fe);
      } catch {
        return false;
      }
    }

    /**
     * Phân loại theo đo 17/11/2026 (Chrome, Notepad Win 11, Windows Terminal):
     * - Edit (input chữ / mật khẩu / tìm kiếm, textarea, contenteditable có role=textbox): nhận chữ, trừ khi ValuePattern báo chỉ đọc.
     * - Document: khung trang web cũng là Document (ValuePattern chỉ đọc) → chỉ tính khi ValuePattern sửa được (Notepad); không có
     *   ValuePattern (Word…) thì hỏi chỗ con trỏ chữ có chỉ đọc không. Không hỏi cả văn bản: tài liệu dài thì chậm, trang web báo "lẫn".
     * - Loại khác có TextPattern — contenteditable không role (Group: ô soạn tin của nhiều trang chat), input number (Spinner),
     *   Windows Terminal (Text): hỏi vùng chữ của chính ô đó có chỉ đọc không.
     * - Không có TextPattern (select = ComboBox, nút, liên kết, div có tabindex) → không phải ô nhập.
     */
    public static bool IsTextInput(AutomationElement fe) {
      var ct = fe.Current.ControlType;
      object vp;
      bool hasValue = fe.TryGetCurrentPattern(ValuePattern.Pattern, out vp);
      if (ct == ControlType.Edit) return !(hasValue && ((ValuePattern)vp).Current.IsReadOnly);
      object tp;
      if (!fe.TryGetCurrentPattern(TextPattern.Pattern, out tp)) return false;
      var text = (TextPattern)tp;
      if (ct == ControlType.Document) {
        if (hasValue) return !((ValuePattern)vp).Current.IsReadOnly;
        var selection = text.GetSelection();
        return selection.Length > 0 && IsWritableRange(selection[0]);
      }
      return IsWritableRange(text.DocumentRange);
    }

    /** Thuộc tính IsReadOnly của một vùng chữ: chỉ tin khi trả đúng kiểu bool (vùng lẫn chỗ sửa được / không hỗ trợ thì coi là không). */
    static bool IsWritableRange(System.Windows.Automation.Text.TextPatternRange range) {
      object readOnly = range.GetAttributeValue(TextPattern.IsReadOnlyAttribute);
      return readOnly is bool && !(bool)readOnly;
    }

    static void ClickIfAsked(Dictionary<string, object> cmd, int x, int y) {
      if (!cmd.ContainsKey("click") || !Convert.ToBoolean(cmd["click"])) return;
      Native.SetCursorPos(x, y);
      Thread.Sleep(20);
      Native.mouse_event(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
      Thread.Sleep(15);
      Native.mouse_event(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
      Thread.Sleep(35);
    }

    static void HandleSpecialKey(string key) {
      byte vk = KeyNameToVk(key);
      if (vk != 0) {
        SendKey(vk, false);
        Thread.Sleep(15);
        SendKey(vk, true);
      }
    }
  }
}
` + DESKTOP_CAST_CAPTURE_CSHARP;

export const DESKTOP_CAST_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
$dll = $env:AIVIN_CAST_DLL
$src = $env:AIVIN_CAST_SRC
$refs = @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System.Drawing', 'System.Windows.Forms', 'System.Web.Extensions', 'System.Core')
foreach ($r in $refs) { Add-Type -AssemblyName $r }
if ($dll -and (Test-Path -LiteralPath $dll)) {
  Add-Type -Path $dll
} else {
  Add-Type -TypeDefinition ([IO.File]::ReadAllText($src)) -ReferencedAssemblies $refs -OutputAssembly $dll -OutputType Library
  if ($env:AIVIN_CAST_COMPILE_ONLY -eq '1') { exit 0 }
  Add-Type -Path $dll
}
if ($env:AIVIN_CAST_COMPILE_ONLY -eq '1') { exit 0 }
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
try {
  [AivinDesktopCast.CastHost]::Run($env:AIVIN_CAST_ARGS)
} catch {
  $m = @{ t = 'error'; error = $_.Exception.Message } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($m)
  exit 1
}
`;
