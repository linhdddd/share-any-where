// ShareAnw macOS input helper.
//
// Talks newline-delimited JSON over stdio with the Electron main process.
//   in : {"c":"start"} {"c":"stop"} {"c":"capture","on":bool}
//        {"c":"inject","ev":{...}} {"c":"warp","x":n,"y":n} {"c":"quit"}
//   out: {"e":"ready"} {"e":"pos","x":n,"y":n} {"e":"move","dx":n,"dy":n}
//        {"e":"button","button":s,"down":b} {"e":"scroll","dx":n,"dy":n}
//        {"e":"key","key":s,"down":b} {"e":"capture","on":b,"ok":b} {"e":"error","msg":s}
//
// Position reporting needs no permission. Capture (reading + SUPPRESSING local input)
// needs Accessibility + Input Monitoring; if the tap can't be made we answer ok:false.
// Injection uses CGEvent posting.

import Foundation
import CoreGraphics
import AppKit

// ---------- stdout (one JSON object per line, flushed) ----------
let outLock = NSLock()
func emit(_ obj: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: obj) else { return }
    data.append(0x0a)
    outLock.lock(); defer { outLock.unlock() }
    FileHandle.standardOutput.write(data) // one syscall, newline included
}
func emitError(_ msg: String) { emit(["e": "error", "msg": msg]) }

// ---------- key mapping: neutral code <-> macOS virtual keycode ----------
let keyToVK: [String: CGKeyCode] = [
    "KeyA":0,"KeyS":1,"KeyD":2,"KeyF":3,"KeyH":4,"KeyG":5,"KeyZ":6,"KeyX":7,"KeyC":8,"KeyV":9,
    "KeyB":11,"KeyQ":12,"KeyW":13,"KeyE":14,"KeyR":15,"KeyY":16,"KeyT":17,
    "Digit1":18,"Digit2":19,"Digit3":20,"Digit4":21,"Digit6":22,"Digit5":23,"Equal":24,"Digit9":25,
    "Digit7":26,"Minus":27,"Digit8":28,"Digit0":29,"BracketRight":30,"KeyO":31,"KeyU":32,"BracketLeft":33,
    "KeyI":34,"KeyP":35,"Enter":36,"KeyL":37,"KeyJ":38,"Quote":39,"KeyK":40,"Semicolon":41,"Backslash":42,
    "Comma":43,"Slash":44,"KeyN":45,"KeyM":46,"Period":47,"Tab":48,"Space":49,"Backquote":50,"Backspace":51,
    "Escape":53,"MetaRight":54,"MetaLeft":55,"ShiftLeft":56,"CapsLock":57,"AltLeft":58,"ControlLeft":59,
    "ShiftRight":60,"AltRight":61,"ControlRight":62,
    "F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111,
    "Home":115,"PageUp":116,"Delete":117,"End":119,"PageDown":121,
    "ArrowLeft":123,"ArrowRight":124,"ArrowDown":125,"ArrowUp":126,
]
var vkToKey: [CGKeyCode: String] = {
    var m = [CGKeyCode: String]()
    for (k, v) in keyToVK { m[v] = k }
    return m
}()

// modifier neutral names and their CGEventFlags, for flagsChanged
let modifiers: [(String, CGKeyCode, CGEventFlags)] = [
    ("ShiftLeft", 56, .maskShift), ("ShiftRight", 60, .maskShift),
    ("ControlLeft", 59, .maskControl), ("ControlRight", 62, .maskControl),
    ("AltLeft", 58, .maskAlternate), ("AltRight", 61, .maskAlternate),
    ("MetaLeft", 55, .maskCommand), ("MetaRight", 54, .maskCommand),
    ("CapsLock", 57, .maskAlphaShift),
]

// ---------- state ----------
final class Helper {
    var running = false
    var capturing = false
    var tap: CFMachPort?
    var runLoopSource: CFRunLoopSource?
    var posTimer: Timer?
    var lastX = Int.min, lastY = Int.min
    var pressedKeys = Set<CGKeyCode>()
    var pressedButtons = Set<String>()
    var lastFlags = CGEventFlags(rawValue: 0)
    var clipTimer: Timer?
    var lastClipChange = -1
    var warpSuppressUntil: CFAbsoluteTime = 0
    var moveTimer: Timer?
    var pendDx = 0, pendDy = 0, hasPendMove = false

