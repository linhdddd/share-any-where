// ShareAnw Windows input helper.
//
// Same newline-JSON stdio protocol as the macOS helper:
//   in : {"c":"start"} {"c":"stop"} {"c":"capture","on":bool}
//        {"c":"inject","ev":{...}} {"c":"warp","x":n,"y":n} {"c":"quit"}
//   out: {"e":"ready"} {"e":"pos","x":n,"y":n} {"e":"move","dx":n,"dy":n}
//        {"e":"button","button":s,"down":b} {"e":"scroll","dx":n,"dy":n}
//        {"e":"key","key":s,"down":b} {"e":"capture","on":b,"ok":b} {"e":"error","msg":s}
//
// Position reporting needs no privilege. Capture installs low-level hooks that
// SUPPRESS local input (return 1) and forward it. Injection uses SendInput.
//
// Build (VS Developer Command Prompt):  cl /O2 /EHsc shareanw-input.cpp user32.lib
// or:  g++ -O2 shareanw-input.cpp -o shareanw-input.exe -luser32 -lgdi32 -static

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <string>
#include <vector>
#include <map>
#include <set>
#include <mutex>
#include <deque>
#include <thread>
#include <cstdio>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <climits>
#include <io.h>
#include <fcntl.h>

// ---------- tiny JSON (only what this protocol needs) ----------
static std::mutex g_outMu;
static void emitRaw(const std::string& s) {
    std::lock_guard<std::mutex> lk(g_outMu);
    fwrite(s.data(), 1, s.size(), stdout);
    fputc('\n', stdout);
    fflush(stdout);
}
static std::string jstr(const std::string& v) {
    std::string o = "\"";
    for (char c : v) {
        if (c == '"' || c == '\\') { o += '\\'; o += c; }
        else if (c == '\n') o += "\\n";
        else o += c;
    }
    return o + "\"";
}
static void emitPos(int x, int y) { emitRaw("{\"e\":\"pos\",\"x\":" + std::to_string(x) + ",\"y\":" + std::to_string(y) + "}"); }
static void emitMove(int dx, int dy) { emitRaw("{\"e\":\"move\",\"dx\":" + std::to_string(dx) + ",\"dy\":" + std::to_string(dy) + "}"); }
static void emitButton(const char* b, bool down) { emitRaw(std::string("{\"e\":\"button\",\"button\":\"") + b + "\",\"down\":" + (down ? "true" : "false") + "}"); }
static void emitScroll(int dx, int dy) { emitRaw("{\"e\":\"scroll\",\"dx\":" + std::to_string(dx) + ",\"dy\":" + std::to_string(dy) + "}"); }
static void emitKey(const std::string& k, bool down) { emitRaw("{\"e\":\"key\",\"key\":" + jstr(k) + ",\"down\":" + (down ? "true" : "false") + "}"); }
static void emitCapture(bool on, bool ok) { emitRaw(std::string("{\"e\":\"capture\",\"on\":") + (on ? "true" : "false") + ",\"ok\":" + (ok ? "true" : "false") + "}"); }

// find a top-level numeric/string/bool field in a flat JSON object line
static bool jsonNum(const std::string& s, const std::string& key, long& out) {
    size_t p = s.find("\"" + key + "\"");
    if (p == std::string::npos) return false;
    p = s.find(':', p); if (p == std::string::npos) return false;
    out = strtol(s.c_str() + p + 1, nullptr, 10); return true;
}
static bool jsonBool(const std::string& s, const std::string& key) {
    size_t p = s.find("\"" + key + "\"");
    if (p == std::string::npos) return false;
    p = s.find(':', p); if (p == std::string::npos) return false;
    p++;
    while (p < s.size() && (s[p] == ' ' || s[p] == '\t')) p++;
    return s.compare(p, 4, "true") == 0;
}
static std::string jsonUnescape(const std::string& in) {
    std::string o; o.reserve(in.size());
    for (size_t i = 0; i < in.size(); i++) {
        if (in[i] == '\\' && i + 1 < in.size()) {
            char n = in[++i];
            o += (n == 'n') ? '\n' : (n == 't') ? '\t' : n; // \\ and \" fall through to the char
        } else o += in[i];
    }
    return o;
}
// read one quoted string starting at s[pos]=='"'; returns content (unescaped), sets pos past closing quote
static bool readQuoted(const std::string& s, size_t& pos, std::string& out) {
    if (pos >= s.size() || s[pos] != '"') return false;
    size_t i = pos + 1; std::string raw;
    while (i < s.size()) {
        if (s[i] == '\\' && i + 1 < s.size()) { raw += s[i]; raw += s[i + 1]; i += 2; continue; }
        if (s[i] == '"') { pos = i + 1; out = jsonUnescape(raw); return true; }
        raw += s[i++];
    }
    return false;
}
static bool jsonStr(const std::string& s, const std::string& key, std::string& out) {
    size_t p = s.find("\"" + key + "\"");
    if (p == std::string::npos) return false;
    p = s.find(':', p); if (p == std::string::npos) return false;
    p = s.find('"', p); if (p == std::string::npos) return false;
    return readQuoted(s, p, out);
}
static std::vector<std::string> jsonStrArray(const std::string& s, const std::string& key) {
    std::vector<std::string> out;
    size_t p = s.find("\"" + key + "\"");
    if (p == std::string::npos) return out;
    p = s.find('[', p); if (p == std::string::npos) return out;
    p++;
    while (p < s.size()) {
        while (p < s.size() && (s[p] == ' ' || s[p] == ',' || s[p] == '\t')) p++;
        if (p >= s.size() || s[p] == ']') break;
        std::string v;
        if (!readQuoted(s, p, v)) break;
        out.push_back(v);
    }
    return out;
}

