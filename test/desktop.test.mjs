import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawn } from 'child_process';

process.env.AIVIN_REMOTE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-remote-home-'));
const {
  ensureLauncher, isStartupApproved, launchConfigText, launcherSource, parseRegQuery, pngToIco, savedDaemonArgs, startupApprovedHex,
} = await import('../bin/lib/remote/desktop/index.mjs');
const { TRAY_STRINGS } = await import('../bin/lib/remote/desktop/strings.mjs');
const { detectSupervisor } = await import('../bin/lib/remote/autoStart.mjs');
const { AIVIN_LOGO_PNG_BASE64 } = await import('../bin/lib/remote/brand.mjs');

test('pngToIco: một ảnh PNG 64×64 nhúng nguyên trong .ico', () => {
  const png = Buffer.from(AIVIN_LOGO_PNG_BASE64, 'base64');
  const ico = pngToIco(png);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 1);
  assert.equal(ico[6], 64);
  assert.equal(ico.readUInt32LE(14), png.length);
  assert.equal(ico.readUInt32LE(18), 22);
  assert.deepEqual(ico.subarray(22), png);
});

test('launch.cfg: lệnh daemon, tự lùi bản, chữ menu; cài lại giữ đối số sau `remote start`', () => {
  const argv = ['C:\\Aivin\\bin\\aivin.exe', 'remote', 'start', '--quiet', '--dir', 'D:\\Dự án\nx'];
  const text = launchConfigText({ argv, rollback: { pendingFile: 'C:\\p.txt', rollbackFile: 'C:\\r.txt' }, lang: 'vi' });
  const lines = text.split('\r\n');
  assert.equal(lines[0], 'exe=C:\\Aivin\\bin\\aivin.exe');
  assert.ok(lines.includes('arg=D:\\Dự án x'), 'không để xuống dòng lọt vào tệp một-dòng-một-mục');
  assert.ok(lines.includes('pending=C:\\p.txt') && lines.includes('rollback=C:\\r.txt'));
  assert.ok(lines.includes(`s.quit=${TRAY_STRINGS.vi.quit}`));
  assert.deepEqual(savedDaemonArgs(text), ['--quiet', '--dir', 'D:\\Dự án x']);
  // Bản npm: node + cli.mjs đứng trước `remote start`.
  assert.deepEqual(savedDaemonArgs(launchConfigText({ argv: ['node.exe', 'C:\\cli.mjs', 'remote', 'start', '--quiet'] })), ['--quiet']);
  assert.equal(savedDaemonArgs(''), null);
});

test('chữ menu khay: vi và en đủ cùng bộ khoá', () => {
  assert.deepEqual(Object.keys(TRAY_STRINGS.vi).sort(), Object.keys(TRAY_STRINGS.en).sort());
});

test('khay: Quick chat / Quick voice có chữ trong launch.cfg, gửi yêu cầu qua tệp và đọc phím đang giữ từ tệp daemon ghi', () => {
  const text = launchConfigText({ argv: ['aivin.exe', 'remote', 'start'], lang: 'en' });
  assert.ok(text.includes('s.quickChat=Quick chat') && text.includes('s.quickVoice=Quick voice'));
  const src = launcherSource('C:\\h');
  assert.ok(src.includes('"mascot-voice"') && src.includes('"mascot-hotkeys.json"'));
  assert.ok(src.includes('RequestMascot(VoiceFile)'));
});

test('khay tự mở lại khi Aivin.exe bị thay: chờ hết daemon, mở sau khi nhả mutex', () => {
  const src = launcherSource('C:\\h');
  assert.ok(src.includes('if (child != null || pairing || browserConnectInProgress || pairForm != null'), 'đang giữ daemon hoặc luồng đăng nhập thì không chuyển');
  assert.ok(src.indexOf('GC.KeepAlive(mutex);') < src.indexOf('if (Relaunch)'), 'mở lại sau khi nhả mutex');
  assert.ok(src.indexOf('OnChildExit();\n      if (SwapIfExeReplaced())') > 0, 'kiểm tra ngay sau khi daemon thoát');
});

