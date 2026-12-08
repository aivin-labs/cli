/**
 * "Khung AIVIN bên trong File Explorer" (PowerShell + WPF, Windows). Chỉ ASCII: PowerShell 5.1 đọc tệp không BOM theo bảng mã máy — chữ hiện
 * ra lấy từ config.json (UTF-8). Windows không cho thêm ngăn riêng vào Explorer, nên khung là cửa sổ CON của cửa sổ Explorer đang dùng: vùng
 * danh sách tệp (ShellTabWindowClass) bị thu hẹp, khung nằm vào chỗ trống bên phải. Explorer tự giãn lại khi đổi cỡ → móc sự kiện dịch/đổi cỡ
 * để xếp lại ngay; tắt khung hoặc đổi sang cửa sổ khác thì trả lại bề rộng. Không chèn mã vào explorer.exe.
 * Biết thư mục + tệp đang chọn của đúng tab đang mở. Nhận cùng lệnh chat như ô hỏi (ask.mjs), gửi `ask` / `choose` / `cancel` / `new_chat` /
 * `open_local` / `close`. Đang thấy màn gợi ý thì báo `selection` và nhận `suggestions` theo nội dung tệp (explorerSuggest.mjs).
 */
import { AIVIN_BRAND as B } from '../brand.mjs';
import { WEB_AVATAR_PNG_BASE64 } from './webAvatar.mjs';
import { ASK_BLOCKS_PS1 } from './askBlocksSource.mjs';
import { PANEL_RICH_PS1 } from './panelRichSource.mjs';
import { ASK_BTN, ASK_GLOW_STOPS, ICON_CLOSE_X, ICON_SEND_UP } from './hostSource.mjs';

/** Nét vẽ (khung 24x24) của thư mục / tệp trên hàng vị trí và thẻ tệp đang chọn. */
const ICON_FILE = 'M7,3 L14,3 L19,8 L19,19 A2,2 0 0 1 17,21 L7,21 A2,2 0 0 1 5,19 L5,5 A2,2 0 0 1 7,3 Z M14,3 L14,8 L19,8';
// Starter suggestions on the empty panel, three per kind of selection (folder, file, sheet, image, several items).
const SUG = Object.freeze({
  search: 'M11,4 A7,7 0 1 1 10.99,4 M16,16 L21,21',
  list: 'M5,6 L19,6 M5,10 L19,10 M5,14 L19,14 M5,18 L13,18',
  sort: 'M4,6 L20,6 M4,12 L15,12 M4,18 L10,18',
  copy: 'M9,9 L20,9 L20,20 L9,20 Z M5,15 L4,15 L4,4 L15,4 L15,5',
  edit: 'M4,20 L8,19 L19,8 L16,5 L5,16 Z M14,7 L17,10',
  globe: 'M3,12 A9,9 0 1 1 21,12 A9,9 0 1 1 3,12 M3,12 L21,12 M12,3 C7,8 7,16 12,21 C17,16 17,8 12,3',
  chart: 'M4,4 L4,20 L20,20 M8,16 L8,12 M13,16 L13,8 M18,16 L18,11',
  check: 'M5,12 L10,17 L19,7',
});
const SUGGEST_ICONS = Object.freeze(Object.fromEntries(Object.entries({
  folder: ['sort', 'copy', 'search'],
  file: ['list', 'check', 'globe'],
  sheet: ['chart', 'check', 'edit'],
  image: ['edit', 'edit', 'copy'],
  multi: ['list', 'search', 'edit'],
}).flatMap(([kind, names]) => names.map((n, i) => [`panel_sug_${kind}_${i + 1}`, SUG[n]]))));
/** Extension → suggestion kind; anything else counts as a document. */
const SHEET_EXT = ['.xlsx', '.xls', '.xlsm', '.csv', '.tsv', '.ods'];
const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.tif', '.tiff'];
const psList = (items) => items.map((x) => `'${x}'`).join(', ');
const suggestionRow = (i) => `<Button x:Name="Sug${i}" Background="#FFFFFF" BorderThickness="1" Padding="8" Margin="0,0,0,8" HorizontalContentAlignment="Stretch">
 <DockPanel>
  <Border DockPanel.Dock="Left" Width="28" Height="28" CornerRadius="8" Background="${ASK_BTN.bg}" Margin="0,0,10,0">
   <Viewbox Width="15" Height="15"><Canvas Width="24" Height="24"><Path x:Name="SugIcon${i}" Stroke="${ASK_BTN.icon}" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round"/></Canvas></Viewbox>
  </Border>
  <TextBlock x:Name="SugText${i}" Foreground="${B.body}" TextWrapping="Wrap" VerticalAlignment="Center"/>
 </DockPanel>
</Button>`;
/** Dấu "AI gợi ý theo nội dung" thay cho biểu tượng của câu viết sẵn. */
const ICON_SPARK = 'M12,3 L14,10 L21,12 L14,14 L12,21 L10,14 L3,12 L10,10 Z';
const ICON_PLUS ='M12,5 L12,19 M5,12 L19,12';
const ICON_COLLAPSE = 'M6,6 L12,12 L6,18 M13,6 L19,12 L13,18';
const ICON_EXPAND = 'M18,6 L12,12 L18,18 M11,6 L5,12 L11,18';
const icon = (data,size, color, extra = '') => `<Viewbox Width="${size}" Height="${size}" ${extra}><Canvas Width="24" Height="24"><Path Data="${data}" Stroke="${color}" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round"/></Canvas></Viewbox>`;
const closeIcon = (size) => `<Path Data="${ICON_CLOSE_X}" Width="${size}" Height="${size}" Stretch="Uniform" Stroke="${B.muted}" StrokeThickness="1.4" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>`;