    func cursor() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }

    func start() {
        if posTimer != nil { return }
        running = true
        let t = Timer(timeInterval: 1.0 / 90.0, repeats: true) { [weak self] _ in self?.pollPosition() }
        RunLoop.main.add(t, forMode: .common)
        posTimer = t
    }
    func stop() { posTimer?.invalidate(); posTimer = nil; running = false }

    func pollPosition() {
        if capturing { return } // while capturing the cursor is parked; don't report it as local
        let p = cursor()
        let x = Int(p.x.rounded()), y = Int(p.y.rounded())
        if x == lastX && y == lastY { return }
        lastX = x; lastY = y
        emit(["e": "pos", "x": x, "y": y])
    }

    // ----- capture (suppress + forward local input) -----
    func setCapture(_ on: Bool) {
        if on == capturing { emit(["e": "capture", "on": on, "ok": true]); return }
        if on { startCapture() } else { stopCapture() }
    }

    func startCapture() {
        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue) |
            (1 << CGEventType.otherMouseDragged.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) | (1 << CGEventType.leftMouseUp.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) | (1 << CGEventType.rightMouseUp.rawValue) |
            (1 << CGEventType.otherMouseDown.rawValue) | (1 << CGEventType.otherMouseUp.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue) |
            (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue) |
            (1 << CGEventType.flagsChanged.rawValue)

        let refcon = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap,
            options: .defaultTap, eventsOfInterest: mask,
            callback: { _, type, event, refcon in
                let helper = Unmanaged<Helper>.fromOpaque(refcon!).takeUnretainedValue()
                return helper.onTap(type: type, event: event)
            }, userInfo: refcon)
        else {
            // No Accessibility/Input Monitoring permission (or policy block).
            emit(["e": "capture", "on": false, "ok": false])
            return
        }
        self.tap = tap
        let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        runLoopSource = src
        CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        capturing = true
        lastFlags = CGEvent(source: nil)?.flags ?? CGEventFlags(rawValue: 0)
        CGAssociateMouseAndMouseCursorPosition(0) // physical motion no longer moves our cursor
        warpSuppressUntil = CFAbsoluteTimeGetCurrent() + 0.12 // ignore the entry/park jitter
        pendDx = 0; pendDy = 0; hasPendMove = false
        let mt = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in self?.flushMove() }
        RunLoop.main.add(mt, forMode: .common)
        moveTimer = mt
        emit(["e": "capture", "on": true, "ok": true])
    }

    func stopCapture() {
        if let tap = tap { CGEvent.tapEnable(tap: tap, enable: false) }
        if let src = runLoopSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), src, .commonModes) }
        tap = nil; runLoopSource = nil
        capturing = false
        moveTimer?.invalidate(); moveTimer = nil
        pendDx = 0; pendDy = 0; hasPendMove = false
        CGAssociateMouseAndMouseCursorPosition(1)
        emit(["e": "capture", "on": false, "ok": true])
    }

    func onTap(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return nil
        }
        switch type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            // Warping our own cursor (to park it on entry/return) produces a synthetic
            // mouseMoved with a large delta. Swallow moves briefly after a warp so that
            // phantom motion isn't mistaken for the user pushing back across the edge.
            if CFAbsoluteTimeGetCurrent() < warpSuppressUntil { return nil }
            // Just accumulate here — no JSON/stdout in the hot path. A 120 Hz timer flushes.
            // (A slow tap callback gets the tap disabled by the OS, which both janks and
            // leaks motion to the local cursor.)
            pendDx += Int(event.getIntegerValueField(.mouseEventDeltaX))
            pendDy += Int(event.getIntegerValueField(.mouseEventDeltaY))
            hasPendMove = true
        case .leftMouseDown: flushMove(); emit(["e": "button", "button": "left", "down": true])
        case .leftMouseUp: flushMove(); emit(["e": "button", "button": "left", "down": false])
        case .rightMouseDown: flushMove(); emit(["e": "button", "button": "right", "down": true])
        case .rightMouseUp: flushMove(); emit(["e": "button", "button": "right", "down": false])
        case .otherMouseDown: flushMove(); emit(["e": "button", "button": "middle", "down": true])
        case .otherMouseUp: flushMove(); emit(["e": "button", "button": "middle", "down": false])
        case .scrollWheel:
            flushMove()
            let dy = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
            let dx = event.getIntegerValueField(.scrollWheelEventDeltaAxis2)
            emit(["e": "scroll", "dx": dx, "dy": dy])
        case .keyDown, .keyUp:
            flushMove()
            let vk = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
            if let name = vkToKey[vk] { emit(["e": "key", "key": name, "down": type == .keyDown]) }
        case .flagsChanged:
            flushMove()
            handleFlags(event.flags)
        default: break
        }
        return nil // swallow: local machine must not react while controlling the peer
    }

    func flushMove() {
        if !hasPendMove { return }
        let dx = pendDx, dy = pendDy
        pendDx = 0; pendDy = 0; hasPendMove = false
        if dx != 0 || dy != 0 { emit(["e": "move", "dx": dx, "dy": dy]) }
    }

    func handleFlags(_ flags: CGEventFlags) {
        for (name, _, mask) in modifiers where name.hasSuffix("Left") || name == "CapsLock" {
            let now = flags.contains(mask), was = lastFlags.contains(mask)
            if now != was { emit(["e": "key", "key": name, "down": now]) }
        }
        lastFlags = flags
    }

    // ----- injection (apply events to THIS machine) -----
    func warp(_ x: Int, _ y: Int) {
        if capturing { warpSuppressUntil = CFAbsoluteTimeGetCurrent() + 0.08 }
        CGWarpMouseCursorPosition(CGPoint(x: x, y: y))
    }

    func inject(_ ev: [String: Any]) {
        guard let type = ev["type"] as? String else { return }
        switch type {
        case "move":
            guard let x = ev["x"] as? Int ?? (ev["x"] as? Double).map({ Int($0) }),
                  let y = ev["y"] as? Int ?? (ev["y"] as? Double).map({ Int($0) }) else { return }
            let pt = CGPoint(x: x, y: y)
            CGWarpMouseCursorPosition(pt)
            let dragging = pressedButtons.contains("left")
            let mt: CGEventType = dragging ? .leftMouseDragged : .mouseMoved
            let mb: CGMouseButton = dragging ? .left : .left
            CGEvent(mouseEventSource: nil, mouseType: mt, mouseCursorPosition: pt, mouseButton: mb)?
                .post(tap: .cghidEventTap)
        case "button":
            let button = ev["button"] as? String ?? "left"
            let down = ev["down"] as? Bool ?? false
            let pt = cursor()
            let (mt, mb): (CGEventType, CGMouseButton)
            switch button {
            case "right": (mt, mb) = (down ? .rightMouseDown : .rightMouseUp, .right)
            case "middle": (mt, mb) = (down ? .otherMouseDown : .otherMouseUp, .center)
            default: (mt, mb) = (down ? .leftMouseDown : .leftMouseUp, .left)
            }
            if down { pressedButtons.insert(button) } else { pressedButtons.remove(button) }
            let e = CGEvent(mouseEventSource: nil, mouseType: mt, mouseCursorPosition: pt, mouseButton: mb)
            e?.post(tap: .cghidEventTap)
        case "scroll":
            let dx = (ev["dx"] as? Int) ?? Int((ev["dx"] as? Double) ?? 0)
            let dy = (ev["dy"] as? Int) ?? Int((ev["dy"] as? Double) ?? 0)
            CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                    wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)?.post(tap: .cghidEventTap)
        case "key":
            guard let name = ev["key"] as? String, let vk = keyToVK[name] else { return }
            let down = ev["down"] as? Bool ?? false
            if down { pressedKeys.insert(vk) } else { pressedKeys.remove(vk) }
            CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: down)?.post(tap: .cghidEventTap)
        case "release-all":
            releaseAll()
        default: break
        }
    }

    // ----- clipboard files (NSPasteboard) -----
    func clipStart() {
        if clipTimer != nil { return }
        lastClipChange = NSPasteboard.general.changeCount
        let t = Timer(timeInterval: 0.4, repeats: true) { [weak self] _ in self?.clipPoll() }
        RunLoop.main.add(t, forMode: .common)
        clipTimer = t
    }
    func clipStop() { clipTimer?.invalidate(); clipTimer = nil }

    func clipReadPaths() -> [String] {
        let pb = NSPasteboard.general
        let opts: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        guard let urls = pb.readObjects(forClasses: [NSURL.self], options: opts) as? [URL] else { return [] }
        return urls.map { $0.path }
    }
    func clipPoll() {
        let pb = NSPasteboard.general
        if pb.changeCount == lastClipChange { return }
        lastClipChange = pb.changeCount
        let paths = clipReadPaths()
        if !paths.isEmpty { emit(["e": "clip-files", "paths": paths]) }
    }
    func clipWrite(_ paths: [String]) {
        let pb = NSPasteboard.general
        pb.clearContents()
        let urls = paths.map { URL(fileURLWithPath: $0) as NSURL }
        pb.writeObjects(urls)
        lastClipChange = pb.changeCount // our own write must not echo back
        emit(["e": "clip-written", "n": paths.count])
    }

    func releaseAll() {
        for vk in pressedKeys { CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: false)?.post(tap: .cghidEventTap) }
        pressedKeys.removeAll()
        let pt = cursor()
        for b in pressedButtons {
            let (mt, mb): (CGEventType, CGMouseButton) = b == "right" ? (.rightMouseUp, .right) : b == "middle" ? (.otherMouseUp, .center) : (.leftMouseUp, .left)
            CGEvent(mouseEventSource: nil, mouseType: mt, mouseCursorPosition: pt, mouseButton: mb)?.post(tap: .cghidEventTap)
        }
        pressedButtons.removeAll()
    }
}

