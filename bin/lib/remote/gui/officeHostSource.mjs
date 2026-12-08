/**
 * Đầu nối Office qua COM (28/10/2026) — cùng tiến trình host với tầng giao diện (windowsHostSource.mjs), op `office`. Người dùng không cấu
 * hình gì: máy có Excel / Word / Outlook (ProgID trong registry) thì CLI tự bật công cụ `office.*`.
 *
 * Tệp người dùng ĐANG MỞ trong Excel / Word → thao tác thẳng trên bản đó (người dùng thấy ngay, chỉ lưu khi được yêu cầu). Tệp chưa mở →
 * mở bằng một bản Excel / Word ẨN riêng (chạy nền, không hiện cửa sổ), lưu rồi đóng. Gọi COM bằng reflection (C# 5, không cần interop).
 * Không có `using` — ghép sau phần chính, dùng chung các `using` ở đầu tệp.
 */
export const OFFICE_CSHARP = String.raw`
namespace AivinGui {
  public static class Office {
    const int MAX_CELLS = 5000;
    const int MAX_TEXT = 200000;
    const int MAX_MATCHES = 2000;
    const int WD_COLLAPSE_END = 0;
    const int WD_WITHIN_TABLE = 12;
    const int WD_BODY_OUTLINE = 10;
    const int WD_STYLE_NORMAL = -1;
    const double POINTS_PER_CM = 28.3465;

    class Opened { public object App; public object Doc; public bool Own; public int Pid; }

    // ── bản Excel / Word ẩn do host tạo: ghi PID để dọn khi host bị giết giữa chừng (02/11/2026) ─────────────────────────────
    // Host bị kill giữa OpenWorkbook → bản ẩn (Visible=false) sống mãi, giữ khoá tệp. Mỗi bản ẩn host tạo ghi một dòng
    // "pid|tên tiến trình|giờ khởi động (UTC ticks)" vào tệp AIVIN_GUI_ORPHANS; đóng xong thì xoá dòng. Lần host khởi động sau dọn dòng còn
    // lại — CHỈ giết khi đúng PID + đúng tên + đúng giờ khởi động (PID không bị tái dùng) và tiến trình không có cửa sổ hiển thị nào (người
    // dùng không đang dùng nó).
    static readonly object OrphanLock = new object();

    static string OrphanFile() { var p = Environment.GetEnvironmentVariable("AIVIN_GUI_ORPHANS"); return string.IsNullOrEmpty(p) ? null : p; }

    static HashSet<int> PidsOf(string name) {
      var s = new HashSet<int>();
      foreach (var p in Process.GetProcessesByName(name)) { s.Add(p.Id); p.Dispose(); }
      return s;
    }

    static long StartTicks(Process p) { return p.StartTime.ToUniversalTime().Ticks; }

    static bool HasVisibleWindow(int pid) {
      bool found = false;
      Native.EnumWindows(delegate (IntPtr h, IntPtr l) {
        uint wp; Native.GetWindowThreadProcessId(h, out wp);
        if ((int)wp == pid && Native.IsWindowVisible(h)) { found = true; return false; }
        return true;
      }, IntPtr.Zero);
      return found;
    }

    /** PID của bản vừa tạo: Excel theo Hwnd của ứng dụng; không được thì tiến trình mới xuất hiện (đúng một) so với trước khi tạo. */
    static int TrackOwn(string procName, HashSet<int> before, object app) {
      int pid = 0;
      if (procName == "EXCEL") {
        try { uint p; Native.GetWindowThreadProcessId(new IntPtr(Convert.ToInt64(Get(app, "Hwnd"))), out p); pid = (int)p; } catch { }
      }
      if (pid == 0) {
        var now = PidsOf(procName);
        now.ExceptWith(before);
        if (now.Count == 1) foreach (int p in now) pid = p;
      }
      string file = OrphanFile();
      if (pid == 0 || file == null) return pid;
      try {
        long start;
        using (var pr = Process.GetProcessById(pid)) start = StartTicks(pr);
        lock (OrphanLock) { File.AppendAllText(file, pid + "|" + procName + "|" + start + Environment.NewLine); }
      } catch { }
      return pid;
    }

    static void UntrackOwn(int pid) {
      string file = OrphanFile();
      if (pid == 0 || file == null) return;
      try {
        lock (OrphanLock) {
          if (!File.Exists(file)) return;
          var keep = new List<string>();
          foreach (var line in File.ReadAllLines(file)) if (line.Length > 0 && !line.StartsWith(pid + "|")) keep.Add(line);
          if (keep.Count == 0) File.Delete(file); else File.WriteAllLines(file, keep.ToArray());
        }
      } catch { }
    }

    /** Lúc host khởi động: dọn bản ẩn mồ côi của host trước (xem trên). Trả số tiến trình đã dọn. */
    public static int CleanupOrphans() {
      string file = OrphanFile();
      if (file == null || !File.Exists(file)) return 0;
      int killed = 0;
      lock (OrphanLock) {
        foreach (var line in File.ReadAllLines(file)) {
          var parts = line.Split('|');
          int pid; long start;
          if (parts.Length != 3 || !int.TryParse(parts[0], out pid) || !long.TryParse(parts[2], out start)) continue;
          string name = parts[1];
          if (name != "EXCEL" && name != "WINWORD") continue;
          try {
            using (var pr = Process.GetProcessById(pid)) {
              if (!string.Equals(pr.ProcessName, name, StringComparison.OrdinalIgnoreCase) || StartTicks(pr) != start) continue;
              if (HasVisibleWindow(pid)) continue;
              pr.Kill();
              killed++;
            }
          } catch { /* đã thoát / không đủ quyền */ }
        }
        try { File.Delete(file); } catch { }
      }
      return killed;
    }

    /** Quit bản ẩn do host tạo; Quit được thì bỏ khỏi danh sách mồ côi (Quit hỏng → giữ để lần khởi động sau dọn). */
    static void QuitOwn(Opened o, bool word) {
      bool quit = false;
      try { if (word) Call(o.App, "Quit", 0); else Call(o.App, "Quit"); quit = true; } catch { }
      Release(o.App);
      if (quit) UntrackOwn(o.Pid);
    }

    // ── chống chèn công thức (formula injection) ──────────────────────────────────────────────────────────────
    /** Chữ bắt đầu bằng = + - @ (hoặc tab / CR) mà KHÔNG cho phép công thức → ghi thành chữ (tiền tố '), Excel không hiểu là công thức. */
    static object SafeCellValue(object v, bool formula) {
      object j = JsonValue(v);
      string s = j as string;
      if (formula || string.IsNullOrEmpty(s)) return j;
      // Số viết dạng chuỗi ("-5", "+3.5", "-1500000") vẫn để Excel đổi thành số như trước — chỉ chặn khi sau dấu là chữ / hàm / ô.
      if (IsPlainNumber(s)) return j;
      char c = s[0];
      if (c == '=' || c == '+' || c == '-' || c == '@' || c == '\t' || c == '\r') return "'" + s;
      return j;
    }

    /** [+-]chữ số, dấu phân cách (. hoặc ,) nằm giữa hai chữ số, có thể thêm số mũ e±n hoặc % — "-1,500,000", "-1.234,5", "-5%", "-1e5". Có khoảng trắng ("+84 912…") vẫn là chữ. */
    static bool IsPlainNumber(string s) {
      int i = (s[0] == '+' || s[0] == '-') ? 1 : 0, end = s.Length, digits = 0;
      if (end > i && s[end - 1] == '%') end--;
      if (i >= end) return false;
      for (; i < end; i++) {
        char ch = s[i];
        if (ch >= '0' && ch <= '9') { digits++; continue; }
        bool digitAround = digits > 0 && i + 1 < end && s[i - 1] >= '0' && s[i - 1] <= '9' && s[i + 1] >= '0' && s[i + 1] <= '9';
        if ((ch == '.' || ch == ',') && digitAround) continue;
        if ((ch == 'e' || ch == 'E') && digits > 0) {
          int k = i + 1;
          if (k < end && (s[k] == '+' || s[k] == '-')) k++;
          if (k >= end) return false;
          for (; k < end; k++) if (s[k] < '0' || s[k] > '9') return false;
          return true;
        }
        return false;
      }
      return digits > 0;
    }

    /** Sổ / tài liệu người dùng mở sẵn đang có chỉnh sửa chưa lưu (đọc TRƯỚC khi AI ghi). Không đọc được → coi là có (không lưu). */
    static bool UserHasUnsavedEdits(Opened o, string path) {
      if (o.Own) return false;
      bool saved;
      try { saved = Convert.ToBoolean(Get(o.Doc, "Saved")); } catch { return true; }
      if (saved) { AiDirty.Remove(path); return false; }
      return !AiDirty.Contains(path);
    }

    /** Tệp người dùng mở sẵn mà AI đã ghi nhưng chưa lưu: Saved=false lần sau là do chính AI, không phải chỉnh dở của người dùng. */
    static readonly HashSet<string> AiDirty = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    /**
     * Sổ / tài liệu người dùng ĐANG MỞ (không do AI mở): mặc định KHÔNG lưu, chỉ lưu khi save=true — và kể cả save=true cũng không lưu nếu người
     * dùng đang có chỉnh sửa dở (lưu lúc đó = lưu luôn phần dở của họ, 02/11/2026).
     */
    static bool ShouldSave(Opened o, Dictionary<string, object> a, bool userDirty) {
      return o.Own ? B(a, "save", true) : B(a, "force_save", false) || (!userDirty && B(a, "save", false));
    }

    static void AddSaveState(Dictionary<string, object> res, Opened o, bool save, string app, bool userDirty, string path) {
      res["saved"] = save;
      if (!o.Own) { if (save) AiDirty.Remove(path); else AiDirty.Add(path); }
      if (!o.Own && !save) {
        res["unsaved"] = true;
        if (userDirty) {
          res["user_had_unsaved_edits"] = true;
          res["hint"] = "The file the user has open in " + app + " already had unsaved changes (the user's own edits, or recalculated formulas), so it was NOT saved (saving would save those too) - ask the user to review and save it themselves, or call again with force_save: true only after the user confirms";
        } else {
          res["hint"] = "The change is in the file the user has open in " + app + " but NOT saved (saving would also save the user's own unsaved edits) - tell the user to review and save, or call again with save: true only if the user asked to save";
        }
      }
    }

    static string S(Dictionary<string, object> d, string k) { object v; return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : null; }
    static bool B(Dictionary<string, object> d, string k, bool def) { object v; try { return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToBoolean(v) : def; } catch { return def; } }
    static int I(Dictionary<string, object> d, string k, int def) { object v; try { return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToInt32(v) : def; } catch { return def; } }

    // Ứng dụng bận (đang sửa ô, hộp thoại, đang khởi động): COM từ luồng MTA không tự thử lại → thử lại tới BUSY_RETRY_MS (29/10/2026).
    const uint RPC_E_CALL_REJECTED = 0x80010001;
    const uint RPC_E_SERVERCALL_RETRYLATER = 0x8001010A;
    const int BUSY_RETRY_MS = 2000;
    const int BUSY_RETRY_STEP_MS = 200;

    static bool IsBusy(Exception e) {
      var com = (e is TargetInvocationException && e.InnerException != null ? e.InnerException : e) as COMException;
      return com != null && ((uint)com.ErrorCode == RPC_E_CALL_REJECTED || (uint)com.ErrorCode == RPC_E_SERVERCALL_RETRYLATER);
    }

    static object Inv(object o, string n, BindingFlags f, object[] a) {
      for (int waited = 0; ; waited += BUSY_RETRY_STEP_MS) {
        try { return o.GetType().InvokeMember(n, f, null, o, a); }
        catch (Exception e) {
          if (IsBusy(e) && waited < BUSY_RETRY_MS) { Thread.Sleep(BUSY_RETRY_STEP_MS); continue; }
          if (IsBusy(e)) throw new GuiError("OFFICE_BUSY", n + ": the app is busy (a cell is being edited or a dialog is open)");
          if (e is TargetInvocationException) throw new GuiError("OFFICE_FAILED", n + ": " + (e.InnerException != null ? e.InnerException.Message : e.Message));
          if (e is COMException) throw new GuiError("OFFICE_FAILED", n + ": " + e.Message);
          throw;
        }
      }
    }

    /** Tệp đang mở ở bản Excel / Word khác (bận) nên bản ẩn chỉ mở được dạng chỉ đọc → báo rõ thay vì để bước lưu hỏng khó hiểu. */
    static void RequireWritable(object doc, bool readOnly, string path, bool word) {
      if (readOnly) return;
      bool ro = false;
      try { ro = Convert.ToBoolean(Get(doc, "ReadOnly")); } catch (GuiError) { }
      if (!ro) return;
      try { if (word) Call(doc, "Close", 0); else Call(doc, "Close", false); } catch (GuiError) { }
      throw new GuiError("OFFICE_BUSY", "File is open in another Excel / Word window that is busy or locked: " + path + " - ask the user to finish editing there (press Enter or Esc, close dialogs) or close the file, then try again");
    }
    static object Get(object o, string n, params object[] a) { return Inv(o, n, BindingFlags.GetProperty | BindingFlags.InvokeMethod, a); }
    static void Set(object o, string n, object v) { Inv(o, n, BindingFlags.SetProperty, new object[] { v }); }
    static object Call(object o, string n, params object[] a) { return Inv(o, n, BindingFlags.InvokeMethod, a); }
    static void Release(object o) { try { if (o != null && Marshal.IsComObject(o)) Marshal.ReleaseComObject(o); } catch { } }
    static object Running(string progId) { try { return Marshal.GetActiveObject(progId); } catch { return null; } }

    static object Create(string progId) {
      Type t = Type.GetTypeFromProgID(progId);
      if (t == null) throw new GuiError("OFFICE_NOT_INSTALLED", progId + " is not installed on this computer");
      try { return Activator.CreateInstance(t); }
      catch (COMException e) {
        // 0x80080005: ứng dụng đang chạy ở mức quyền khác (mở bằng "Run as administrator") hoặc bản mới không còn COM (Outlook mới) — chạy
        // thật 28/10/2026 trên máy có cả Outlook cổ điển đang mở lẫn Outlook mới.
        if ((uint)e.ErrorCode == 0x80080005) throw new GuiError("OFFICE_UNAVAILABLE", progId + " is running with different permissions (e.g. opened as administrator) or is the new app without automation - ask the user to reopen it normally, or use the GUI");
        throw new GuiError("OFFICE_UNAVAILABLE", progId + " could not start: " + e.Message);
      }
    }

    public static object Run(Dictionary<string, object> a) {
      string op = S(a, "op") ?? "";
      switch (op) {
        case "excel.read": return ExcelRead(a);
        case "excel.write": return ExcelWrite(a);
        case "word.read": return WordRead(a);
        case "word.edit": return WordEdit(a);
        case "outlook.list": return OutlookList(a);
        case "outlook.compose": return OutlookCompose(a);
        default: throw new GuiError("INVALID_ARGS", "Unknown office op: " + op);
      }
    }

    // ── Excel ──────────────────────────────────────────────────────────────────────────────────

    /** Sổ đang mở trong Excel của người dùng (so FullName) → dùng luôn; không thì mở bằng Excel ẩn riêng. */
    static Opened OpenWorkbook(string path, bool create, bool readOnly) {
      object app = Running("Excel.Application");
      if (app != null) {
        // Bản đang chạy không trả lời (treo / bận, RPC_E_SERVERCALL_RETRYLATER) → bỏ qua, mở bản ẩn riêng (29/10/2026: một Excel treo
        // trên máy làm mọi lời gọi office.excel.* hỏng, Planner thử lại 12 lượt).
        try {
          object books = Get(app, "Workbooks");
          int n = Convert.ToInt32(Get(books, "Count"));
          for (int i = 1; i <= n; i++) {
            object b = Get(books, "Item", i);
            if (string.Equals(Convert.ToString(Get(b, "FullName")), path, StringComparison.OrdinalIgnoreCase)) { Release(books); return new Opened { App = app, Doc = b, Own = false }; }
            Release(b);
          }
          Release(books);
        } catch (GuiError) { }
        Release(app);
      }
      var before = PidsOf("EXCEL");
      object own = Create("Excel.Application");
      var opened = new Opened { App = own, Own = true };
      opened.Pid = TrackOwn("EXCEL", before, own);
      try {
        Set(own, "Visible", false);
        Set(own, "DisplayAlerts", false);
        object wbs = Get(own, "Workbooks");
        object book;
        if (File.Exists(path)) book = Call(wbs, "Open", path, 0, readOnly);
        else if (create) { book = Call(wbs, "Add"); Call(book, "SaveAs", path); }
        else throw new GuiError("NOT_FOUND", "File not found: " + path);
        Release(wbs);
        RequireWritable(book, readOnly, path, false);
        opened.Doc = book;
        return opened;
      } catch { QuitOwn(opened, false); throw; }
    }

    static void CloseWorkbook(Opened o, bool save) {
      try {
        if (save) Call(o.Doc, "Save");
        if (o.Own) Call(o.Doc, "Close", false);
      } finally {
        Release(o.Doc);
        if (o.Own) QuitOwn(o, false); else Release(o.App);
      }
    }

    static object SheetOf(object book, string name) {
      if (!string.IsNullOrEmpty(name)) {
        object sheets = Get(book, "Worksheets");
        try { return Get(sheets, "Item", name); } catch (GuiError) { throw new GuiError("NOT_FOUND", "No sheet named: " + name); } finally { Release(sheets); }
      }
      return Get(book, "ActiveSheet");
    }

    static List<object> SheetNames(object book) {
      var names = new List<object>();
      object sheets = Get(book, "Worksheets");
      int n = Convert.ToInt32(Get(sheets, "Count"));
      for (int i = 1; i <= n; i++) { object s = Get(sheets, "Item", i); names.Add(Convert.ToString(Get(s, "Name"))); Release(s); }
      Release(sheets);
      return names;
    }

    static object Cell(object v) {
      if (v == null) return null;
      if (v is double || v is string || v is bool) return v;
      return Convert.ToString(v);
    }

    /** Value2 của vùng → mảng hàng (cắt ở MAX_CELLS ô). */
    static List<object> Rows(object value, out bool truncated) {
      truncated = false;
      var rows = new List<object>();
      var arr = value as object[,];
      if (arr == null) { rows.Add(new List<object> { Cell(value) }); return rows; }
      int cells = 0;
      for (int r = arr.GetLowerBound(0); r <= arr.GetUpperBound(0); r++) {
        var row = new List<object>();
        for (int c = arr.GetLowerBound(1); c <= arr.GetUpperBound(1); c++) {
          if (++cells > MAX_CELLS) { truncated = true; break; }
          row.Add(Cell(arr[r, c]));
        }
        rows.Add(row);
        if (truncated) break;
      }
      return rows;
    }

    static object ExcelRead(Dictionary<string, object> a) {
      Opened o = OpenWorkbook(S(a, "path"), false, true);
      try {
        object ws = SheetOf(o.Doc, S(a, "sheet"));
        string range = S(a, "range");
        object rng = string.IsNullOrEmpty(range) ? Get(ws, "UsedRange") : Get(ws, "Range", range);
        bool truncated;
        var res = new Dictionary<string, object> {
          { "path", S(a, "path") }, { "sheet", Convert.ToString(Get(ws, "Name")) }, { "sheets", SheetNames(o.Doc) },
          { "range", Convert.ToString(Get(rng, "Address", false, false)) }, { "rows", Rows(Get(rng, "Value2"), out truncated) },
          { "open_in_user_excel", !o.Own },
        };
        if (B(a, "formulas", false)) { bool t2; res["formulas"] = Rows(Get(rng, "Formula"), out t2); }
        if (truncated) res["truncated"] = true;
        Release(rng); Release(ws);
        return res;
      } finally { CloseWorkbook(o, false); }
    }

    static object JsonValue(object v) {
      if (v is decimal) return Convert.ToDouble(v);
      if (v is int || v is long) return Convert.ToDouble(v);
      return v;
    }

    /** Chữ "=..." chỉ thành công thức khi formula=true (người dùng / Planner cho phép tường minh); không thì ghi nguyên chữ. */
    static void WriteCell(object ws, string addr, object v, bool formula) {
      object r = Get(ws, "Range", addr);
      string s = v as string;
      if (formula && s != null && s.StartsWith("=")) Set(r, "Formula", s); else Set(r, "Value2", SafeCellValue(v, formula));
      Release(r);
    }

    /**
     * cells {"B2": giá trị} và / hoặc range + values (mảng hàng). Đọc lại ô vừa ghi làm bằng chứng. Công thức chỉ khi formula=true. Sổ người
     * dùng đang mở: không lưu trừ khi save=true (trả unsaved).
     */
    static object ExcelWrite(Dictionary<string, object> a) {
      string path = S(a, "path");
      bool createdNow = B(a, "create", false) && !File.Exists(path);
      Opened o = OpenWorkbook(path, B(a, "create", false), false);
      bool userDirty = UserHasUnsavedEdits(o, path);
      bool save = ShouldSave(o, a, userDirty);
      bool formula = B(a, "formula", false);
      bool ok = false;
      try {
        object ws = SheetOf(o.Doc, S(a, "sheet"));
        var written = new Dictionary<string, object>();
        var cells = a.ContainsKey("cells") ? a["cells"] as Dictionary<string, object> : null;
        if (cells != null) {
          foreach (var kv in cells) {
            WriteCell(ws, kv.Key, kv.Value, formula);
            object r = Get(ws, "Range", kv.Key);
            written[kv.Key] = Cell(Get(r, "Text"));
            Release(r);
          }
        }
        var values = a.ContainsKey("values") ? a["values"] as object[] : null;
        string range = S(a, "range");
        if (values != null && !string.IsNullOrEmpty(range)) {
          int rowsN = values.Length, colsN = 0;
          foreach (var row in values) { var arr = row as object[]; if (arr != null && arr.Length > colsN) colsN = arr.Length; }
          if (rowsN * colsN > MAX_CELLS) throw new GuiError("INVALID_ARGS", "Too many cells in one write (max " + MAX_CELLS + ")");
          object start = Get(ws, "Range", range);
          object target = Get(start, "Resize", rowsN, Math.Max(1, colsN));
          var data = new object[rowsN, Math.Max(1, colsN)];
          for (int r = 0; r < rowsN; r++) {
            var arr = values[r] as object[];
            for (int c = 0; arr != null && c < arr.Length; c++) data[r, c] = SafeCellValue(arr[c], formula);
          }
          Set(target, "Value2", data);
          written[Convert.ToString(Get(target, "Address", false, false))] = rowsN + "x" + colsN;
          Release(target); Release(start);
        }
        if (written.Count == 0) throw new GuiError("INVALID_ARGS", "Give cells {\"B2\": value} or range + values");
        Release(ws);
        var res = new Dictionary<string, object> { { "path", path }, { "written", written }, { "open_in_user_excel", !o.Own } };
        AddSaveState(res, o, save, "Excel", userDirty, path);
        ok = true;
        return res;
      } finally {
        // Hỏng giữa chừng → không lưu bản dở; tệp vừa tạo cho lần này thì bỏ.
        CloseWorkbook(o, save && ok);
        if (createdNow && !ok) DeleteQuietly(path);
      }
    }

    // ── Word ───────────────────────────────────────────────────────────────────────────────────

    static Opened OpenDocument(string path, bool create, bool readOnly) {
      object app = Running("Word.Application");
      if (app != null) {
        // Bản đang chạy không trả lời → bỏ qua, mở bản ẩn riêng (như OpenWorkbook).
        try {
          object docs = Get(app, "Documents");
          int n = Convert.ToInt32(Get(docs, "Count"));
          for (int i = 1; i <= n; i++) {
            object d = Get(docs, "Item", i);
            if (string.Equals(Convert.ToString(Get(d, "FullName")), path, StringComparison.OrdinalIgnoreCase)) { Release(docs); return new Opened { App = app, Doc = d, Own = false }; }
            Release(d);
          }
          Release(docs);
        } catch (GuiError) { }
        Release(app);
      }
      var before = PidsOf("WINWORD");
      object own = Create("Word.Application");
      var opened = new Opened { App = own, Own = true };
      opened.Pid = TrackOwn("WINWORD", before, own);
      try {
        Set(own, "Visible", false);
        Set(own, "DisplayAlerts", 0);
        object docs = Get(own, "Documents");
        object doc;
        if (File.Exists(path)) doc = Call(docs, "Open", path, false, readOnly, false);
        else if (create) { doc = Call(docs, "Add"); Call(doc, "SaveAs2", path); }
        else throw new GuiError("NOT_FOUND", "File not found: " + path);
        Release(docs);
        RequireWritable(doc, readOnly, path, true);
        opened.Doc = doc;
        return opened;
      } catch { QuitOwn(opened, true); throw; }
    }

    static void CloseDocument(Opened o, bool save) {
      try {
        if (save) Call(o.Doc, "Save");
        if (o.Own) Call(o.Doc, "Close", 0);
      } finally {
        Release(o.Doc);
        if (o.Own) QuitOwn(o, true); else Release(o.App);
      }
    }

    static object WordRead(Dictionary<string, object> a) {
      Opened o = OpenDocument(S(a, "path"), false, true);
      try {
        object content = Get(o.Doc, "Content");
        string text = Convert.ToString(Get(content, "Text")).Replace("\r", "\n");
        int max = Math.Max(500, Math.Min(I(a, "max_chars", 20000), MAX_TEXT));
        Release(content);
        var res = new Dictionary<string, object> { { "path", S(a, "path") }, { "chars", text.Length }, { "text", text.Length > max ? text.Substring(0, max) : text }, { "open_in_user_word", !o.Own } };
        if (text.Length > max) res["truncated"] = true;
        return res;
      } finally { CloseDocument(o, false); }
    }

    static int CountOf(string text, string find) {
      if (string.IsNullOrEmpty(find)) return 0;
      int n = 0, i = 0;
      while ((i = text.IndexOf(find, i, StringComparison.Ordinal)) >= 0) { n++; i += find.Length; }
      return n;
    }

    static void DeleteQuietly(string path) { try { File.Delete(path); } catch { } }

    /** Chữ đưa vào ô tìm của Word: dấu ^ là ký tự điều khiển, phải nhân đôi. */
    static string FindLiteral(string text) { return text.Replace("^", "^^"); }

    /** Tìm tiếp từ vị trí của range (tới cuối tài liệu); thấy thì range trỏ đúng chỗ khớp. */
    static bool FindIn(object range, string text) {
      object finder = Get(range, "Find");
      try {
        Call(finder, "ClearFormatting");
        return Convert.ToBoolean(Call(finder, "Execute", FindLiteral(text), true, false, false, false, false, true, 0, false));
      } finally { Release(finder); }
    }

    static object ParagraphOf(object range) {
      object paras = Get(range, "Paragraphs");
      object first = Get(paras, "Item", 1);
      object result = Get(first, "Range");
      Release(first); Release(paras);
      return result;
    }

    /** Đoạn chứa chữ mốc. Tìm TRƯỚC mọi thay đổi: không thấy / nằm trong bảng thì không sửa gì. */
    static object AnchorParagraph(object doc, string anchor) {
      object range = Get(doc, "Content");
      try {
        if (!FindIn(range, anchor)) throw new GuiError("NOT_FOUND", "Text to insert next to was not found in the document: " + anchor);
        if (Convert.ToBoolean(Get(range, "Information", WD_WITHIN_TABLE))) throw new GuiError("INVALID_ARGS", "That text is inside a table: pick a line outside the table, or use find + replace");
        return ParagraphOf(range);
      } finally { Release(range); }
    }

    static object Span(object doc, int start, int end) { return Call(doc, "Range", start, end); }
    static int Pos(object range, string name) { return Convert.ToInt32(Get(range, name)); }

    static bool IsHeading(object paragraph) {
      object format = Get(paragraph, "ParagraphFormat");
      try { return Convert.ToInt32(Get(format, "OutlineLevel")) < WD_BODY_OUTLINE; } finally { Release(format); }
    }

    /** Phần vừa chèn: chữ (nếu có) và chỗ trống dành cho ảnh (nếu có). */
    class Block { public object Text; public object Picture; }

    /**
     * Chèn đoạn mới sát đoạn mốc (sau hoặc trước), kèm một đoạn trống cho ảnh khi cần. Đoạn mốc là tiêu đề thì đoạn mới về kiểu thường
     * (không biến nội dung thành tiêu đề).
     */
    static Block InsertBlock(object doc, object paragraph, bool after, string text, bool picture) {
      bool heading = IsHeading(paragraph);
      object content = Get(doc, "Content");
      bool emptyDoc = Convert.ToString(Get(content, "Text")) == "\r";
      Release(content);
      string body = text ?? "";
      int pos = emptyDoc ? 0 : after ? Pos(paragraph, "End") - 1 : Pos(paragraph, "Start");
      object at = Span(doc, pos, pos);
      int textStart, textEnd, pictureAt;
      if (emptyDoc) {
        Call(at, "InsertAfter", body + (picture && text != null ? "\r" : ""));
        textStart = 0; textEnd = Pos(at, "End") - (picture && text != null ? 1 : 0);
        pictureAt = text != null ? Pos(at, "End") : 0;
      } else if (after) {
        Call(at, "InsertAfter", "\r" + body + (picture && text != null ? "\r" : ""));
        textStart = pos + 1; textEnd = Pos(at, "End") - (picture && text != null ? 1 : 0);
        pictureAt = Pos(at, "End");
      } else {
        Call(at, "InsertBefore", body + "\r" + (picture && text != null ? "\r" : ""));
        textStart = pos; textEnd = Pos(at, "End") - (picture && text != null ? 2 : 1);
        pictureAt = text != null ? Pos(at, "End") - 1 : pos;
      }
      Release(at);
      var block = new Block { Text = text == null ? null : Span(doc, textStart, textEnd), Picture = picture ? Span(doc, pictureAt, pictureAt) : null };
      // Chỉ đổi kiểu các đoạn MỚI: khoảng vừa chèn còn chứa dấu ngắt của chính đoạn tiêu đề.
      if (heading && block.Text != null) ParagraphStyle(block.Text, WD_STYLE_NORMAL);
      if (heading && block.Picture != null) ParagraphStyle(block.Picture, WD_STYLE_NORMAL);
      return block;
    }

    /** Đặt kiểu cho cả đoạn: gán lên một phần đoạn thì Word chỉ đặt kiểu chữ liên kết, không thành tiêu đề. */
    static void ParagraphStyle(object range, int style) {
      object paras = Get(range, "Paragraphs");
      Set(paras, "Style", style);
      Release(paras);
    }

    static object LastParagraph(object doc) {
      object paras = Get(doc, "Paragraphs");
      object last = Get(paras, "Last");
      object result = Get(last, "Range");
      Release(last); Release(paras);
      return result;
    }

    /** Chèn ảnh vào chỗ trống, không rộng hơn phần chữ của trang. Trả đoạn chứa ảnh. */
    static object PlacePicture(object doc, object slot, string file, double widthCm) {
      object shapes = Get(doc, "InlineShapes");
      object pic = Call(shapes, "AddPicture", file, false, true, slot);
      double w = Convert.ToDouble(Get(pic, "Width")), h = Convert.ToDouble(Get(pic, "Height"));
      object page = Get(doc, "PageSetup");
      double max = Convert.ToDouble(Get(page, "PageWidth")) - Convert.ToDouble(Get(page, "LeftMargin")) - Convert.ToDouble(Get(page, "RightMargin"));
      double target = widthCm > 0 ? widthCm * POINTS_PER_CM : w;
      if (max > 0 && max < 10000 && target > max) target = max;
      if (w > 0 && Math.Abs(target - w) > 0.5) {
        Set(pic, "Width", (float)target);
        Set(pic, "Height", (float)(h * target / w));
      }
      object range = Get(pic, "Range");
      object paragraph = ParagraphOf(range);
      Release(range); Release(page); Release(pic); Release(shapes);
      return paragraph;
    }

    /** style = mã kiểu dựng sẵn; format = bold / italic / underline / size / color (BGR) / align (đã kiểm ở phía Node). */
    static void Restyle(object range, Dictionary<string, object> a) {
      if (a.ContainsKey("style") && a["style"] != null) ParagraphStyle(range, I(a, "style", WD_STYLE_NORMAL));
      var f = a.ContainsKey("format") ? a["format"] as Dictionary<string, object> : null;
      if (f == null) return;
      object font = Get(range, "Font");
      if (f.ContainsKey("bold")) Set(font, "Bold", B(f, "bold", false) ? -1 : 0);
      if (f.ContainsKey("italic")) Set(font, "Italic", B(f, "italic", false) ? -1 : 0);
      if (f.ContainsKey("underline")) Set(font, "Underline", B(f, "underline", false) ? 1 : 0);
      if (f.ContainsKey("size")) Set(font, "Size", Convert.ToSingle(f["size"]));
      if (f.ContainsKey("color")) Set(font, "Color", I(f, "color", 0));
      Release(font);
      Align(range, a);
    }

    static void Align(object range, Dictionary<string, object> a) {
      var f = a.ContainsKey("format") ? a["format"] as Dictionary<string, object> : null;
      if (f == null || !f.ContainsKey("align")) return;
      object paragraph = Get(range, "ParagraphFormat");
      Set(paragraph, "Alignment", I(f, "align", 0));
      Release(paragraph);
    }

    /** Mọi chỗ khớp: chạy apply rồi đi tiếp. Trả số chỗ. */
    static int EachMatch(object doc, string find, Action<object> apply) {
      int n = 0;
      object range = Get(doc, "Content");
      while (n < MAX_MATCHES && FindIn(range, find)) {
        apply(range);
        Call(range, "Collapse", WD_COLLAPSE_END);
        n++;
      }
      Release(range);
      return n;
    }

    static string TextOf(object doc) {
      object content = Get(doc, "Content");
      try { return Convert.ToString(Get(content, "Text")); } finally { Release(content); }
    }

    /** Thay mọi chỗ, giữ định dạng. Chữ thay dài / nhiều đoạn / có ^ thì ô thay của Word không nhận → đặt thẳng vào từng chỗ. */
    static int ReplaceAll(object doc, string find, string replace) {
      if (replace.Length > 255 || replace.IndexOf('\r') >= 0 || replace.IndexOf('^') >= 0)
        return EachMatch(doc, find, delegate (object r) { Set(r, "Text", replace); });
      int before = CountOf(TextOf(doc), find);
      object content = Get(doc, "Content");
      object finder = Get(content, "Find");
      Call(finder, "Execute", FindLiteral(find), true, false, false, false, false, true, 1, false, replace, 2);
      Release(finder); Release(content);
      // Chữ thay chứa chữ cũ ("2025" → "2025-2026") thì đếm còn lại vẫn thấy → lấy số chỗ trước khi thay.
      return replace.IndexOf(find, StringComparison.Ordinal) >= 0 ? before : before - CountOf(TextOf(doc), find);
    }

    /** Thứ tự: thay chữ → chèn giữa → thêm cuối / ảnh → định dạng. */
    static void ApplyWordEdit(object doc, Dictionary<string, object> a, Dictionary<string, object> res) {
      string find = S(a, "find"), append = S(a, "append"), insert = S(a, "insert"), image = S(a, "image_path"), formatText = S(a, "format_text");
      string after = S(a, "insert_after"), anchor = after ?? S(a, "insert_before");
      object anchorRange = anchor == null ? null : AnchorParagraph(doc, anchor);
      double widthCm = a.ContainsKey("image_width_cm") && a["image_width_cm"] != null ? Convert.ToDouble(a["image_width_cm"]) : 0;
      var added = new List<object>();
      var pictures = new List<object>();
      if (find != null) res["replaced"] = ReplaceAll(doc, find, S(a, "replace") ?? "");
      if (anchorRange != null) {
        Block block = InsertBlock(doc, ParagraphOf(anchorRange), after != null, insert, image != null);
        if (block.Text != null) { added.Add(block.Text); res["inserted_chars"] = insert.Length; }
        if (block.Picture != null) { pictures.Add(PlacePicture(doc, block.Picture, image, widthCm)); res["image_inserted"] = true; }
        Release(anchorRange);
      }
      bool pictureAtEnd = image != null && anchorRange == null;
      if (append != null || pictureAtEnd) {
        Block block = InsertBlock(doc, LastParagraph(doc), true, append, pictureAtEnd);
        if (block.Text != null) { added.Add(block.Text); res["appended_chars"] = append.Length; }
        if (block.Picture != null) { pictures.Add(PlacePicture(doc, block.Picture, image, widthCm)); res["image_inserted"] = true; }
      }
      bool styling = (a.ContainsKey("style") && a["style"] != null) || (a.ContainsKey("format") && a["format"] != null);
      if (styling && formatText != null) {
        res["formatted"] = EachMatch(doc, formatText, delegate (object r) { Restyle(r, a); });
        if ((int)res["formatted"] == 0 && find == null && added.Count + pictures.Count == 0) throw new GuiError("NOT_FOUND", "Text to format was not found in the document: " + formatText);
      } else if (styling) {
        foreach (object r in added) Restyle(r, a);
      }
      // Đoạn chứa ảnh chỉ nhận căn lề (kiểu đoạn / kiểu chữ dành cho phần chữ).
      if (formatText == null) foreach (object r in pictures) Align(r, a);
      foreach (object r in added) Release(r);
      foreach (object r in pictures) Release(r);
      if (find == null && added.Count + pictures.Count == 0 && formatText == null) throw new GuiError("INVALID_ARGS", "Give find + replace, insert, append, image_path or format_text");
    }

    /** Sửa Word: chỉ lưu khi TRỌN yêu cầu thành công. */
    static object WordEdit(Dictionary<string, object> a) {
      string path = S(a, "path");
      bool createdNow = B(a, "create", false) && !File.Exists(path);
      Opened o = OpenDocument(path, B(a, "create", false), false);
      bool userDirty = UserHasUnsavedEdits(o, path);
      bool save = ShouldSave(o, a, userDirty);
      bool ok = false;
      try {
        var res = new Dictionary<string, object> { { "path", path }, { "open_in_user_word", !o.Own } };
        ApplyWordEdit(o.Doc, a, res);
        AddSaveState(res, o, save, "Word", userDirty, path);
        ok = true;
        return res;
      } finally {
        CloseDocument(o, save && ok);
        if (createdNow && !ok) DeleteQuietly(path);
      }
    }

    // ── Outlook ────────────────────────────────────────────────────────────────────────────────

    /** Outlook đang chạy của người dùng, không thì host tự bật (created=true) — bản host bật phải Quit khi xong (02/11/2026). */
    static object OutlookApp(out bool created) {
      object running = Running("Outlook.Application");
      created = running == null;
      return running ?? Create("Outlook.Application");
    }

    static int ComCount(object o, string collection) {
      object c = null;
      try { c = Get(o, collection); return Convert.ToInt32(Get(c, "Count")); } catch { return -1; } finally { Release(c); }
    }

    const int OUTBOX_DRAIN_MS = 15000;

    /**
     * Outlook do host bật: Quit khi xong — nhưng chỉ khi không có cửa sổ Outlook nào (người dùng có thể vừa mở Outlook, cùng một tiến trình)
     * và (sau khi gửi) Hộp thư đi đã trống, không thì thư kẹt lại tới lần mở sau. Trả true khi đã Quit.
     */
    static bool QuitOutlookIfOurs(object app, object ns, bool created, bool waitOutbox) {
      if (!created) return false;
      if (waitOutbox && ns != null) {
        object outbox = null;
        try {
          try { Call(ns, "SendAndReceive", false); } catch (GuiError) { }
          outbox = Call(ns, "GetDefaultFolder", 4);
          var sw = Stopwatch.StartNew();
          while (ComCount(outbox, "Items") > 0 && sw.ElapsedMilliseconds < OUTBOX_DRAIN_MS) Thread.Sleep(500);
          if (ComCount(outbox, "Items") > 0) return false;
        } catch (GuiError) { return false; } finally { Release(outbox); }
      }
      if (ComCount(app, "Explorers") != 0 || ComCount(app, "Inspectors") != 0) return false;
      try { Call(app, "Quit"); return true; } catch (GuiError) { return false; }
    }

    static object OutlookList(Dictionary<string, object> a) {
      bool created;
      object app = OutlookApp(out created);
      object ns = null;
      try {
        ns = Call(app, "GetNamespace", "MAPI");
        return OutlookListIn(ns, a);
      } finally {
        QuitOutlookIfOurs(app, ns, created, false);
        Release(ns); Release(app);
      }
    }

    static object OutlookListIn(object ns, Dictionary<string, object> a) {
      object folder = Call(ns, "GetDefaultFolder", S(a, "folder") == "sent" ? 5 : 6);
      object items = Get(folder, "Items");
      Call(items, "Sort", "[ReceivedTime]", true);
      int limit = Math.Max(1, Math.Min(I(a, "limit", 20), 100));
      bool unreadOnly = B(a, "unread_only", false);
      int previewChars = Math.Max(0, Math.Min(I(a, "preview_chars", 300), 3000));
      var list = new List<object>();
      int n = Convert.ToInt32(Get(items, "Count"));
      for (int i = 1; i <= n && list.Count < limit; i++) {
        object it = null;
        try {
          it = Call(items, "Item", i);
          if (unreadOnly && !true.Equals(Get(it, "UnRead"))) continue;
          string body = Convert.ToString(Get(it, "Body") ?? "");
          list.Add(new Dictionary<string, object> {
            { "subject", Convert.ToString(Get(it, "Subject")) }, { "from", Convert.ToString(Get(it, "SenderName")) },
            { "from_email", Convert.ToString(Get(it, "SenderEmailAddress")) }, { "received", Convert.ToDateTime(Get(it, "ReceivedTime")).ToString("s") },
            { "unread", true.Equals(Get(it, "UnRead")) }, { "preview", body.Length > previewChars ? body.Substring(0, previewChars) : body },
          });
        } catch (GuiError) { /* mục không phải thư (lịch họp…) */ } finally { Release(it); }
      }
      Release(items); Release(folder);
      return new Dictionary<string, object> { { "folder", S(a, "folder") == "sent" ? "sent" : "inbox" }, { "messages", list } };
    }

    /** Soạn thư: lưu vào Bản nháp (mặc định) hoặc gửi luôn (send). Outlook do host bật → Quit khi xong (sau khi Hộp thư đi trống). */
    static object OutlookCompose(Dictionary<string, object> a) {
      bool created;
      object app = OutlookApp(out created);
      object ns = null;
      bool send = B(a, "send", false);
      bool composed = false;
      try {
        var res = OutlookComposeIn(app, a, send);
        composed = true;
        if (created) {
          try { ns = Call(app, "GetNamespace", "MAPI"); } catch (GuiError) { }
          bool quit = QuitOutlookIfOurs(app, ns, true, send);
          if (send && !quit) res["outbox_pending"] = true;
        }
        return res;
      } finally {
        if (created && !composed) QuitOutlookIfOurs(app, ns, true, false);
        Release(ns); Release(app);
      }
    }

    static Dictionary<string, object> OutlookComposeIn(object app, Dictionary<string, object> a, bool send) {
      object mail = Call(app, "CreateItem", 0);
      try {
        Set(mail, "To", S(a, "to") ?? "");
        if (!string.IsNullOrEmpty(S(a, "cc"))) Set(mail, "CC", S(a, "cc"));
        Set(mail, "Subject", S(a, "subject") ?? "");
        Set(mail, "Body", S(a, "body") ?? "");
        var files = a.ContainsKey("attachments") ? a["attachments"] as object[] : null;
        if (files != null) {
          object att = Get(mail, "Attachments");
          foreach (var f in files) Call(att, "Add", Convert.ToString(f));
          Release(att);
        }
        if (send) Call(mail, "Send"); else Call(mail, "Save");
        return new Dictionary<string, object> { { "sent", send }, { "saved_to_drafts", !send }, { "to", S(a, "to") }, { "subject", S(a, "subject") }, { "attachments", files == null ? 0 : files.Length } };
      } finally { Release(mail); }
    }
  }
}
`;