export const EXPLORER_PANEL_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
$utf8 = New-Object Text.UTF8Encoding $false
$dir = $env:AIVIN_MASCOT_DIR
$cfg = [IO.File]::ReadAllText((Join-Path $dir 'config.json'), $utf8) | ConvertFrom-Json
$T = $cfg.strings; $P = $cfg.palette

Add-Type -TypeDefinition @'
using System; using System.Collections.Concurrent; using System.IO; using System.Runtime.InteropServices; using System.Text; using System.Threading;
namespace AivinPanel {
  [ComImport, Guid("6d5140c1-7436-11ce-8034-00aa006009fa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IServiceProvider { [PreserveSig] int QueryService(ref Guid service, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
  [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellBrowser { [PreserveSig] int GetWindow(out IntPtr h); }
  public static class Native {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
    delegate void WinEvent(IntPtr hook, uint ev, IntPtr h, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref RECT r, int points);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEvent cb, uint pid, uint thread, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
    public static void PerMonitor() { try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { } }
    static string ClassOf(IntPtr h) { var c = new StringBuilder(64); GetClassName(h, c, 64); return c.ToString(); }
    const string TAB = "ShellTabWindowClass";
    /** A File Explorer window that has a file list to share its width with. */
    public static bool IsExplorer(IntPtr h) { return ClassOf(h) == "CabinetWClass" && FindWindowEx(h, IntPtr.Zero, TAB, null) != IntPtr.Zero; }

    static IntPtr top, pane, hook;
    static int widthDip, railDip;
    static double open = 1, reserve = 1;
    static WinEvent moved;
    // 1 = fully open, 0 = only the narrow strip that opens it again. "open" slides the panel (cheap, every frame);
    // "reserve" is the room taken from the file list (Explorer lays out again: once per animation).
    public static void Open(double v) { open = v; Apply(); }
    public static void Reserve(double v) { reserve = v; Apply(); }
    static int Width(int full, int rail, double v) { return full == 0 ? 0 : rail + (int)Math.Round((full - rail) * v); }
    static int Full(out double k) {
      RECT c; GetClientRect(top, out c);
      uint dpi = 96; try { dpi = GetDpiForWindow(top); } catch { }
      k = dpi / 96.0;
      int full = Math.Min((int)(widthDip * k), c.R * 7 / 10);
      return full < (int)(230 * k) ? 0 : full;
    }
    /** Drag on the left edge: the panel runs from the cursor to the right side of the window. Returns the new width (DIP). */
    public static int DragTo() {
      POINT at; if (!IsWindow(top) || !GetCursorPos(out at) || !ScreenToClient(top, ref at)) return widthDip;
      double k; Full(out k); RECT c; GetClientRect(top, out c);
      widthDip = Math.Max(260, Math.Min((int)((c.R - at.X) / k), (int)(c.R * 7 / 10 / k)));
      Apply();
      return widthDip;
    }
    public static double FullDip() { double k; int full = Full(out k); return full / k; }
    public static void SetWidth(int dip) { widthDip = dip; Apply(); }
    public static void Attach(IntPtr explorer, IntPtr child, int dip, int rail) {
      top = explorer; pane = child; widthDip = dip; railDip = rail;
      uint pid; GetWindowThreadProcessId(explorer, out pid);
      // EVENT_OBJECT_LOCATIONCHANGE: Explorer gave its file list the full width again.
      moved = (k, ev, h, obj, c, th, time) => { if (obj == 0 && h != pane && ClassOf(h) == TAB) Apply(); };
      hook = SetWinEventHook(0x800B, 0x800B, IntPtr.Zero, moved, pid, 0, 0);
      Apply();
    }
    static RECT InParent(IntPtr h) { RECT r; GetWindowRect(h, out r); MapWindowPoints(IntPtr.Zero, top, ref r, 2); return r; }
    /** Shrinks the file list(s) and puts the panel in the freed strip; a window too narrow for both keeps its full width. */
    public static void Apply() {
      if (!IsWindow(top) || IsIconic(top)) return;
      RECT c; GetClientRect(top, out c);
      double k; int full = Full(out k), rail = (int)(railDip * k);
      int width = Width(full, rail, open), taken = Width(full, rail, reserve);
      int y = 0, height = 0;
      for (IntPtr tab = FindWindowEx(top, IntPtr.Zero, TAB, null); tab != IntPtr.Zero; tab = FindWindowEx(top, tab, TAB, null)) {
        RECT r = InParent(tab);
        // SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS
        if (r.R != c.R - taken) SetWindowPos(tab, IntPtr.Zero, 0, 0, c.R - taken - r.L, r.B - r.T, 0x4016);
        if (height == 0) { y = r.T; height = r.B - r.T; }
      }
      if (pane == IntPtr.Zero || !IsWindow(pane)) return;
      RECT p = InParent(pane);
      // HWND_TOP; SWP_NOACTIVATE | SWP_SHOWWINDOW (or SWP_HIDEWINDOW)
      // The panel keeps its full width and slides; what passes the window edge is clipped.
      int x = c.R - width;
      if (p.L != x || p.T != y || p.R - p.L != full || p.B != y + height) SetWindowPos(pane, IntPtr.Zero, x, y, full, height, width > 0 ? 0x0050u : 0x0090u);
    }
    /** Gives the file list its full width back. */
    public static void Release() {
      if (hook != IntPtr.Zero) { UnhookWinEvent(hook); hook = IntPtr.Zero; }
      pane = IntPtr.Zero; widthDip = 0; railDip = 0;
      Apply();
      top = IntPtr.Zero;
    }
    /** The tab window a Shell.Application entry belongs to (Windows 11: several entries share one top window, one per tab). */
    public static long TabOf(object shellWindow) {
      var sp = shellWindow as IServiceProvider; if (sp == null) return 0;
      Guid sid = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837"), iid = new Guid("000214E2-0000-0000-C000-000000000046");
      object o; if (sp.QueryService(ref sid, ref iid, out o) != 0) return 0;
      var b = o as IShellBrowser; IntPtr h; return b != null && b.GetWindow(out h) == 0 ? h.ToInt64() : 0;
    }
  }
  public static class Io {
    public static readonly ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();
    public static volatile bool Closed;
    static StreamWriter output;
    public static void Start() {
      output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)); output.AutoFlush = true;
      var t = new Thread(() => {
        try { var r = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)); string line; while ((line = r.ReadLine()) != null) Lines.Enqueue(line); } catch { }
        Closed = true;
      });
      t.IsBackground = true; t.Start();
    }
    public static void Send(string line) { try { output.WriteLine(line); } catch { Closed = true; } }
  }
}
'@
[AivinPanel.Native]::PerMonitor()
[AivinPanel.Io]::Start()
function Send($o) { [AivinPanel.Io]::Send(($o | ConvertTo-Json -Compress -Depth 4)) }