test('StartupApproved: 02 = bật, 03 + FILETIME = tắt (như Task Manager)', () => {
  assert.equal(startupApprovedHex(true), '020000000000000000000000');
  const off = startupApprovedHex(false, Date.UTC(2026, 9, 29));
  assert.equal(off.slice(0, 8), '03000000');
  const filetime = Buffer.from(off, 'hex').readBigUInt64LE(4);
  assert.equal(filetime, (BigInt(Date.UTC(2026, 9, 29)) + 11_644_473_600_000n) * 10_000n);
  assert.equal(isStartupApproved('020000000000000000000000'), true);
  assert.equal(isStartupApproved('060000000000000000000000'), true);
  assert.equal(isStartupApproved(off), false);
  assert.equal(isStartupApproved(undefined), true, 'chưa có mục StartupApproved = Windows coi là bật');
});

test('parseRegQuery: đọc giá trị từ `reg query`', () => {
  const out = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    Aivin    REG_SZ    "C:\\Users\\a\\AppData\\Local\\Aivin\\Aivin.exe" --autostart\r\n\r\n';
  assert.deepEqual(parseRegQuery(out, 'Aivin'), { type: 'REG_SZ', data: '"C:\\Users\\a\\AppData\\Local\\Aivin\\Aivin.exe" --autostart' });
  assert.equal(parseRegQuery(out, 'Other'), null);
  assert.equal(parseRegQuery('    AivinX    REG_SZ    x', 'Aivin'), null);
});

