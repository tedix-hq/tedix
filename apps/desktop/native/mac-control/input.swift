// Derived from MiG-NJU/MiniSkydive, Apache-2.0 (see LICENSE).
// https://github.com/MiG-NJU/MiniSkydive/blob/3c226bec170be70a6e536a2414df216b1cb6598c/app/Sources/MiniSkydiveKit/Input/QuartzActionExecutor.swift
// Tedix changes: replace the daemon protocol with a single reviewed action, use
// normalized coordinates and validate the foreground process before key input.
// Sending input and stopping it, apart from main.swift so that
// src/mac-takeover.test.ts can run it without posting anything to the Mac.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Marks the events Tedix sends. Everything else is the person's own input.
let tedixEvent: Int64 = 0x5445444958
/// Stop: the controller ended this helper.
var cancelled: sig_atomic_t = 0
/// Takeover: the person used the mouse or keyboard since this helper started.
var taken: sig_atomic_t = 0
/// Nothing new goes out after either of these. Releases still do.
func interrupted() -> Bool { cancelled != 0 || taken != 0 || getppid() == 1 }

func noteInput(_ kind: CGEventType, _ event: CGEvent) {
    if kind == .tapDisabledByTimeout || kind == .tapDisabledByUserInput ||
        event.getIntegerValueField(.eventSourceUserData) != tedixEvent { taken = 1 }
}

/// Listen only, on its own thread: reading a control can block the main one.
/// Without Input Monitoring every step is reviewed, and only Stop interrupts.
func watchPhysicalInput() {
    guard CGPreflightListenEventAccess() else { return }
    let ready = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
        let events: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel,
                                     .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]
        let mask = events.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                          eventsOfInterest: mask, callback: { _, kind, event, _ in
            noteInput(kind, event)
            return Unmanaged.passUnretained(event)
        }, userInfo: nil) else { ready.signal(); return }
        CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
        ready.signal()
        CFRunLoopRun()
    }
    ready.wait()
}

/// Parsed representation of a wire GUI action sent over `/v1/session`.
public enum WireGUIAction: Equatable, Sendable {
    case move(x: Double, y: Double)
    case click(x: Double, y: Double, button: String, clicks: Int)
    case drag(x1: Double, y1: Double, x2: Double, y2: Double)
    case scroll(x: Double, y: Double, dx: Int32, dy: Int32)
    case typeText(String)
    case press(keys: [String])
    case hold(x: Double, y: Double, keys: [String], milliseconds: Double)
}