// ---------- key maps ----------
static std::map<DWORD, std::string> g_vkToKey;
static std::map<std::string, WORD> g_keyToVk;
static std::set<WORD> g_extended; // keys needing KEYEVENTF_EXTENDEDKEY

static void add(DWORD vk, const std::string& name, bool ext = false) {
    g_vkToKey[vk] = name; g_keyToVk[name] = (WORD)vk; if (ext) g_extended.insert((WORD)vk);
}
static void buildKeyMaps() {
    for (char c = 'A'; c <= 'Z'; c++) add(c, std::string("Key") + c);
    for (char c = '0'; c <= '9'; c++) add(c, std::string("Digit") + c);
    add(VK_RETURN, "Enter"); add(VK_ESCAPE, "Escape"); add(VK_BACK, "Backspace");
    add(VK_TAB, "Tab"); add(VK_SPACE, "Space");
    add(VK_LSHIFT, "ShiftLeft"); add(VK_RSHIFT, "ShiftRight");
    add(VK_LCONTROL, "ControlLeft"); add(VK_RCONTROL, "ControlRight", true);
    add(VK_LMENU, "AltLeft"); add(VK_RMENU, "AltRight", true);
    add(VK_LWIN, "MetaLeft", true); add(VK_RWIN, "MetaRight", true); add(VK_CAPITAL, "CapsLock");
    add(VK_LEFT, "ArrowLeft", true); add(VK_UP, "ArrowUp", true); add(VK_RIGHT, "ArrowRight", true); add(VK_DOWN, "ArrowDown", true);
    add(VK_HOME, "Home", true); add(VK_END, "End", true); add(VK_PRIOR, "PageUp", true); add(VK_NEXT, "PageDown", true);
    add(VK_DELETE, "Delete", true); add(VK_INSERT, "Insert", true);
    add(VK_OEM_1, "Semicolon"); add(VK_OEM_PLUS, "Equal"); add(VK_OEM_COMMA, "Comma"); add(VK_OEM_MINUS, "Minus");
    add(VK_OEM_PERIOD, "Period"); add(VK_OEM_2, "Slash"); add(VK_OEM_3, "Backquote");
    add(VK_OEM_4, "BracketLeft"); add(VK_OEM_5, "Backslash"); add(VK_OEM_6, "BracketRight"); add(VK_OEM_7, "Quote");
    for (int i = 0; i < 12; i++) add(VK_F1 + i, "F" + std::to_string(i + 1));
}

// ---------- state ----------
static HHOOK g_mouseHook = nullptr, g_keyHook = nullptr;
static bool g_capturing = false;
static bool g_polling = false;
static POINT g_center = { 0, 0 };
static POINT g_lastPos = { INT_MIN, INT_MIN };
static std::set<WORD> g_pressedKeys;
static std::set<std::string> g_pressedButtons;

static std::mutex g_cmdMu;
static std::deque<std::string> g_cmdQueue;