test('mã Aivin.exe: gắn thư mục cấu hình, chỉ cú pháp C# 5 (csc của .NET Framework)', () => {
  const src = launcherSource('C:\\Users\\Thắng "x"\\.aivin');
  assert.ok(src.includes('public const string Home = @"C:\\Users\\Thắng ""x""\\.aivin";'));
  assert.ok(!src.includes('@@'));
  assert.ok(!/\$"/.test(src), 'không có chuỗi nội suy C# 6');
  assert.ok(!/\?\./.test(src), 'không có ?. của C# 6');
  assert.ok(src.includes('"AIVIN_SUPERVISOR"] = "tray"'));
});

test('detectSupervisor: daemon do khay Aivin.exe chạy', () => {
  assert.equal(detectSupervisor({ env: { AIVIN_SUPERVISOR: 'tray' } }), 'tray');
});

test('biên dịch được Aivin.exe (Windows): tên + hãng hiện ở Task Manager', { skip: process.platform !== 'win32', timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-desktop-'));
  const exe = path.join(dir, 'Aivin.exe');
  const res = ensureLauncher({ exe, home: path.join(dir, 'home'), dir: path.join(dir, 'build') });
  assert.equal(res.built, true);
  const info = execFileSync('powershell.exe', ['-NoProfile', '-Command', `$v = (Get-Item '${exe}').VersionInfo; "$($v.FileDescription)|$($v.CompanyName)"`], { encoding: 'utf8' }).trim();
  assert.equal(info, 'AIVIN Bot|Aivin Labs');
  assert.equal(ensureLauncher({ exe, home: path.join(dir, 'home'), dir: path.join(dir, 'build') }).built, false, 'mã không đổi → không biên dịch lại');

  fs.rmSync(dir, { recursive: true, force: true });
});

// --- macOS / Linux ---------------------------------------------------------------------------------------------------------------

const vm = await import('vm');
const { MAC_BUNDLE_ID, macAgentPlist, macInfoPlist, macTraySource, pngToIcns } = await import('../bin/lib/remote/desktop/mac.mjs');
const { desktopExecArg, isAutostartEnabled, linuxDesktopEntry, linuxLauncherScript, linuxTraySource } = await import('../bin/lib/remote/desktop/linux.mjs');
const { trayStrings } = await import('../bin/lib/remote/desktop/strings.mjs');
const { posixRunScript } = await import('../bin/lib/remote/autoStart.mjs');

test('pngToIcns: icp6 + ic11 chứa nguyên PNG, độ dài khai báo đúng', () => {
  const png = Buffer.from(AIVIN_LOGO_PNG_BASE64, 'base64');
  const icns = pngToIcns(png);
  assert.equal(icns.toString('ascii', 0, 4), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  assert.equal(icns.toString('ascii', 8, 12), 'icp6');
  assert.equal(icns.readUInt32BE(12), png.length + 8);
  assert.equal(icns.toString('ascii', 16 + png.length, 20 + png.length), 'ic11');
});

test('macOS: app thanh menu (LSUIElement), LaunchAgent gắn bundle id để Login Items hiện "Aivin"', () => {
  assert.match(macInfoPlist(), /<key>LSUIElement<\/key>\s*<true\/>/);
  assert.ok(macInfoPlist().includes(`<string>${MAC_BUNDLE_ID}</string>`));
  const agent = macAgentPlist({ app: '/Users/a & b/Applications/Aivin.app', logFile: '/tmp/l.log' });
  assert.ok(agent.includes('<string>/Users/a &amp; b/Applications/Aivin.app/Contents/MacOS/Aivin</string>'));
  assert.match(agent, /<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>vn\.aivin\.desktop<\/string>/);
  assert.match(agent, /<key>Label<\/key>\s*<string>com\.aivin\.remote<\/string>/, 'giữ nhãn cũ: cài đè LaunchAgent cũ, detectSupervisor nhận ra');
  assert.match(agent, /<key>SuccessfulExit<\/key>\s*<false\/>/, 'Thoát ở menu (mã 0) thì không mở lại');
});

test('macOS: mã thanh menu (JXA) là JavaScript hợp lệ, gắn thư mục cấu hình', () => {
  const src = macTraySource('/Users/o\'k "x"/.aivin');
  assert.ok(src.includes('var HOME = "/Users/o\'k \\"x\\"/.aivin";'));
  assert.doesNotThrow(() => new vm.Script(src));
  assert.match(src, /function run\(argv\)/, 'osascript gọi run(argv)');
});

test('Linux: Exec= bọc nháy theo Desktop Entry spec, tắt / bật nhận cả Hidden và X-GNOME-Autostart-enabled', () => {
  assert.equal(desktopExecArg('/home/a b/x.sh'), '"/home/a b/x.sh"');
  assert.equal(desktopExecArg('/home/$x"y'), '"/home/\\\\$x\\\\"y"');
  const entry = linuxDesktopEntry({ launcher: '/h/aivin-desktop.sh', icon: '/h/logo.png', lang: 'en', autostart: true });
  assert.match(entry, /^Exec="\/h\/aivin-desktop\.sh" --autostart$/m);
  assert.match(entry, /^Name=AIVIN Bot$/m);
  assert.equal(isAutostartEnabled(entry), true);
  assert.equal(isAutostartEnabled(entry.replace('Hidden=false', 'Hidden=true')), false);
  assert.equal(isAutostartEnabled(entry.replace('X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-enabled=false')), false);
  assert.equal(isAutostartEnabled(null), false);
  assert.doesNotMatch(linuxDesktopEntry({ launcher: '/h/a.sh' }), /Autostart-enabled/);
});

test('Linux: kịch bản mở bọc nháy đường dẫn; khay Python gắn thư mục cấu hình', () => {
  const sh = linuxLauncherScript({ runScript: "/home/o'k/.aivin/aivin-remote-run.sh", home: '/home/o\'k/.aivin' });
  assert.ok(sh.includes(`/bin/sh '/home/o'\\''k/.aivin/aivin-remote-run.sh'`));
  assert.ok(!sh.includes('@@'));
  assert.ok(linuxTraySource('/home/x/.aivin').includes('HOME = "/home/x/.aivin"'));
});

test('chữ menu theo hệ điều hành; launch.cfg mang khoá riêng; kịch bản chạy nhận thêm đối số (--code)', () => {
  assert.equal(trayStrings('vi', 'darwin').startup, 'Mở khi đăng nhập');
  assert.equal(trayStrings('en', 'linux').startup, 'Start at login');
  assert.equal(trayStrings('xx', 'win32').startup, TRAY_STRINGS.en.startup);
  const cfg = launchConfigText({ argv: ['/bin/sh', '/h/run.sh'], lang: 'en', platform: 'darwin', extra: { agent: '/h/a.plist' } });
  assert.ok(cfg.split('\r\n').includes('agent=/h/a.plist'));
  assert.ok(cfg.split('\r\n').includes('s.startup=Open at login'));
  assert.match(posixRunScript(['/x/aivin', 'remote', 'start'], { supervisor: 'tray' }), /^'\/x\/aivin' 'remote' 'start' "\$@"$/m);
});


const { packDesktopFrame, unpackDesktopFrame } = await import('../bin/lib/remote/desktop/desktopWebRtc.mjs');
const { DESKTOP_CAST_CSHARP } = await import('../bin/lib/remote/desktop/desktopCastSource.mjs');

test('packDesktopFrame + unpackDesktopFrame: đóng gói và giải mã khung hình nhị phân kèm toạ độ màn hình', () => {
  const rawJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0xFF, 0xD9]);
  const packed = packDesktopFrame({
    seq: 42,
    ts: 1730000000000,
    width: 1280,
    height: 720,
    screenWidth: 1920,
    screenHeight: 1080,
    screenX: 1920,
    screenY: 0,
    monitor: 1,
    screens: [{ index: 0, name: '\\\\.\\DISPLAY1' }, { index: 1, name: '\\\\.\\DISPLAY2' }],
    image: rawJpeg.toString('base64'),
  });
  const unpacked = unpackDesktopFrame(packed);
  assert.ok(unpacked);
  assert.equal(unpacked.meta.seq, 42);
  assert.equal(unpacked.meta.width, 1280);
  assert.equal(unpacked.meta.height, 720);
  assert.equal(unpacked.meta.screenWidth, 1920);
  assert.equal(unpacked.meta.screenHeight, 1080);
  assert.equal(unpacked.meta.screenX, 1920);
  assert.equal(unpacked.meta.screenY, 0);
  assert.equal(unpacked.meta.monitor, 1);
  assert.equal(unpacked.meta.screens.length, 2);
  assert.deepEqual(unpacked.jpeg, rawJpeg);
});