// ---------- command loop ----------
let helper = Helper()

func handle(_ line: String) {
    guard let data = line.data(using: .utf8),
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let c = obj["c"] as? String else { return }
    // All CG work must run on the main thread / main runloop.
    DispatchQueue.main.async {
        switch c {
        case "start": helper.start()
        case "stop": helper.stop()
        case "capture": helper.setCapture(obj["on"] as? Bool ?? false)
        case "inject": if let ev = obj["ev"] as? [String: Any] { helper.inject(ev) }
        case "warp":
            let x = (obj["x"] as? Int) ?? Int((obj["x"] as? Double) ?? 0)
            let y = (obj["y"] as? Int) ?? Int((obj["y"] as? Double) ?? 0)
            helper.warp(x, y)
        case "clip-start": helper.clipStart()
        case "clip-stop": helper.clipStop()
        case "clip-read": emit(["e": "clip-files", "paths": helper.clipReadPaths()])
        case "clip-write": if let paths = obj["paths"] as? [String] { helper.clipWrite(paths) }
        case "quit":
            helper.stopCapture(); CFRunLoopStop(CFRunLoopGetMain()); exit(0)
        default: break
        }
    }
}

// Read stdin on a background thread; dispatch commands to main.
let stdinQueue = DispatchQueue(label: "shareanw.stdin")
stdinQueue.async {
    var buffer = Data()
    let fh = FileHandle.standardInput
    while true {
        let chunk = fh.availableData
        if chunk.isEmpty { DispatchQueue.main.async { helper.stopCapture(); CFRunLoopStop(CFRunLoopGetMain()); exit(0) } ; break }
        buffer.append(chunk)
        while let nl = buffer.firstIndex(of: 0x0a) {
            let lineData = buffer.subdata(in: buffer.startIndex..<nl)
            buffer.removeSubrange(buffer.startIndex...nl)
            if let line = String(data: lineData, encoding: .utf8), !line.isEmpty { handle(line) }
        }
    }
}

let mainBounds = CGDisplayBounds(CGMainDisplayID())
emit(["e": "ready", "w": Int(mainBounds.width), "h": Int(mainBounds.height)])
CFRunLoopRun()