// ---------- injection ----------
static void injectMoveAbs(int x, int y) {
    int sw = GetSystemMetrics(SM_CXSCREEN), sh = GetSystemMetrics(SM_CYSCREEN);
    if (sw <= 1 || sh <= 1) return;
    INPUT in = {}; in.type = INPUT_MOUSE;
    in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE;
    in.mi.dx = (LONG)((x * 65535) / (sw - 1));
    in.mi.dy = (LONG)((y * 65535) / (sh - 1));
    SendInput(1, &in, sizeof(INPUT));
}
static void injectButton(const std::string& b, bool down) {
    INPUT in = {}; in.type = INPUT_MOUSE;
    if (b == "right") in.mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    else if (b == "middle") in.mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
    else in.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    SendInput(1, &in, sizeof(INPUT));
    if (down) g_pressedButtons.insert(b); else g_pressedButtons.erase(b);
}
static void injectScroll(int dx, int dy) {
    if (dy) { INPUT in = {}; in.type = INPUT_MOUSE; in.mi.dwFlags = MOUSEEVENTF_WHEEL; in.mi.mouseData = (DWORD)(dy * WHEEL_DELTA / 3); SendInput(1, &in, sizeof(INPUT)); }
    if (dx) { INPUT in = {}; in.type = INPUT_MOUSE; in.mi.dwFlags = MOUSEEVENTF_HWHEEL; in.mi.mouseData = (DWORD)(dx * WHEEL_DELTA / 3); SendInput(1, &in, sizeof(INPUT)); }
}
static void injectKey(const std::string& name, bool down) {
    auto it = g_keyToVk.find(name);
    if (it == g_keyToVk.end()) return;
    WORD vk = it->second;
    INPUT in = {}; in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.wScan = (WORD)MapVirtualKey(vk, MAPVK_VK_TO_VSC);
    in.ki.dwFlags = (down ? 0 : KEYEVENTF_KEYUP);
    if (g_extended.count(vk)) in.ki.dwFlags |= KEYEVENTF_EXTENDEDKEY;
    SendInput(1, &in, sizeof(INPUT));
    if (down) g_pressedKeys.insert(vk); else g_pressedKeys.erase(vk);
}
static void releaseAll() {
    for (WORD vk : g_pressedKeys) {
        INPUT in = {}; in.type = INPUT_KEYBOARD; in.ki.wVk = vk;
        in.ki.wScan = (WORD)MapVirtualKey(vk, MAPVK_VK_TO_VSC);
        in.ki.dwFlags = KEYEVENTF_KEYUP; if (g_extended.count(vk)) in.ki.dwFlags |= KEYEVENTF_EXTENDEDKEY;
        SendInput(1, &in, sizeof(INPUT));
    }
    g_pressedKeys.clear();
    for (const std::string& b : std::set<std::string>(g_pressedButtons)) injectButton(b, false);
    g_pressedButtons.clear();
}

// ---------- clipboard files (CF_HDROP) ----------
static bool g_clipPolling = false;
static DWORD g_lastClipSeq = 0;

static std::string wideToUtf8(const wchar_t* w) {
    if (!w) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
    if (n <= 0) return "";
    std::string s(n - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w, -1, &s[0], n, nullptr, nullptr);
    return s;
}
static std::wstring utf8ToWide(const std::string& s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
    if (n <= 0) return L"";
    std::wstring w(n - 1, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &w[0], n);
    return w;
}

static std::vector<std::string> clipReadPaths() {
    std::vector<std::string> out;
    if (!OpenClipboard(nullptr)) return out;
    HANDLE h = GetClipboardData(CF_HDROP);
    if (h) {
        HDROP drop = (HDROP)h;
        UINT count = DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
        for (UINT i = 0; i < count; i++) {
            UINT len = DragQueryFileW(drop, i, nullptr, 0);
            std::wstring buf(len + 1, L'\0');
            DragQueryFileW(drop, i, &buf[0], len + 1);
            buf.resize(len);
            out.push_back(wideToUtf8(buf.c_str()));
        }
    }
    CloseClipboard();
    return out;
}

static void emitClipFiles(const std::vector<std::string>& paths) {
    std::string s = "{\"e\":\"clip-files\",\"paths\":[";
    for (size_t i = 0; i < paths.size(); i++) { if (i) s += ","; s += jstr(paths[i]); }
    s += "]}";
    emitRaw(s);
}