test('DESKTOP_CAST_CSHARP: chỉ dùng cú pháp C# 5 và hỗ trợ LockBits, modifiers, cuộn ngang', () => {
  assert.ok(!/\$"/.test(DESKTOP_CAST_CSHARP), 'không có chuỗi nội suy C# 6');
  assert.ok(!/\?\./.test(DESKTOP_CAST_CSHARP), 'không có ?. của C# 6');
  assert.ok(DESKTOP_CAST_CSHARP.includes('LockBits'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('ExtractModifiers'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('MOUSEEVENTF_HWHEEL'));
});

test('DESKTOP_CAST_CSHARP: có DXGI + đường lùi GDI, thu âm WASAPI Loopback, con trỏ gửi riêng, biên dịch được bằng C# 5', { skip: process.platform !== 'win32', timeout: 120_000 }, () => {
  assert.ok(DESKTOP_CAST_CSHARP.includes('class DxgiScreen'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('CaptureGdi'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('class CursorTracker'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('class LoopbackAudio'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('class ClipboardSync'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('IsSecureDesktop'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('Parallel.For'));
  assert.ok(DESKTOP_CAST_CSHARP.includes('WriteAudio'));
  assert.ok(!DESKTOP_CAST_CSHARP.includes('`'), 'không còn dấu backtick làm hỏng chuỗi nguồn');
  const tmp = path.join(os.tmpdir(), `aivin-cast-compile-${process.pid}.cs`);
  fs.writeFileSync(tmp, DESKTOP_CAST_CSHARP);
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Add-Type -Path '${tmp}' -ReferencedAssemblies 'UIAutomationClient','UIAutomationTypes','WindowsBase','System.Drawing','System.Windows.Forms','System.Web.Extensions','System.Core'; [AivinDesktopCast.LoopbackAudio]::SetEnabled($true); [AivinDesktopCast.LoopbackAudio]::Enabled`,
    ], { encoding: 'utf8' }).trim();
    assert.equal(out, 'True');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('LocalPointerGuard: người ở máy dời chuột thì thao tác chuột từ xa bị bỏ 1,5 s', { skip: process.platform !== 'win32', timeout: 120_000 }, () => {
  assert.ok(DESKTOP_CAST_CSHARP.includes('PlaceCursor(targetX, targetY)'));
  assert.ok(!/Native\.SetCursorPos\(targetX, targetY\)/.test(DESKTOP_CAST_CSHARP), 'mọi lần đặt con trỏ theo lệnh từ xa đều ghi lại vị trí');
  const tmp = path.join(os.tmpdir(), `aivin-cast-guard-${process.pid}.cs`);
  fs.writeFileSync(tmp, DESKTOP_CAST_CSHARP);
  try {
    const g = '[AivinDesktopCast.LocalPointerGuard]';
    const script = [
      `Add-Type -Path '${tmp}' -ReferencedAssemblies 'UIAutomationClient','UIAutomationTypes','WindowsBase','System.Drawing','System.Windows.Forms','System.Web.Extensions','System.Core'`,
      `$r = @()`,
      // Chưa từng đặt con trỏ: chưa biết vị trí "của phiên", không chặn.
      `$r += ${g}::LocalActive(500, 500, 0)`,
      `${g}::Placed(100, 100)`,
      // Con trỏ vẫn ở chỗ phiên đặt (lệch 2 px do làm tròn): không chặn.
      `$r += ${g}::LocalActive(102, 100, 100)`,
      // Người ở máy dời chuột: chặn, và còn chặn khi vẫn đứng yên trong 1,5 s.
      `$r += ${g}::LocalActive(400, 300, 200)`,
      `$r += ${g}::LocalActive(400, 300, 1600)`,
      // Hết 1,5 s kể từ lần dời cuối: thao tác từ xa chạy lại.
      `$r += ${g}::LocalActive(400, 300, 1701)`,
      `$r -join ','`,
    ].join('; ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();
    assert.equal(out, 'False,False,True,True,False');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('vẽ con trỏ vào khung tại chỗ: không chép nguyên khung, gửi xong trả đúng ảnh cũ', { skip: process.platform !== 'win32', timeout: 120_000 }, () => {
  assert.ok(!DESKTOP_CAST_CSHARP.includes('WithCursor('), 'không còn bản sao nguyên khung để vẽ con trỏ');
  assert.match(DESKTOP_CAST_CSHARP, /finally \{\s*if \(drawn\) CastScreen\.RestoreCursorPatch\(frame\);/);
  const tmp = path.join(os.tmpdir(), `aivin-cast-cursor-${process.pid}.cs`);
  fs.writeFileSync(tmp, DESKTOP_CAST_CSHARP);
  try {
    const script = [
      `Add-Type -Path '${tmp}' -ReferencedAssemblies 'UIAutomationClient','UIAutomationTypes','WindowsBase','System.Drawing','System.Windows.Forms','System.Web.Extensions','System.Core'`,
      `$bmp = New-Object System.Drawing.Bitmap(640, 360, [System.Drawing.Imaging.PixelFormat]::Format32bppRgb)`,
      `$g = [System.Drawing.Graphics]::FromImage($bmp); $g.Clear([System.Drawing.Color]::FromArgb(40, 120, 200)); $g.Dispose()`,
      `function Get-FrameHash($b) { $ms = New-Object IO.MemoryStream; $b.Save($ms, [Drawing.Imaging.ImageFormat]::Bmp); $h = [BitConverter]::ToString([Security.Cryptography.MD5]::Create().ComputeHash($ms.ToArray())); $ms.Dispose(); $h }`,
      `$before = Get-FrameHash $bmp`,
      `[void][AivinDesktopCast.CastScreen]::DrawCursorInPlace($bmp, (New-Object System.Drawing.Rectangle(0, 0, 640, 360)))`,
      `[AivinDesktopCast.CastScreen]::RestoreCursorPatch($bmp)`,
      `(Get-FrameHash $bmp) -eq $before`,
    ].join('; ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim().split(/\r?\n/).pop();
    assert.equal(out, 'True');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('dò ô nhập sau cú nhấp: dò lặp tới hạn chót, nhận ô theo UI Automation (17/11/2026)', { skip: process.platform !== 'win32', timeout: 120_000 }, () => {
  // Trước đây dò 2 lần trong 130 ms rồi chốt "không phải ô nhập" — ứng dụng nhận tiêu điểm chậm / Chromium lần hỏi đầu thì trượt.
  assert.match(DESKTOP_CAST_CSHARP, /editable \|\| waited\.ElapsedMilliseconds \+ FocusProbeStepMs > FocusProbeDeadlineMs/);
  assert.ok(DESKTOP_CAST_CSHARP.includes('TextPattern.IsReadOnlyAttribute'), 'ô contenteditable (Group) / Spinner / Terminal nhận theo vùng chữ sửa được');
  const tmp = path.join(os.tmpdir(), `aivin-cast-focus-${process.pid}.cs`);
  fs.writeFileSync(tmp, DESKTOP_CAST_CSHARP);
  try {
    // Cửa sổ thử là WPF (có sẵn trợ năng UI Automation đầy đủ), chạy ở tiến trình riêng: UI Automation hỏi cửa sổ cùng luồng thì
    // chỉ thấy Pane; ô WinForms (Win32 Edit) cũng chỉ hiện Pane — ứng dụng Win32 cổ điển nhận bằng caret hệ thống.
    const handles = path.join(os.tmpdir(), `aivin-cast-focus-${process.pid}.txt`);
    const host = [
      `Add-Type -AssemblyName PresentationFramework`,
      `$w = New-Object System.Windows.Window; $w.ShowInTaskbar = $false; $w.ShowActivated = $false; $w.WindowStartupLocation = 'Manual'; $w.Left = -3000; $w.Top = -3000; $w.Width = 300; $w.Height = 300`,
      `$sp = New-Object System.Windows.Controls.StackPanel; $w.Content = $sp`,
      `function Add($c, $id) { [System.Windows.Automation.AutomationProperties]::SetAutomationId($c, $id); [void]$sp.Children.Add($c) }`,
      `Add (New-Object System.Windows.Controls.TextBox) 'tb'`,
      `$ro = New-Object System.Windows.Controls.TextBox; $ro.IsReadOnly = $true; Add $ro 'ro'`,
      `Add (New-Object System.Windows.Controls.Button) 'bt'`,
      `$cb = New-Object System.Windows.Controls.ComboBox; [void]$cb.Items.Add('a'); Add $cb 'cb'`,
      `Add (New-Object System.Windows.Controls.RichTextBox) 'rt'`,
      `$rr = New-Object System.Windows.Controls.RichTextBox; $rr.IsReadOnly = $true; Add $rr 'rr'`,
      `$w.Add_ContentRendered({ (New-Object System.Windows.Interop.WindowInteropHelper($w)).Handle.ToInt64() | Set-Content -LiteralPath '${handles}' })`,
      `$t = New-Object System.Windows.Threading.DispatcherTimer; $t.Interval = [TimeSpan]::FromSeconds(60); $t.Add_Tick({ $w.Close() }); $t.Start()`,
      `[void]$w.ShowDialog()`,
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', host], { stdio: 'ignore' });
    const script = [
      `Add-Type -Path '${tmp}' -ReferencedAssemblies 'UIAutomationClient','UIAutomationTypes','WindowsBase','System.Drawing','System.Windows.Forms','System.Web.Extensions','System.Core'`,
      `$deadline = (Get-Date).AddSeconds(45); while (-not (Test-Path -LiteralPath '${handles}') -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }`,
      `Start-Sleep -Milliseconds 300`,
      `$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][long](Get-Content -LiteralPath '${handles}'))`,
      `$r = 'tb','ro','bt','cb','rt','rr' | ForEach-Object { $c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $_); [AivinDesktopCast.CastHost]::IsTextInput($root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $c)) }`,
      `$r -join ','`,
    ].join('; ');
    let out;
    try {
      out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();
    } finally {
      child.kill();
      fs.rmSync(handles, { force: true });
    }
    // Ô chữ: có; ô chỉ đọc: không; nút: không; hộp chọn: không (trước đây bị nhận nhầm là ô nhập); ô soạn thảo (Document,
    // không có ValuePattern): có; ô soạn thảo chỉ đọc: không.
    assert.equal(out, 'True,False,False,False,True,False');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});