# Same look as the AIVIN bot: white, its logo, bubbles and pastel input box.
$markup = @'
<Border xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Background="#FFFFFF" BorderBrush="#E5E6EB" BorderThickness="1,0,0,0" Padding="14,10,14,12"
        TextElement.FontFamily="Segoe UI" TextElement.FontSize="13" TextElement.Foreground="${B.ink}"
        UseLayoutRounding="True" TextOptions.TextFormattingMode="Display">
 <Border.Resources>
  <Style TargetType="Button">
   <Setter Property="Background" Value="Transparent"/><Setter Property="Foreground" Value="${B.ink}"/><Setter Property="Cursor" Value="Hand"/>
   <Setter Property="Padding" Value="10,6"/><Setter Property="FocusVisualStyle" Value="{x:Null}"/>
   <Setter Property="BorderBrush" Value="#E5E6EB"/><Setter Property="BorderThickness" Value="0"/>
   <Setter Property="Template"><Setter.Value>
    <ControlTemplate TargetType="Button">
     <Grid>
      <Border Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="10"/>
      <Border x:Name="h" Background="#0F1E1B4B" CornerRadius="10" Opacity="0"/>
      <ContentPresenter Margin="{TemplateBinding Padding}" HorizontalAlignment="{TemplateBinding HorizontalContentAlignment}" VerticalAlignment="Center"/>
     </Grid>
     <ControlTemplate.Triggers><Trigger Property="IsMouseOver" Value="True">
      <Trigger.EnterActions><BeginStoryboard><Storyboard><DoubleAnimation Storyboard.TargetName="h" Storyboard.TargetProperty="Opacity" To="1" Duration="0:0:0.150"/></Storyboard></BeginStoryboard></Trigger.EnterActions>
      <Trigger.ExitActions><BeginStoryboard><Storyboard><DoubleAnimation Storyboard.TargetName="h" Storyboard.TargetProperty="Opacity" To="0" Duration="0:0:0.200"/></Storyboard></BeginStoryboard></Trigger.ExitActions>
     </Trigger></ControlTemplate.Triggers>
    </ControlTemplate>
   </Setter.Value></Setter>
  </Style>
  <Style TargetType="TextBox">
   <Setter Property="Foreground" Value="${B.ink}"/><Setter Property="CaretBrush" Value="${ASK_BTN.icon}"/><Setter Property="FocusVisualStyle" Value="{x:Null}"/>
   <Setter Property="Template"><Setter.Value>
    <ControlTemplate TargetType="TextBox"><ScrollViewer x:Name="PART_ContentHost" Background="Transparent" Focusable="False"/></ControlTemplate>
   </Setter.Value></Setter>
  </Style>
  <Style TargetType="CheckBox"><Setter Property="Foreground" Value="#3B4256"/><Setter Property="Cursor" Value="Hand"/></Style>
  <Style TargetType="ScrollBar">
   <Setter Property="Width" Value="8"/><Setter Property="MinWidth" Value="8"/>
   <Setter Property="Template"><Setter.Value>
    <ControlTemplate TargetType="ScrollBar">
     <Track x:Name="PART_Track" IsDirectionReversed="True">
      <Track.Thumb><Thumb><Thumb.Template><ControlTemplate TargetType="Thumb"><Border Margin="3,0,0,0" CornerRadius="2" Background="#E5E6EB"/></ControlTemplate></Thumb.Template></Thumb></Track.Thumb>
     </Track>
    </ControlTemplate>
   </Setter.Value></Setter>
  </Style>
 </Border.Resources>
 <DockPanel>
  <DockPanel DockPanel.Dock="Top">
   <Button x:Name="CloseBtn" DockPanel.Dock="Right" Width="26" Height="26" Padding="0" HorizontalContentAlignment="Center" Margin="2,0,0,0">${icon(ICON_COLLAPSE, 15, B.muted)}</Button>
   <Button x:Name="NewBtn" DockPanel.Dock="Right" Width="26" Height="26" Padding="0" HorizontalContentAlignment="Center">${icon(ICON_PLUS, 17, B.muted)}</Button>
   <Image x:Name="Logo" Width="26" Height="26" RenderOptions.BitmapScalingMode="HighQuality" VerticalAlignment="Center" Margin="0,0,8,0"/>
   <TextBlock x:Name="Title" Text="AIVIN" FontWeight="Bold" FontSize="15" VerticalAlignment="Center"/>
  </DockPanel>
  <Grid DockPanel.Dock="Bottom" Margin="0,10,0,0">
   <Border CornerRadius="14" Background="#FFFFFF"><Border.Effect><DropShadowEffect Color="#6B5CE7" Opacity="0.10" BlurRadius="12" ShadowDepth="2" Direction="270"/></Border.Effect></Border>
   <Border CornerRadius="14" BorderThickness="1.2" Padding="10,8,8,8">
    <Border.BorderBrush><LinearGradientBrush StartPoint="0,0" EndPoint="1,1">${ASK_GLOW_STOPS}</LinearGradientBrush></Border.BorderBrush>
    <StackPanel>
     <Border x:Name="Chip" Background="${ASK_BTN.bg}" CornerRadius="8" Margin="0,0,0,6" Padding="8,0,0,0" HorizontalAlignment="Left" Visibility="Collapsed">
      <DockPanel>
       <Button x:Name="DropSel" DockPanel.Dock="Right" Width="24" Height="24" Padding="0" HorizontalContentAlignment="Center">${closeIcon(7)}</Button>
       ${icon(ICON_FILE, 13, ASK_BTN.icon, 'DockPanel.Dock="Left" Margin="0,0,6,0"')}
       <TextBlock x:Name="ChipText" FontSize="12" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
      </DockPanel>
     </Border>
     <DockPanel>
      <Button x:Name="SendBtn" DockPanel.Dock="Right" Width="26" Height="26" Padding="0" HorizontalContentAlignment="Center" Background="${ASK_BTN.bg}" VerticalAlignment="Bottom" Margin="6,0,0,0">
       <Grid>
        <Grid x:Name="SendIcon">${icon(ICON_SEND_UP, 15, ASK_BTN.icon)}</Grid>
        <Rectangle x:Name="StopIcon" Width="9" Height="9" RadiusX="2" RadiusY="2" Fill="${ASK_BTN.icon}" Visibility="Collapsed"/>
       </Grid>
      </Button>
      <Grid VerticalAlignment="Center" Margin="0,0,0,4">
       <TextBox x:Name="Box" FontSize="14" MaxHeight="120" TextWrapping="Wrap" VerticalScrollBarVisibility="Auto"/>
       <TextBlock x:Name="Hint" FontSize="14" Margin="2,0,0,0" Foreground="#A9AEB8" IsHitTestVisible="False" TextTrimming="CharacterEllipsis"/>
      </Grid>
     </DockPanel>
    </StackPanel>
   </Border>
  </Grid>
  <TextBlock x:Name="Status" DockPanel.Dock="Bottom" Margin="0,6,0,0" Foreground="${B.muted}" FontSize="12" TextWrapping="Wrap" Visibility="Collapsed"/>
  <Grid>
   <ScrollViewer x:Name="Scroll" VerticalScrollBarVisibility="Auto" Margin="0,12,-8,0" Padding="0,0,8,0">
    <StackPanel>
     <StackPanel x:Name="Chat"/>
     <StackPanel x:Name="Choices"/>
    </StackPanel>
   </ScrollViewer>
   <ScrollViewer x:Name="Empty" VerticalScrollBarVisibility="Auto">
    <StackPanel VerticalAlignment="Center" Margin="4,12">
     <Border Width="84" Height="84" CornerRadius="42" Background="#EEF5FF" HorizontalAlignment="Center">
      <Image x:Name="HeroLogo" Width="60" Height="60" RenderOptions.BitmapScalingMode="HighQuality"/>
     </Border>
     <TextBlock x:Name="EmptyTitle" FontSize="17" FontWeight="Bold" TextAlignment="Center" TextWrapping="Wrap" Margin="0,14,0,0"/>
     <TextBlock x:Name="EmptyDesc" Foreground="${B.muted}" TextAlignment="Center" TextWrapping="Wrap" Margin="12,6,12,20"/>
     ${[0, 1, 2].map(suggestionRow).join('')}
    </StackPanel>
   </ScrollViewer>
  </Grid>
 </DockPanel>