static void clipWrite(const std::vector<std::string>& paths) {
    // build a double-null-terminated wide path list after a DROPFILES header
    std::wstring list;
    for (const auto& p : paths) { list += utf8ToWide(p); list += L'\0'; }
    list += L'\0';
    size_t bytes = sizeof(DROPFILES) + list.size() * sizeof(wchar_t);
    HGLOBAL hg = GlobalAlloc(GHND, bytes);
    if (!hg) return;
    auto* df = (DROPFILES*)GlobalLock(hg);
    df->pFiles = sizeof(DROPFILES);
    df->fWide = TRUE;
    memcpy((BYTE*)df + sizeof(DROPFILES), list.data(), list.size() * sizeof(wchar_t));
    GlobalUnlock(hg);
    if (OpenClipboard(nullptr)) {
        EmptyClipboard();
        SetClipboardData(CF_HDROP, hg);
        CloseClipboard();
        g_lastClipSeq = GetClipboardSequenceNumber(); // our own write must not echo
        emitRaw("{\"e\":\"clip-written\",\"n\":" + std::to_string(paths.size()) + "}");
    } else {
        GlobalFree(hg);
    }
}

static void clipPoll() {
    DWORD seq = GetClipboardSequenceNumber();
    if (seq == g_lastClipSeq) return;
    g_lastClipSeq = seq;
    auto paths = clipReadPaths();
    if (!paths.empty()) emitClipFiles(paths);
}

// ---------- hooks ----------
static LRESULT CALLBACK mouseProc(int code, WPARAM wParam, LPARAM lParam) {
    if (code == HC_ACTION && g_capturing) {
        auto* ms = (MSLLHOOKSTRUCT*)lParam;
        if (ms->flags & LLMHF_INJECTED) return CallNextHookEx(nullptr, code, wParam, lParam); // our own SendInput
        switch (wParam) {
        case WM_MOUSEMOVE: {
            int dx = ms->pt.x - g_center.x, dy = ms->pt.y - g_center.y;
            if (dx || dy) { emitMove(dx, dy); SetCursorPos(g_center.x, g_center.y); }
            break;
        }
        case WM_LBUTTONDOWN: emitButton("left", true); break;
        case WM_LBUTTONUP: emitButton("left", false); break;
        case WM_RBUTTONDOWN: emitButton("right", true); break;
        case WM_RBUTTONUP: emitButton("right", false); break;
        case WM_MBUTTONDOWN: emitButton("middle", true); break;
        case WM_MBUTTONUP: emitButton("middle", false); break;
        case WM_MOUSEWHEEL: emitScroll(0, (short)HIWORD(ms->mouseData) / WHEEL_DELTA); break;
        case WM_MOUSEHWHEEL: emitScroll((short)HIWORD(ms->mouseData) / WHEEL_DELTA, 0); break;
        }
        return 1; // suppress local
    }
    return CallNextHookEx(nullptr, code, wParam, lParam);
}
static LRESULT CALLBACK keyProc(int code, WPARAM wParam, LPARAM lParam) {
    if (code == HC_ACTION && g_capturing) {
        auto* ks = (KBDLLHOOKSTRUCT*)lParam;
        if (ks->flags & LLKHF_INJECTED) return CallNextHookEx(nullptr, code, wParam, lParam);
        bool down = (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN);
        auto it = g_vkToKey.find(ks->vkCode);
        if (it != g_vkToKey.end()) emitKey(it->second, down);
        return 1; // suppress local
    }
    return CallNextHookEx(nullptr, code, wParam, lParam);
}

static void startCapture() {
    if (g_capturing) { emitCapture(true, true); return; }
    g_mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouseProc, GetModuleHandleW(nullptr), 0);
    g_keyHook = SetWindowsHookExW(WH_KEYBOARD_LL, keyProc, GetModuleHandleW(nullptr), 0);
    if (!g_mouseHook || !g_keyHook) {
        if (g_mouseHook) { UnhookWindowsHookEx(g_mouseHook); g_mouseHook = nullptr; }
        if (g_keyHook) { UnhookWindowsHookEx(g_keyHook); g_keyHook = nullptr; }
        emitCapture(false, false);
        return;
    }
    g_center.x = GetSystemMetrics(SM_CXSCREEN) / 2;
    g_center.y = GetSystemMetrics(SM_CYSCREEN) / 2;
    SetCursorPos(g_center.x, g_center.y);
    g_capturing = true;
    emitCapture(true, true);
}
static void stopCapture() {
    if (g_mouseHook) { UnhookWindowsHookEx(g_mouseHook); g_mouseHook = nullptr; }
    if (g_keyHook) { UnhookWindowsHookEx(g_keyHook); g_keyHook = nullptr; }
    bool was = g_capturing;
    g_capturing = false;
    if (was) emitCapture(false, true);
}

