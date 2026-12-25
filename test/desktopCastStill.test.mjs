import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DESKTOP_CAST_CSHARP, DESKTOP_CAST_PS1 } from '../bin/lib/remote/desktop/desktopCastSource.mjs';

const powershell = (args, env) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
  env: { ...process.env, ...env },
  encoding: 'utf8',
  windowsHide: true,
});

// Hai chỗ đổi nhỏ ở hai góc: con trỏ soạn thảo 2x18 và vòng xoay 32x32.
const COMPARE = `
Add-Type -AssemblyName System.Drawing
Add-Type -Path $env:AIVIN_CAST_DLL
$frame = New-Object System.Drawing.Bitmap(1920, 1080, [System.Drawing.Imaging.PixelFormat]::Format32bppRgb)
$g = [System.Drawing.Graphics]::FromImage($frame)
$g.Clear([System.Drawing.Color]::White)
$ref = New-Object AivinDesktopCast.StillRef
$ref.Take($frame)
$same = $ref.Dirty($frame).Count
$g.FillRectangle([System.Drawing.Brushes]::Black, 300, 200, 2, 18)
$g.FillRectangle([System.Drawing.Brushes]::Black, 1800, 1000, 32, 32)
$areas = @($ref.Dirty($frame) | ForEach-Object { @($_.X, $_.Y, $_.Width, $_.Height) -join ',' })
$ref.Refresh($frame, $ref.Dirty($frame))
@{ same = $same; areas = $areas; after = $ref.Dirty($frame).Count } | ConvertTo-Json -Compress
`;

test('ảnh nét: hai chỗ đổi xa nhau là hai vùng nhỏ, không gộp thành một vùng lớn', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-cast-still-'));
  try {
    const env = { AIVIN_CAST_SRC: path.join(dir, 'host.cs'), AIVIN_CAST_DLL: path.join(dir, 'host.dll'), AIVIN_CAST_COMPILE_ONLY: '1' };
    fs.writeFileSync(env.AIVIN_CAST_SRC, DESKTOP_CAST_CSHARP, 'utf8');
    fs.writeFileSync(path.join(dir, 'compile.ps1'), DESKTOP_CAST_PS1, 'utf8');
    fs.writeFileSync(path.join(dir, 'compare.ps1'), COMPARE, 'utf8');
    powershell(['-File', path.join(dir, 'compile.ps1')], env);
    const result = JSON.parse(powershell(['-File', path.join(dir, 'compare.ps1')], env).trim());
    // Cột làm tròn theo ô 16 điểm ảnh, dòng giữ nguyên.
    assert.deepEqual(result, { same: 0, areas: ['288,200,16,18', '1792,1000,48,32'], after: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