/// Clean-room native macOS Quartz (CGEvent) executor with Retina display coordinate mapping.
public final class QuartzActionExecutor: @unchecked Sendable {
    private static let keycodeMap: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
        ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
        "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
        "home": 115, "pageup": 116, "page_up": 116, "forwarddelete": 117, "del": 117,
        "end": 119, "pagedown": 121, "page_down": 121,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]

    public init() {}

    /// The system calls around an event, replaced by the check.
    var post: (CGEvent) -> Void = { $0.post(tap: .cghidEventTap) }
    var front: () -> Int32? = { NSWorkspace.shared.frontmostApplication?.processIdentifier }
    var cursor: () -> CGPoint? = { CGEvent(source: nil)?.location }
    /// Something was held back, so the action did not run as reviewed.
    private var refused = false

    /// The one way out. Asks again right before each event; a release always goes.
    @discardableResult
    private func send(_ event: CGEvent, release: Bool = false) -> Bool {
        if !release && interrupted() {
            refused = true
            return false
        }
        event.setIntegerValueField(.eventSourceUserData, value: tedixEvent)
        post(event)
        return true
    }

    /// Down for as long as this action runs. Every mouse event carries them.
    private var held: CGEventFlags = []
    private var pressed: Set<CGKeyCode> = []
    private static let modifiers: [String: (CGKeyCode, CGEventFlags)] = {
        let command = (CGKeyCode(55), CGEventFlags.maskCommand), shift = (CGKeyCode(56), CGEventFlags.maskShift)
        let option = (CGKeyCode(58), CGEventFlags.maskAlternate), control = (CGKeyCode(59), CGEventFlags.maskControl)
        return ["cmd": command, "command": command, "meta": command, "super": command, "shift": shift, "alt": option, "opt": option, "option": option,
                "ctrl": control, "control": control]
    }()
    private func postKey(_ code: CGKeyCode, down: Bool, again: Bool = false) {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { return }
        if !down && pressed.remove(code) == nil { return }
        event.flags = held
        if again { event.setIntegerValueField(.keyboardEventAutorepeat, value: 1) }
        guard send(event, release: !down) else { return }
        if down { pressed.insert(code) }
        usleep(8_000)
    }
    /// Runs `work` with these keys down and always lets go of them.
    private func holding(_ keys: [String], _ work: () -> String?) -> String? {
        let down = keys.compactMap { Self.modifiers[$0] }
        for (code, flag) in down { held.insert(flag); postKey(code, down: true) }
        defer { for (code, flag) in down.reversed() { held.remove(flag); postKey(code, down: false) } }
        return work()
    }
    /// Waits, and ends early on stop, takeover, another app in front or when Tedix is gone.
    private func stay(_ milliseconds: Double, _ pid: Int32, _ tick: (Double) -> Void = { _ in }) -> String? {
        let start = DispatchTime.now().uptimeNanoseconds
        while true {
            let passed = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
            if passed >= min(milliseconds, 10_000) { return nil }
            if interrupted() { return "Interrupted" }
            if front() != pid { return "App changed" }
            tick(passed)
            usleep(10_000)
        }
    }

    /// Keep shared keys down between beats. Never catch up by replaying missed input.
    func cycle(_ beats: [String], _ request: Request, _ target: AXUIElement) -> String? {
        let app = AXUIElementCreateApplication(request.pid)
        AXUIElementSetMessagingTimeout(app, 0.05)
        let interval = request.y2
        guard request.action == "hold", request.background != true,
              (2...16).contains(beats.count), (50...500).contains(interval),
              interval * Double(beats.count) <= request.x2, request.x2 <= 30_000,
              !beats[0].contains(where: { key in beats.allSatisfy { $0.contains(key) } }),
              beats.allSatisfy({ $0.utf8.count <= 2 && $0.utf8.allSatisfy { (97...122).contains($0) } }),
              request.text == "cycle " + beats.map({ $0.isEmpty ? "-" : $0 }).joined(separator: " "),
              let window = frontWindow(request.pid), window > 0 else { return "Invalid key pattern" }
        var heldKeys: [CGKeyCode] = []
        defer { for key in heldKeys.reversed() { postKey(key, down: false) } }
        let start = ProcessInfo.processInfo.systemUptime
        func elapsed() -> Double { (ProcessInfo.processInfo.systemUptime - start) * 1000 }
        var index = 0
        while Double(index) * interval < request.x2 {
            let end = min(Double(index + 1) * interval, request.x2)
            guard frontWindow(request.pid) == window, keyboardOwner() == request.pid,
                  let focused = Reads(app, [kAXFocusedUIElementAttribute]).element(kAXFocusedUIElementAttribute),
                  CFEqual(focused, target),
                  front() == request.pid,
                  !interrupted(), elapsed() < end else { return "Interrupted" }
            let keys = beats[index % beats.count].compactMap { Self.keycodeMap[String($0)] }
            for key in heldKeys where !keys.contains(key) { postKey(key, down: false) }
            heldKeys.removeAll { !keys.contains($0) }
            for key in keys where !heldKeys.contains(key) {
                guard !interrupted(), elapsed() < end,
                      CGEventSource.flagsState(.combinedSessionState)
                        .intersection([.maskCommand, .maskAlternate, .maskControl, .maskShift]).isEmpty
                else { return "Interrupted" }
                heldKeys.append(key)
                postKey(key, down: true)
            }
            if let error = stay(end - elapsed(), request.pid) { return error }
            index += 1
        }
        return nil
    }

    /// Outside a text field an app reads each key by itself, like a calculator
    /// or a game: it would take only the first character of a longer event.
    var eachKey = false
    /// Clicks and drags with only these keys as their text keep them down.
    func perform(_ action: WireGUIAction, text: String, bounds: CGRect, pid: Int32, timed: Bool) -> String? {
        refused = false
        let error = dispatch(action, text: text, bounds: bounds, pid: pid, timed: timed)
        return error ?? (refused ? "Interrupted" : nil)
    }
    private func dispatch(_ action: WireGUIAction, text: String, bounds: CGRect, pid: Int32, timed: Bool) -> String? {
        let keys = text.lowercased().components(separatedBy: "+")
        var pointing = false
        if case .click = action { pointing = true }
        if case .drag = action { pointing = true }
        let size = CGSize(width: 1000, height: 1000)
        guard pointing, keys.allSatisfy({ Self.modifiers[$0] != nil }) else {
            return performQuartz(action: action, frameSize: size, bounds: bounds, pid: pid, timed: timed)
        }
        if timed { return "Unsupported scheduled action" }
        return holding(keys) { performQuartz(action: action, frameSize: size, bounds: bounds, pid: pid, timed: false) }
    }

    /// Map frame-space coordinates `(x, y)` in `frameSize` to macOS logical display coordinates.
    public static func mapToDisplayPoint(
        x: Double,
        y: Double,
        frameSize: CGSize,
        displayBounds: CGRect
    ) -> CGPoint {
        guard frameSize.width > 0, frameSize.height > 0 else {
            return CGPoint(
                x: displayBounds.origin.x + min(max(0, x), displayBounds.width),
                y: displayBounds.origin.y + min(max(0, y), displayBounds.height)
            )
        }
        let nx = min(max(0.0, x / Double(frameSize.width)), 1.0)
        let ny = min(max(0.0, y / Double(frameSize.height)), 1.0)
        return CGPoint(
            x: displayBounds.origin.x + nx * Double(displayBounds.width),
            y: displayBounds.origin.y + ny * Double(displayBounds.height)
        )
    }

    /// Convert wire scroll deltas (`dy > 0` scrolls down, `dx > 0` scrolls right, see `prompts.py`)
    /// to Quartz wheel values, where positive `wheel1` scrolls up and positive `wheel2` scrolls left.
    /// Mirrors `-dy, -dx` in the Python macOS executor (`actions/executor.py`).
    public static func quartzWheelDeltas(dx: Int32, dy: Int32) -> (wheel1: Int32, wheel2: Int32) {
        (-dy, -dx)
    }

    func performQuartz(action: WireGUIAction, frameSize: CGSize, bounds: CGRect, pid: Int32, timed: Bool) -> String? {
        switch action {
        case .move(let x, let y):
            let pt = Self.mapToDisplayPoint(x: x, y: y, frameSize: frameSize, displayBounds: bounds)
            postMouse(.mouseMoved, at: pt, button: .left)
            return nil

        case .click(let x, let y, let btn, let clicks):
            let pt = Self.mapToDisplayPoint(x: x, y: y, frameSize: frameSize, displayBounds: bounds)
            if !timed {
                postMouse(.mouseMoved, at: pt, button: .left)
                usleep(12_000)
            }
            let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton) = {
                switch btn {
                case "right": return (.rightMouseDown, .rightMouseUp, .right)
                case "middle": return (.otherMouseDown, .otherMouseUp, .center)
                default: return (.leftMouseDown, .leftMouseUp, .left)
                }
            }()
            for clickIndex in 1...max(1, clicks) {
                guard postMouse(downType, at: pt, button: cgBtn, clickState: Int64(clickIndex)) else { return "Interrupted" }
                usleep(22_000)
                postMouse(upType, at: pt, button: cgBtn, clickState: Int64(clickIndex), release: true)
                if clickIndex < clicks { usleep(45_000) }
            }
            return nil

        case .drag(let x1, let y1, let x2, let y2):
            let p1 = Self.mapToDisplayPoint(x: x1, y: y1, frameSize: frameSize, displayBounds: bounds)
            let p2 = Self.mapToDisplayPoint(x: x2, y: y2, frameSize: frameSize, displayBounds: bounds)
            if !timed {
                postMouse(.mouseMoved, at: p1, button: .left)
                usleep(15_000)
            }
            guard postMouse(.leftMouseDown, at: p1, button: .left) else { return "Interrupted" }
            usleep(25_000)
            // Interrupted, the button comes up where the pointer is now.
            func letGo() -> String {
                postMouse(.leftMouseUp, at: cursor() ?? p1, button: .left, release: true)
                return "Interrupted"
            }
            let steps = 16
            for i in 1...steps {
                let t = CGFloat(i) / CGFloat(steps)
                let cur = CGPoint(x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t)
                guard postMouse(.leftMouseDragged, at: cur, button: .left) else { return letGo() }
                usleep(8_000)
            }
            if interrupted() { return letGo() }
            postMouse(.leftMouseUp, at: p2, button: .left, release: true)
            return nil

        case .scroll(let x, let y, let dx, let dy):
            let pt = Self.mapToDisplayPoint(x: x, y: y, frameSize: frameSize, displayBounds: bounds)
            postMouse(.mouseMoved, at: pt, button: .left)
            usleep(10_000)
            let wheel = Self.quartzWheelDeltas(dx: dx, dy: dy)
            if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: wheel.wheel1, wheel2: wheel.wheel2, wheel3: 0) {
                send(ev)
            }
            return nil

        case .typeText(let text):
            let utf16 = Array(text.utf16)
            // Post in small chunks so macOS apps receive long CJK/Unicode strings reliably
            var offset = 0
            while offset < utf16.count {
                if interrupted() || front() != pid { return "Interrupted" }
                var end = min(utf16.count, offset + (eachKey ? 1 : 16))
                // Keep the two halves of one character together.
                if (0xD800...0xDBFF).contains(utf16[end - 1]) { end += eachKey && end < utf16.count ? 1 : -1 }
                if end <= offset { end = offset + 1 }
                var chunk = Array(utf16[offset..<end])
                // An app that reads keys may go by the key and not by its character.
                // The number pad has * and + as keys of their own, without Shift.
                let name = eachKey ? String(utf16CodeUnits: chunk, count: chunk.count).lowercased() : ""
                let pad: CGKeyCode? = name == "*" ? 67 : name == "+" ? 69 : nil
                let key = pad ?? (name.count == 1 ? Self.keycodeMap[name] : nil) ?? 0
                if let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true),
                   let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) {
                    down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                    up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                    // Whatever was down before, this is plain text.
                    down.flags = pad == nil ? [] : .maskNumericPad
                    up.flags = down.flags
                    guard send(down) else { return "Interrupted" }
                    usleep(6_000)
                    send(up, release: true)
                }
                offset = end
                usleep(10_000)
            }
            return nil

        case .hold(let x, let y, let keys, let milliseconds):
            if keys.isEmpty {
                let pt = Self.mapToDisplayPoint(x: x, y: y, frameSize: frameSize, displayBounds: bounds)
                postMouse(.mouseMoved, at: pt, button: .left)
                usleep(12_000)
                guard postMouse(.leftMouseDown, at: pt, button: .left) else { return "Interrupted" }
                defer { postMouse(.leftMouseUp, at: cursor() ?? pt, button: .left, release: true) }
                return stay(milliseconds, pid)
            }
            let main = keys.filter { Self.modifiers[$0] == nil }
            guard main.count <= 1, main.allSatisfy({ Self.keycodeMap[$0] != nil }) else {
                return "unknown_key: \(keys.joined(separator: "+"))"
            }
            return holding(keys) {
                guard let code = main.first.flatMap({ Self.keycodeMap[$0] }) else { return stay(milliseconds, pid) }
                postKey(code, down: true)
                defer { postKey(code, down: false) }
                // A held key repeats, as on a keyboard.
                var next = 400.0
                return stay(milliseconds, pid) { passed in
                    if passed >= next { next = passed + 40; postKey(code, down: true, again: true) }
                }
            }

        case .press(let keys):
            let main = keys.filter { Self.modifiers[$0] == nil }
            guard main.count == 1, let code = Self.keycodeMap[main[0]] else {
                return "unknown_key: \(keys.joined(separator: "+"))"
            }
            // Real presses of Command and the like. With only a flag on the other
            // key macOS takes them as still down, and text typed next is lost.
            return holding(keys) {
                postKey(code, down: true)
                usleep(12_000)
                postKey(code, down: false)
                return nil
            }
        }
    }

    @discardableResult
    private func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64 = 1,
                           release: Bool = false) -> Bool {
        guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            return false
        }
        if !held.isEmpty { ev.flags = held }
        if clickState > 1 {
            ev.setIntegerValueField(.mouseEventClickState, value: clickState)
        }
        return send(ev, release: release)
    }

}