// ---------- command handling (runs on main/hook thread) ----------
static void handleCommand(const std::string& line) {
    std::string c;
    if (!jsonStr(line, "c", c)) return;
    if (c == "start") { g_polling = true; }
    else if (c == "stop") { g_polling = false; }
    else if (c == "capture") { jsonBool(line, "on") ? startCapture() : stopCapture(); }
    else if (c == "warp") { long x = 0, y = 0; jsonNum(line, "x", x); jsonNum(line, "y", y); SetCursorPos((int)x, (int)y); }
    else if (c == "inject") {
        std::string type;
        // ev is nested; search within the line after "ev"
        size_t ep = line.find("\"ev\"");
        std::string ev = (ep == std::string::npos) ? line : line.substr(ep);
        if (!jsonStr(ev, "type", type)) return;
        if (type == "move") { long x = 0, y = 0; jsonNum(ev, "x", x); jsonNum(ev, "y", y); injectMoveAbs((int)x, (int)y); }
        else if (type == "button") { std::string b = "left"; jsonStr(ev, "button", b); injectButton(b, jsonBool(ev, "down")); }
        else if (type == "scroll") { long dx = 0, dy = 0; jsonNum(ev, "dx", dx); jsonNum(ev, "dy", dy); injectScroll((int)dx, (int)dy); }
        else if (type == "key") { std::string k; if (jsonStr(ev, "key", k)) injectKey(k, jsonBool(ev, "down")); }
        else if (type == "release-all") { releaseAll(); }
    }
    else if (c == "clip-start") { if (!g_clipPolling) { g_lastClipSeq = GetClipboardSequenceNumber(); g_clipPolling = true; } }
    else if (c == "clip-stop") { g_clipPolling = false; }
    else if (c == "clip-read") { emitClipFiles(clipReadPaths()); }
    else if (c == "clip-write") { clipWrite(jsonStrArray(line, "paths")); }
    else if (c == "quit") { stopCapture(); PostQuitMessage(0); }
}

static VOID CALLBACK timerProc(HWND, UINT, UINT_PTR, DWORD) {
    // drain queued commands
    for (;;) {
        std::string line;
        { std::lock_guard<std::mutex> lk(g_cmdMu); if (g_cmdQueue.empty()) break; line = g_cmdQueue.front(); g_cmdQueue.pop_front(); }
        handleCommand(line);
    }
    // position polling (only while not capturing)
    if (g_polling && !g_capturing) {
        POINT p; if (GetCursorPos(&p)) {
            if (p.x != g_lastPos.x || p.y != g_lastPos.y) { g_lastPos = p; emitPos(p.x, p.y); }
        }
    }
    if (g_clipPolling) clipPoll();
}

// ---------- stdin reader thread ----------
static void stdinLoop() {
    std::string buf;
    char chunk[4096];
    for (;;) {
        size_t n = fread(chunk, 1, sizeof(chunk), stdin);
        if (n == 0) { { std::lock_guard<std::mutex> lk(g_cmdMu); g_cmdQueue.push_back("{\"c\":\"quit\"}"); } break; }
        buf.append(chunk, n);
        size_t nl;
        while ((nl = buf.find('\n')) != std::string::npos) {
            std::string line = buf.substr(0, nl);
            buf.erase(0, nl + 1);
            if (!line.empty()) { std::lock_guard<std::mutex> lk(g_cmdMu); g_cmdQueue.push_back(line); }
        }
    }
}

int main() {
    // keep stdin/stdout binary-clean (no CRLF translation of our \n framing)
    _setmode(_fileno(stdout), _O_BINARY);
    _setmode(_fileno(stdin), _O_BINARY);
    buildKeyMaps();
    std::thread(stdinLoop).detach();
    SetTimer(nullptr, 1, 8, timerProc); // ~120Hz drain + poll
    {
        int w = GetSystemMetrics(SM_CXSCREEN), h = GetSystemMetrics(SM_CYSCREEN);
        emitRaw("{\"e\":\"ready\",\"w\":" + std::to_string(w) + ",\"h\":" + std::to_string(h) + "}");
    }

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    stopCapture();
    return 0;
}
