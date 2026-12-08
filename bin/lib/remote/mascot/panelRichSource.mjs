/**
 * Markdown + rich component trong khung File Explorer — mã PowerShell chèn vào EXPLORER_PANEL_PS1 ngay sau ASK_BLOCKS_PS1 (bảng, thẻ, ảnh,
 * biểu đồ, sơ đồ dùng chung với ô hỏi của linh vật); ở đây thêm những thứ khối đó cần và phần dựng chữ markdown đã tách sẵn (markdown.mjs).
 * Giữ toàn ASCII (xem hostSource.mjs).
 */
export const PANEL_RICH_PS1 = String.raw`
# ---- Markdown and rich blocks in the panel (panelRichSource.mjs) ----
function Dbg($text) { if ($env:AIVIN_MASCOT_DEBUG) { [Console]::Error.WriteLine("panel: $text") } }
function SetText($el, $text) { $el.Text = [string]$text }
function OpenWebUrl($u) {
  $uri = $null
  if ([Uri]::TryCreate([string]$u, [UriKind]::Absolute, [ref]$uri) -and @('http', 'https', 'mailto', 'tel', 'sms') -contains $uri.Scheme) {
    try { [void][Diagnostics.Process]::Start($uri.AbsoluteUri) } catch { }
  }
}
function LinkCard($text, $url) { LinkButton $text $url }
# The shared blocks ask the mascot window for its button style.
$w = New-Object PSObject
$w | Add-Member -MemberType ScriptMethod -Name FindResource -Value { param($key) $root.FindResource([Windows.Controls.Button]) }

# Table and card text can be highlighted and copied, and is shown whole (the small ask box cuts long cells).
function CopyableText($t) {
  $x = New-Object Windows.Controls.TextBox; $x.Text = $t.Text; $x.IsReadOnly = $true
  foreach ($p in 'TextWrapping', 'TextAlignment', 'FontSize', 'FontWeight', 'FontStyle', 'Foreground', 'Margin') { $x.$p = $t.$p }
  $x
}
function MakeCopyable($el) {
  if ($el -is [Windows.Controls.Border]) {
    if ($el.Child -is [Windows.Controls.TextBlock]) { $el.Child = CopyableText $el.Child } elseif ($el.Child) { MakeCopyable $el.Child }
  } elseif ($el -is [Windows.Controls.Panel]) {
    for ($i = 0; $i -lt $el.Children.Count; $i++) {
      $c = $el.Children[$i]
      if ($c -is [Windows.Controls.TextBlock]) { $el.Children.RemoveAt($i); $el.Children.Insert($i, (CopyableText $c)) } else { MakeCopyable $c }
    }
  }
}

# Tables and cards follow the panel width. Pictures and charts are laid out 288 wide: scaled with the panel, up to twice that.
function PanelBlocks($box, $blocks) {
  foreach ($b in @(@($blocks) | Where-Object { $_ })) {
    $el = $null
    try {
      $el = switch ([string]$b.type) {
        'table' { BlockTable $b } 'cards' { BlockCards $b } 'image' { BlockImage $b } 'diagram' { BlockImage $b 320 } 'chart' { BlockChart $b }
        'webview' { BlockActionCard $b } 'link_card' { BlockActionCard $b } 'sources' { BlockSources $b } default { $null }
      }
    } catch { Dbg "block: $($_.Exception.Message)" }
    if (-not $el) { continue }
    if (@('table', 'cards') -contains [string]$b.type) { try { MakeCopyable $el } catch { Dbg "copyable: $($_.Exception.Message)" } }
    if (@('table', 'cards', 'sources') -contains [string]$b.type) { $el.Margin = '0,6,0,0'; [void]$box.Children.Add($el); continue }
    $el.Width = 288
    # Chart labels are measured for Segoe UI; the wider web font would cut the axis numbers.
    if ([string]$b.type -eq 'chart') { [Windows.Documents.TextElement]::SetFontFamily($el, (New-Object Windows.Media.FontFamily 'Segoe UI')) }
    $fit = New-Object Windows.Controls.Viewbox; $fit.HorizontalAlignment = 'Left'; $fit.MaxWidth = 576; $fit.Margin = '0,6,0,0'; $fit.Child = $el
    [void]$box.Children.Add($fit)
  }
}

function MdInlines($target, $runs) {
  foreach ($r in @($runs)) {
    if (-not $r) { continue }
    $run = New-Object Windows.Documents.Run ([string]$r.t)
    if ($r.b) { $run.FontWeight = 'Bold' }
    if ($r.i) { $run.FontStyle = 'Italic' }
    if ($r.s) { $run.TextDecorations = [Windows.TextDecorations]::Strikethrough }
    if ($r.c) { $run.FontFamily = New-Object Windows.Media.FontFamily 'Consolas'; $run.Background = Brush '#F2F3F5' }
    if ($r.url) {
      $link = New-Object Windows.Documents.Hyperlink $run
      $link.Tag = [string]$r.url; $link.ToolTip = [string]$r.url; $link.Cursor = [Windows.Input.Cursors]::Hand
      # Inside an editable control a hyperlink ignores plain clicks: handle the press itself.
      $link.Add_PreviewMouseLeftButtonDown({ param($s, $e) OpenWebUrl $s.Tag; $e.Handled = $true })
      [void]$target.Inlines.Add($link)
    } else { [void]$target.Inlines.Add($run) }
  }
}
function MdPara($runs, $margin) {
  $p = New-Object Windows.Documents.Paragraph; $p.Margin = $margin; MdInlines $p $runs; $p
}
function MdTable($rows) {
  $table = New-Object Windows.Documents.Table; $table.CellSpacing = 0; $table.Margin = '0,2,0,8'; $table.FontSize = 12
  $group = New-Object Windows.Documents.TableRowGroup; [void]$table.RowGroups.Add($group)
  $first = $true
  foreach ($row in @($rows)) {
    $tr = New-Object Windows.Documents.TableRow
    foreach ($cell in @($row)) {
      $td = New-Object Windows.Documents.TableCell (MdPara $cell.runs '0')
      $td.Padding = '5,3'; $td.BorderBrush = Brush '#E5E6EB'; $td.BorderThickness = '0,0,0,1'
      if ($first) { $td.FontWeight = 'SemiBold'; $td.Background = Brush '#F7F8FA' }
      [void]$tr.Cells.Add($td)
    }
    [void]$group.Rows.Add($tr); $first = $false
  }
  $table
}
function MdBlock($part) {
  switch ([string]$part.k) {
    'h' { $p = MdPara $part.runs '0,4,0,6'; $p.FontWeight = 'Bold'; $p.FontSize = $(if ([int]$part.level -le 1) { 17 } elseif ([int]$part.level -eq 2) { 15.5 } else { 14 }); $p }
    'li' {
      $p = MdPara $part.runs ([string](16 + 16 * [int]$part.depth) + ',0,0,3'); $p.TextIndent = -14
      $mark = New-Object Windows.Documents.Run (([string]$part.mark) + ' ')
      if ($p.Inlines.FirstInline) { $p.Inlines.InsertBefore($p.Inlines.FirstInline, $mark) } else { [void]$p.Inlines.Add($mark) }
      $p
    }
    'quote' { $p = MdPara $part.runs '0,0,0,6'; $p.Padding = '8,0,0,0'; $p.BorderBrush = Brush '#C9CDD4'; $p.BorderThickness = '3,0,0,0'; $p.Foreground = Brush '#4E5969'; $p }
    'code' {
      $p = New-Object Windows.Documents.Paragraph (New-Object Windows.Documents.Run ([string]$part.text))
      $p.Margin = '0,2,0,8'; $p.Padding = '8,6'; $p.Background = Brush '#F2F3F5'; $p.FontFamily = New-Object Windows.Media.FontFamily 'Consolas'; $p.FontSize = 12; $p
    }
    'hr' { $p = New-Object Windows.Documents.Paragraph; $p.Margin = '0,4,0,8'; $p.FontSize = 1; $p.BorderBrush = Brush '#E5E6EB'; $p.BorderThickness = '0,0,0,1'; $p }
    'table' { MdTable $part.rows }
    default { MdPara $part.runs '0,0,0,6' }
  }
}
# Read-only rich text: the answer stays selectable and copyable.
function MdView($parts) {
  $doc = New-Object Windows.Documents.FlowDocument; $doc.PagePadding = New-Object Windows.Thickness 0
  foreach ($part in @($parts)) { if ($part) { [void]$doc.Blocks.Add((MdBlock $part)) } }
  $last = $doc.Blocks.LastBlock
  if ($last) { $last.Margin = New-Object Windows.Thickness $last.Margin.Left, 0, 0, 0 }
  $view = New-Object Windows.Controls.RichTextBox; $view.IsReadOnly = $true; $view.IsDocumentEnabled = $true
  $view.BorderThickness = '0'; $view.Background = [Windows.Media.Brushes]::Transparent; $view.Padding = '0'; $view.FontSize = 14
  $view.Foreground = $root.GetValue([Windows.Documents.TextElement]::ForegroundProperty)
  $doc.FontFamily = [Windows.Documents.TextElement]::GetFontFamily($root); $doc.FontSize = 14
  $view.Document = $doc
  $view
}
function ScrollToBox($box) {
  $sv = E 'Scroll'; $sv.UpdateLayout()
  if ($box.ActualHeight -le $sv.ViewportHeight) { $sv.ScrollToEnd(); return }
  $at = $box.TranslatePoint((New-Object Windows.Point 0, 0), (E 'Chat'))
  $sv.ScrollToVerticalOffset([Math]::Max(0, $at.Y - 2))
}
# Text boxes inside the chat would swallow the mouse wheel.
(E 'Scroll').Add_PreviewMouseWheel({ param($s, $e) $s.ScrollToVerticalOffset($s.VerticalOffset - $e.Delta / 2); $e.Handled = $true })
# ---- end markdown ----
`;
