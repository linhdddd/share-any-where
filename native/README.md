# ShareAnw — native input helpers (software KVM)

These helpers let one keyboard + mouse control both machines: push the cursor past
the shared screen edge and control crosses to the other machine (like Universal
Control / Barrier). Each OS has its own helper because capturing and injecting
input is OS-specific; they speak the same newline-JSON protocol over stdio, so the
rest of the app treats them the same.

```
native/
  mac/ShareAnwInput.swift   build.sh   -> build/shareanw-input      (macOS)
  win/shareanw-input.cpp    build.bat  -> build/shareanw-input.exe  (Windows)
```

The app auto-detects the built binary (`native/<os>/build/...` in dev, or
`resources/native/<os>/...` when packaged). If it isn't built, the KVM feature is
simply unavailable and file sharing / clipboard keep working.

---

## Build on macOS

Needs Xcode command-line tools (`xcode-select --install`), already present if
`swiftc` runs.

```sh
sh native/mac/build.sh
# or: npm run build:mac-input
node test/native-mac.test.js      # smoke test (moves your cursor briefly)
```

**Permissions.** The *capture* side (reading + blocking local input) needs, for the
app that runs the helper:
- **System Settings → Privacy & Security → Accessibility** → enable ShareAnw
- **System Settings → Privacy & Security → Input Monitoring** → enable ShareAnw

Position reporting and injection work without these; only edge-crossing capture
needs them. The app prompts and deep-links to these panes when you turn the feature
on. If permission is missing the helper answers `capture ok:false` and the app tells
you what to enable.

---

## Build on Windows

You said VS Build Tools are installed, so this is the quick path:

1. Open **"x64 Native Tools Command Prompt for VS"** (comes with Visual Studio /
   Build Tools — search it in the Start menu). This puts `cl.exe` on PATH.
2. Change into the project, then:
   ```bat
   cd native\win
   build.bat
   ```
   You should see `[build] OK -> build\shareanw-input.exe`.
3. Smoke-test it (moves your cursor briefly):
   ```bat
   cd ..\..
   node test\native-win.test.js
   ```
   Expected: lines ending in `NATIVE-WIN TESTS PASSED`.

`build.bat` uses `cl.exe` if present, otherwise falls back to MinGW `g++`. From a
**plain** Command Prompt `cl` isn't on PATH — that's why step 1 uses the VS prompt.
A one-off manual compile is just:

```bat
cl /O2 /EHsc /std:c++17 native\win\shareanw-input.cpp /Fe:native\win\build\shareanw-input.exe user32.lib
```

**Permissions / antivirus.** A normal Windows app may install global low-level hooks
(`WH_MOUSE_LL` / `WH_KEYBOARD_LL`) and call `SendInput` — no admin needed. But:
- The app should run **not** elevated, or BOTH elevated, for input to reach other
  windows at the same integrity level. Running ShareAnw normally (non-admin) is fine
  for controlling normal apps.
- Some endpoint-security / anti-cheat tools flag global keyboard hooks. If capture
  returns `ok:false`, check whether such a tool is blocking it.

---

## Protocol (for reference)

Commands in (one JSON per line):
`{"c":"start"}` begin position reports · `{"c":"stop"}` · `{"c":"capture","on":true|false}`
· `{"c":"inject","ev":{...}}` · `{"c":"warp","x":n,"y":n}` · `{"c":"quit"}`

Events out:
`{"e":"ready"}` · `{"e":"pos","x","y"}` · `{"e":"move","dx","dy"}` ·
`{"e":"button","button":"left|right|middle","down":bool}` · `{"e":"scroll","dx","dy"}` ·
`{"e":"key","key":"KeyA|Enter|ShiftLeft|…","down":bool}` ·
`{"e":"capture","on":bool,"ok":bool}` · `{"e":"error","msg":s}`

Key names are a neutral set (W3C-style `KeyA`, `Digit1`, `ArrowLeft`, `ShiftLeft`,
`MetaLeft`, `F5`, …) so Mac virtual keycodes and Windows VK codes map to the same
wire value and cross-platform control works.