</Border>
'@
$root = [Windows.Markup.XamlReader]::Parse($markup)
# Collapsed: a narrow strip with the AIVIN logo, one click opens the panel again.
$rail = [Windows.Markup.XamlReader]::Parse(@'
<Border xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Width="40" HorizontalAlignment="Left" BorderBrush="#E5E6EB" BorderThickness="1,0,0,0" Cursor="Hand" Visibility="Collapsed">
 <Border.Style><Style TargetType="Border"><Setter Property="Background" Value="#FFFFFF"/><Style.Triggers><Trigger Property="IsMouseOver" Value="True"><Setter Property="Background" Value="#F4F6FA"/></Trigger></Style.Triggers></Style></Border.Style>
 <StackPanel Margin="0,12,0,0">
  <Image x:Name="RailLogo" Width="26" Height="26" RenderOptions.BitmapScalingMode="HighQuality"/>
  ${icon(ICON_EXPAND, 15, B.muted, 'Margin="0,12,0,0"')}
 </StackPanel>
</Border>
'@)
$root.HorizontalAlignment = 'Left'
$frame = New-Object Windows.Controls.Grid
$frame.Background = [Windows.Media.Brushes]::White
[void]$frame.Children.Add($root); [void]$frame.Children.Add($rail)
# Left edge of the open panel: drag to make it wider or narrower (double-click: back to the normal width).
$grip = New-Object Windows.Controls.Border
$grip.Width = 6; $grip.HorizontalAlignment = 'Left'; $grip.Cursor = [Windows.Input.Cursors]::SizeWE; $grip.Background = [Windows.Media.Brushes]::Transparent
[void]$frame.Children.Add($grip)
$script:width = if ($cfg.explorer_width) { [int]$cfg.explorer_width } else { 340 }
function E($n) { $root.FindName($n) }
# Nunito, the web's font, shipped next to this script (Windows has none); Segoe UI if the files are missing.
if (Test-Path (Join-Path $PSScriptRoot 'nunito-regular.ttf')) {
  $font = New-Object Windows.Media.FontFamily ([Uri]((Join-Path $PSScriptRoot 'x') -replace '\\', '/' -replace '^', 'file:///')), './#Nunito, Segoe UI'
  foreach ($el in $root, $rail) { [Windows.Documents.TextElement]::SetFontFamily($el, $font) }
}
$conv = New-Object Windows.Media.BrushConverter
function Brush($hex) { $conv.ConvertFromString($hex) }
# The same bot avatar as on the web, shown round.
$avatar = New-Object Windows.Media.Imaging.BitmapImage
$avatar.BeginInit(); $avatar.StreamSource = New-Object IO.MemoryStream (, [Convert]::FromBase64String('${WEB_AVATAR_PNG_BASE64}')); $avatar.EndInit()
foreach ($img in (E 'Logo'), (E 'HeroLogo'), $rail.FindName('RailLogo')) {
  $img.Source = $avatar
  $img.Clip = New-Object Windows.Media.EllipseGeometry (New-Object Windows.Point ($img.Width / 2), ($img.Height / 2)), ($img.Width / 2), ($img.Height / 2)
}
$rail.ToolTip = $T.panel_expand
(E 'Hint').Text = $T.panel_hint; (E 'SendBtn').ToolTip = $T.panel_send; (E 'NewBtn').ToolTip = $T.new_chat; (E 'CloseBtn').ToolTip = $T.panel_close

$script:rows = @{}; $script:busy = $false; $script:canCancel = $false; $script:folder = ''; $script:files = @(); $script:useSel = $true
$script:target = [IntPtr]::Zero; $script:source = $null; $script:last = $null; $script:tick = 0
$script:asked = ''; $script:collapsed = [bool]$cfg.explorer_collapsed

function LinkButton($text, $url) {
  $b = New-Object Windows.Controls.Button; $b.Content = [string]$text; $b.CommandParameter = [string]$url
  $b.HorizontalAlignment = 'Left'; $b.Margin = '0,6,0,0'; $b.BorderThickness = '1'; $b.Foreground = Brush '${B.brand}'
  $b.Add_Click({ param($s) $u = [string]$s.CommandParameter
    if ($u.StartsWith('local:')) { Send @{ t = 'open_local'; id = $u.Substring(6) } } elseif ($u -match '^https?://') { Start-Process $u } })
  $b
}
$sugIcons = @{ ${Object.entries(SUGGEST_ICONS).map(([k, d]) => `${k} = '${d}'`).join('; ')} }
function SuggestKind($files) {
  if ($files.Count -gt 1) { return 'multi' }
  if (-not $files.Count -or (Test-Path -LiteralPath $files[0] -PathType Container)) { return 'folder' }
  $ext = [IO.Path]::GetExtension($files[0]).ToLowerInvariant()
  if (@(${psList(SHEET_EXT)}) -contains $ext) { 'sheet' } elseif (@(${psList(IMAGE_EXT)}) -contains $ext) { 'image' } else { 'file' }
}
function Suggest($kind) {
  foreach ($i in 0..2) {
    $key = 'panel_sug_' + $kind + '_' + ($i + 1)
    (E "Sug$i").Visibility = 'Visible'
    (E "SugText$i").Text = $T.$key
    (E "SugIcon$i").Data = [Windows.Media.Geometry]::Parse($sugIcons[$key])
  }
}
(E 'EmptyTitle').Text = $T.panel_empty_title; (E 'EmptyDesc').Text = $T.panel_empty_desc
Suggest 'folder'
# A suggestion only fills the box: the user reads it and sends, since some of them change files.
foreach ($i in 0..2) {
  (E "Sug$i").Add_Click({ param($s) $box = E 'Box'; $box.Text = (E ('SugText' + $s.Name.Substring(3))).Text; $box.CaretIndex = $box.Text.Length; [void]$box.Focus() })
}
function SyncEmpty { (E 'Empty').Visibility = if ((E 'Chat').Children.Count -or (E 'Choices').Children.Count) { 'Collapsed' } else { 'Visible' }; AskSuggestions }
# Reports the selection while the suggestions can be seen; the daemon answers with ones made from the file content.
# No files (nothing selected, panel closed, chat on screen) cancels what is still waiting.
function AskSuggestions {
  $files = @(); if ($script:useSel -and -not $script:collapsed -and (E 'Empty').Visibility -eq 'Visible') { $files = @($script:files) }
  $key = $files -join '|'
  if ($key -eq $script:asked) { return }
  $script:asked = $key
  Send @{ t = 'selection'; key = $key; files = $files }
}
function ShowSuggestions($m) {
  if ([string]$m.key -ne $script:asked) { return }
  $items = @($m.items)
  foreach ($i in 0..2) {
    $has = $i -lt $items.Count
    (E "Sug$i").Visibility = if ($has) { 'Visible' } else { 'Collapsed' }
    if ($has) { (E "SugText$i").Text = [string]$items[$i]; (E "SugIcon$i").Data = [Windows.Media.Geometry]::Parse('${ICON_SPARK}') }
  }
}
${ASK_BLOCKS_PS1}
${PANEL_RICH_PS1}
function ChatRow($m) {
  $list = E 'Chat'; $id = [string]$m.id; $old = $script:rows[$id]
  if ($m.remove) { if ($old) { [void]$list.Children.Remove($old); $script:rows.Remove($id) }; return }
  $box = New-Object Windows.Controls.StackPanel; $box.Margin = '0,0,0,10'
  $tb = New-Object Windows.Controls.TextBox; $tb.Text = [string]$m.text; $tb.IsReadOnly = $true; $tb.TextWrapping = 'Wrap'
  $tb.FontSize = 14
  $bubble = New-Object Windows.Controls.Border; $bubble.CornerRadius = '4,16,16,16'; $bubble.Child = $tb; $bubble.HorizontalAlignment = 'Left'
  $bubble.Padding = '14,10'; $bubble.Background = Brush '#FFFFFF'; $bubble.BorderBrush = Brush '#E5E6EB'; $bubble.BorderThickness = '1'
  switch ([string]$m.role) {
    'user' {
      $bubble.HorizontalAlignment = 'Right'; $bubble.CornerRadius = '16,16,4,16'; $bubble.BorderThickness = '0'; $bubble.Margin = '28,0,0,0'
      $bubble.Background = New-Object Windows.Media.LinearGradientBrush ([Windows.Media.ColorConverter]::ConvertFromString('#EAF4FF')), ([Windows.Media.ColorConverter]::ConvertFromString('#DCEDFD')), 45
      $tb.Foreground = Brush '#1F3A5F'; (E 'Box').Clear()
    }
    'progress' { $bubble.Background = $null; $bubble.BorderThickness = '0'; $bubble.Padding = '0';$tb.FontStyle = 'Italic'; $tb.Foreground = Brush '${B.muted}' }
    'error' { $bubble.Background = Brush '#FFECE8'; $bubble.BorderThickness = '0';$tb.Foreground = Brush '#CB2634' }
  }
  if ($m.md) { try { $bubble.Child = MdView $m.md; $bubble.HorizontalAlignment = 'Stretch' } catch { Dbg "markdown: $($_.Exception.Message)" } }
  # One answer is one card: its tables, pictures and buttons sit inside the same bubble.
  $links = @()
  if ($m.url) { $links += LinkButton $T.panel_open $m.url }
  foreach ($l in @($m.links)) { if ($l -and $l.url) { $links += LinkButton $l.text $l.url } }
  if ($m.blocks -or $links.Count) {
    $inner = New-Object Windows.Controls.StackPanel; $text = $bubble.Child; $bubble.Child = $null; [void]$inner.Children.Add($text)
    if ($m.blocks) { PanelBlocks $inner $m.blocks }
    foreach ($b in $links) { [void]$inner.Children.Add($b) }
    $bubble.Child = $inner; $bubble.HorizontalAlignment = 'Stretch'
  }
  [void]$box.Children.Add($bubble)
  if ($old) { $at = $list.Children.IndexOf($old); $list.Children.RemoveAt($at); $list.Children.Insert($at, $box) } else { [void]$list.Children.Add($box) }
  $script:rows[$id] = $box
  # A long answer is read from its first line; everything else follows the end of the chat.
  if ($m.md -or $m.blocks) { ScrollToBox $box } else { (E 'Scroll').ScrollToEnd() }
}
function Choices($m) {
  $panel = E 'Choices'; $panel.Children.Clear()
  foreach ($o in @($m.options)) {
    if (-not $o) { continue }
    if ($m.multiple) { $b = New-Object Windows.Controls.CheckBox; $b.Content = [string]$o.text; $b.Tag = [string]$o.id; $b.Margin = '2,0,0,8' }
    else {
      $b = New-Object Windows.Controls.Button; $b.Content = [string]$o.text; $b.Tag = [string]$o.id; $b.HorizontalContentAlignment = 'Left'; $b.Margin = '0,0,0,4'
      $b.Padding = '12,8'; $b.BorderThickness = '1'
      $b.Add_Click({ param($s) if (-not $script:busy) { Send @{ t = 'choose'; id = [string]$s.Tag } } })
    }
    [void]$panel.Children.Add($b)
  }
  if ($m.multiple -and $panel.Children.Count) {
    $ok = New-Object Windows.Controls.Button; $ok.Content = $T.panel_confirm; $ok.HorizontalAlignment = 'Left'; $ok.Background = Brush '${B.brand}'; $ok.Foreground = Brush '#FFFFFF'
    $ok.Add_Click({ $ids = @((E 'Choices').Children | Where-Object { $_ -is [Windows.Controls.CheckBox] -and $_.IsChecked } | ForEach-Object { [string]$_.Tag })
      if ($ids.Count -and -not $script:busy) { Send @{ t = 'choose'; ids = $ids } } })
    [void]$panel.Children.Add($ok)
  }
  (E 'Scroll').ScrollToEnd()
}
# One button: send, or stop while an answer is running and nothing is typed.
function SyncSend {
  $stop = $script:busy -and $script:canCancel -and -not (E 'Box').Text.Trim()
  (E 'SendIcon').Visibility = if ($stop) { 'Collapsed' } else { 'Visible' }
  (E 'StopIcon').Visibility = if ($stop) { 'Visible' } else { 'Collapsed' }
  (E 'SendBtn').ToolTip = if ($stop) { $T.ask_stop } else { $T.panel_send }
}
function Handle($m) {
  switch ([string]$m.t) {
    'chat' { ChatRow $m; SyncEmpty }
    'chat_busy' { $script:busy = [bool]$m.busy; $script:canCancel = [bool]$m.cancel; SyncSend }
    'ask_status' { $s = E 'Status'; $s.Text = [string]$m.text; $s.Visibility = if ($m.text) { 'Visible' } else { 'Collapsed' } }
    'ask_choices' { Choices $m; SyncEmpty }
    'chat_clear' { (E 'Chat').Children.Clear(); (E 'Choices').Children.Clear(); $script:rows = @{}; SyncEmpty }
    'suggestions' { ShowSuggestions $m }
    'quit' { Quit }
  }
}
function Submit {
  $text = (E 'Box').Text.Trim()
  if (-not $text) { return }
  $files = @(); if ($script:useSel) { $files = @($script:files) }
  Send @{ t = 'ask'; text = $text; folder = $script:folder; files = $files; window = @{ window = ('0x' + $script:target.ToInt64().ToString('x')); title = ''; process = 'explorer' } }
}
(E 'SendBtn').Add_Click({ if ($script:busy -and $script:canCancel -and -not (E 'Box').Text.Trim()) { Send @{ t = 'cancel' } } else { Submit } })
(E 'Box').Add_PreviewKeyDown({ param($s, $e) if ($e.Key -eq 'Return' -and -not ([Windows.Input.Keyboard]::Modifiers -band [Windows.Input.ModifierKeys]::Shift)) { Submit; $e.Handled = $true } })
(E 'Box').Add_TextChanged({ (E 'Hint').Visibility = if ((E 'Box').Text) { 'Collapsed' } else { 'Visible' }; SyncSend })
(E 'NewBtn').Add_Click({ Send @{ t = 'new_chat' } })

# Open / close: the window width eases between the narrow strip and the full panel; the content is revealed, not reflowed.
$script:open = 0.0; $script:shown = $false; $script:done = $null
function SetOpen([double]$v) {
  $script:open = $v
  $root.Opacity = $v; $root.Visibility = if ($v -le 0) { 'Hidden' } else { 'Visible' }
  $rail.Opacity = 1 - $v; $rail.Visibility = if ($v -ge 1) { 'Collapsed' } else { 'Visible' }
  $grip.Visibility = if ($v -ge 1) { 'Visible' } else { 'Collapsed' }
  [AivinPanel.Native]::Open($v)
}
$anim = New-Object Windows.Threading.DispatcherTimer ([Windows.Threading.DispatcherPriority]::Render)
$anim.Interval = [TimeSpan]::FromMilliseconds(10)
$clock = New-Object Diagnostics.Stopwatch
function Animate([double]$to, $done) {
  $script:from = $script:open; $script:to = $to; $script:done = $done
  # Closing: the list takes its room back first, under the panel. Opening: it gives room up once the panel is in.
  if ($to -lt $script:from) { [AivinPanel.Native]::Reserve($to) }
  $clock.Restart(); $anim.Start()
}
$anim.Add_Tick({
  $p = [Math]::Min(1.0, $clock.Elapsed.TotalMilliseconds / 220)
  SetOpen ($script:from + ($script:to - $script:from) * (1 - [Math]::Pow(1 - $p, 3)))
  if ($p -ge 1) { $anim.Stop(); [AivinPanel.Native]::Reserve($script:to); if ($script:done) { & $script:done } }
})
function Collapse([bool]$on) { $script:collapsed = $on; Send @{ t = 'collapsed'; on = $on }; AskSuggestions; Animate $(if ($on) { 0 } else { 1 }) $null }
(E 'CloseBtn').Add_Click({ Collapse $true })
$rail.Add_MouseLeftButtonUp({ Collapse $false })
(E 'DropSel').Add_Click({ $script:useSel = $false; (E 'Chip').Visibility = 'Collapsed'; Suggest 'folder'; AskSuggestions })

# What the active Explorer tab shows: its folder (empty for virtual places such as This PC) and the selected files / folders.
$shell = New-Object -ComObject Shell.Application
function ReadPlace($h) {
  # [NullString]: a plain $null reaches Win32 as "" and only matches a window without a title.
  $tab = [AivinPanel.Native]::FindWindowEx($h, [IntPtr]::Zero, 'ShellTabWindowClass', [NullString]::Value).ToInt64()
  foreach ($win in @($shell.Windows())) {
    try {
      if ([long]$win.HWND -ne $h.ToInt64()) { continue }
      if ($tab) { $own = [AivinPanel.Native]::TabOf($win); if ($own -and $own -ne $tab) { continue } }
      $path = [string]$win.Document.Folder.Self.Path
      if ($path -notmatch '^([A-Za-z]:\\|\\\\)') { $path = '' }
      $sel = @($win.Document.SelectedItems() | Select-Object -First ([int]$cfg.max_files) | ForEach-Object { [string]$_.Path } | Where-Object { $_ -match '^([A-Za-z]:\\|\\\\)' })
      return @{ folder = $path; files = $sel }
    } catch { }
  }
  @{ folder = ''; files = @() }
}
function ShowPlace($p) {
  $key = $p.folder + '|' + ($p.files -join '|')
  if ($key -eq $script:last) { return }
  $script:last = $key; $script:folder = $p.folder; $script:files = @($p.files); $script:useSel = $true
  if ($script:files.Count) {
    (E 'ChipText').Text = if ($script:files.Count -eq 1) { Split-Path $script:files[0] -Leaf } else { $T.panel_selected.Replace('{name}', [string]$script:files.Count) }
    (E 'Chip').ToolTip = $T.panel_selected.Replace('{name}', (@($script:files | ForEach-Object { Split-Path $_ -Leaf }) -join ', '))
    (E 'Chip').Visibility = 'Visible'
  } else { (E 'Chip').Visibility = 'Collapsed' }
  Suggest (SuggestKind $script:files)
  AskSuggestions
}

function Detach {
  [AivinPanel.Native]::Release()
  if ($script:source) { try { $script:source.RootVisual = $null; $script:source.Dispose() } catch { }; $script:source = $null }
  $script:target = [IntPtr]::Zero
}
# The panel becomes a child window of that Explorer window.
function Attach($h) {
  Detach
  $p = New-Object Windows.Interop.HwndSourceParameters 'AIVIN panel'
  $p.ParentWindow = $h
  $p.WindowStyle = 0x54000000   # WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS
  $p.Width = 1; $p.Height = 1
  $script:source = New-Object Windows.Interop.HwndSource $p
  # Keep the size Explorer uses on a screen whose scaling differs from the main one.
  $scale = [AivinPanel.Native]::GetDpiForWindow($h) / (96 * $script:source.CompositionTarget.TransformToDevice.M11)
  $frame.LayoutTransform = New-Object Windows.Media.ScaleTransform $scale, $scale
  $script:source.RootVisual = $frame
  $script:target = $h; $script:tick = 0; $script:last = $null
  # Slides in the first time; moving to another Explorer window keeps the state without replaying it.
  $anim.Stop()
  $at = $(if ($script:collapsed -or -not $script:shown) { 0 } else { 1 })
  SetOpen $at; [AivinPanel.Native]::Reserve($at)
  [AivinPanel.Native]::Attach($h, $script:source.Handle, $script:width, 40)
  Fit
  if (-not $script:shown -and -not $script:collapsed) { Animate 1 $null }
  $script:shown = $true
}
function Fit { $w = [AivinPanel.Native]::FullDip(); if ($w -gt 0 -and $root.Width -ne $w) { $root.Width = $w } }
function EndDrag { $grip.Background = [Windows.Media.Brushes]::Transparent; Send @{ t = 'width'; width = $script:width } }
$grip.Add_MouseEnter({ $grip.Background = Brush '#E5E6EB' })
$grip.Add_MouseLeave({ if (-not $grip.IsMouseCaptured) { $grip.Background = [Windows.Media.Brushes]::Transparent } })
$grip.Add_MouseLeftButtonDown({ param($s, $e)
  if ($e.ClickCount -eq 2) { $script:width = 340; [AivinPanel.Native]::SetWidth(340); Fit; EndDrag } else { [void]$grip.CaptureMouse() }
  $e.Handled = $true
})
$grip.Add_MouseMove({ if ($grip.IsMouseCaptured) { $script:width = [AivinPanel.Native]::DragTo(); Fit } })
$grip.Add_MouseLeftButtonUp({ if ($grip.IsMouseCaptured) { $grip.ReleaseMouseCapture(); EndDrag } })
# The panel lives in the Explorer window used last; it moves when another one is used.
function Follow {
  if ($script:source -and ($script:source.IsDisposed -or -not [AivinPanel.Native]::IsWindow($script:target))) { Detach }
  $fg = [AivinPanel.Native]::GetForegroundWindow()
  if ($fg -ne $script:target -and [AivinPanel.Native]::IsExplorer($fg)) { Attach $fg }
  if (-not $script:source) { return }
  [AivinPanel.Native]::Apply()
  Fit
  if ($fg -eq $script:target -and ($script:tick++ % 4) -eq 0) { ShowPlace (ReadPlace $script:target) }
}

$app = [Windows.Threading.Dispatcher]::CurrentDispatcher
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(150)
function Finish { Detach; $app.InvokeShutdown() }
function Quit {
  if ($script:quitting) { return }
  $script:quitting = $true; $timer.Stop()
  if ($script:source -and $script:open -gt 0) { Animate 0 { Finish } } else { Finish }
}
$timer.Add_Tick({
  $line = $null
  while ([AivinPanel.Io]::Lines.TryDequeue([ref]$line)) { try { Handle ($line | ConvertFrom-Json) } catch { [Console]::Error.WriteLine([string]$_) } }
  if ([AivinPanel.Io]::Closed) { Quit; return }
  try { Follow } catch { [Console]::Error.WriteLine([string]$_) }
})
$timer.Start()
Send @{ t = 'ready' }
try { [Windows.Threading.Dispatcher]::Run() } finally { [AivinPanel.Native]::Release() }
`;
