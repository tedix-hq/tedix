// Derived from MiG-NJU/MiniSkydive, Apache-2.0 (see LICENSE).
// https://github.com/MiG-NJU/MiniSkydive/blob/3c226bec170be70a6e536a2414df216b1cb6598c/app/Sources/MiniSkydiveKit/Input/QuartzActionExecutor.swift
// Tedix changes: replace the daemon protocol with a single reviewed action, use
// normalized coordinates and validate the foreground process before key input.
import CryptoKit
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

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
        if down {
            guard cancelled == 0 else { return }
            pressed.insert(code)
        } else if pressed.remove(code) == nil { return }
        event.flags = held
        event.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
        if again { event.setIntegerValueField(.keyboardEventAutorepeat, value: 1) }
        event.post(tap: .cghidEventTap)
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
            if cancelled != 0 || getppid() == 1 { return "Interrupted" }
            if NSWorkspace.shared.frontmostApplication?.processIdentifier != pid { return "App changed" }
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
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == request.pid,
                  cancelled == 0, getppid() != 1, elapsed() < end else { return "Interrupted" }
            let keys = beats[index % beats.count].compactMap { Self.keycodeMap[String($0)] }
            for key in heldKeys where !keys.contains(key) { postKey(key, down: false) }
            heldKeys.removeAll { !keys.contains($0) }
            for key in keys where !heldKeys.contains(key) {
                guard cancelled == 0, elapsed() < end,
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
                if cancelled != 0 { return "Interrupted" }
                postMouse(downType, at: pt, button: cgBtn, clickState: Int64(clickIndex))
                usleep(22_000)
                postMouse(upType, at: pt, button: cgBtn, clickState: Int64(clickIndex))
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
            if cancelled != 0 { return "Interrupted" }
            postMouse(.leftMouseDown, at: p1, button: .left)
            usleep(25_000)
            let steps = 16
            for i in 1...steps {
                if cancelled != 0 {
                    postMouse(.leftMouseUp, at: CGEvent(source: nil)?.location ?? p1, button: .left)
                    return "Interrupted"
                }
                let t = CGFloat(i) / CGFloat(steps)
                let cur = CGPoint(x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t)
                postMouse(.leftMouseDragged, at: cur, button: .left)
                usleep(8_000)
            }
            postMouse(.leftMouseUp, at: p2, button: .left)
            return nil

        case .scroll(let x, let y, let dx, let dy):
            let pt = Self.mapToDisplayPoint(x: x, y: y, frameSize: frameSize, displayBounds: bounds)
            postMouse(.mouseMoved, at: pt, button: .left)
            usleep(10_000)
            let wheel = Self.quartzWheelDeltas(dx: dx, dy: dy)
            guard cancelled == 0 else { return "Interrupted" }
            if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: wheel.wheel1, wheel2: wheel.wheel2, wheel3: 0) {
                ev.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
                ev.post(tap: .cghidEventTap)
            }
            return nil

        case .typeText(let text):
            let utf16 = Array(text.utf16)
            // Post in small chunks so macOS apps receive long CJK/Unicode strings reliably
            var offset = 0
            while offset < utf16.count {
                if cancelled != 0 || NSWorkspace.shared.frontmostApplication?.processIdentifier != pid { return "Interrupted" }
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
                    down.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
                    up.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
                    guard cancelled == 0 else { return "Interrupted" }
                    down.post(tap: .cghidEventTap)
                    usleep(6_000)
                    up.post(tap: .cghidEventTap)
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
                if cancelled != 0 { return "Interrupted" }
                postMouse(.leftMouseDown, at: pt, button: .left)
                defer { postMouse(.leftMouseUp, at: CGEvent(source: nil)?.location ?? pt, button: .left) }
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

    private func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64 = 1) {
        guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            return
        }
        ev.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
        if !held.isEmpty { ev.flags = held }
        if clickState > 1 {
            ev.setIntegerValueField(.mouseEventClickState, value: clickState)
        }
        ev.post(tap: .cghidEventTap)
    }

}

// Only normal windows can receive a task grant. Ignore floating toolbars.
func windows() -> [[String:Any]] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
    return list.filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
}

func frontWindow(_ pid: Int32) -> UInt32? {
    let owned = windows().filter { $0[kCGWindowOwnerPID as String] as? Int32 == pid }
    if owned.count <= 1 { return owned.first?[kCGWindowNumber as String] as? UInt32 }
    // Screen sharing can put a small auxiliary window ahead of the document.
    let application = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(application, 0.4)
    var focused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(application, kAXFocusedWindowAttribute as CFString, &focused) == .success,
          let window = focused, CFGetTypeID(window) == AXUIElementGetTypeID(),
          let frame = axFrame(window as! AXUIElement) else { return nil }
    let matches = owned.filter { entry in
        guard let box = entry[kCGWindowBounds as String] as? [String:Any] else { return false }
        return CGRect(dictionaryRepresentation: box as CFDictionary) == frame
    }
    if matches.count <= 1 { return matches.first?[kCGWindowNumber as String] as? UInt32 }
    // Windows of one app often open at the very same place. The focused one
    // is then the one with its title, or else the frontmost of them: the
    // list runs from front to back.
    var title: CFTypeRef?
    if AXUIElementCopyAttributeValue(window as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success,
       let name = title as? String {
        let named = matches.filter { $0[kCGWindowName as String] as? String == name }
        if named.count == 1 { return named[0][kCGWindowNumber as String] as? UInt32 }
    }
    return matches[0][kCGWindowNumber as String] as? UInt32
}
// Listen-only takeover adapted from Freefall. Never transmit key values.
// Globals: the event tap callback is a C function and cannot capture locals.
let modifiers: [String: CGEventFlags] = [
    "Control": .maskControl, "Alt": .maskAlternate,
    "Shift": .maskShift, "Command": .maskCommand,
]
let modifierMask = modifiers.values.reduce(CGEventFlags()) { $0.union($1) }
let revise = (CommandLine.arguments.dropFirst(2).first ?? "").split(separator: "+")
    .compactMap { modifiers[String($0)] }.reduce(CGEventFlags()) { $0.union($1) }
if CommandLine.arguments.dropFirst().first == "monitor" {
    let events: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .mouseMoved, .leftMouseDragged]
    let mask = events.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, kind, event, _ in
        if kind == .tapDisabledByTimeout || kind == .tapDisabledByUserInput { exit(2) }
        if event.getIntegerValueField(.eventSourceUserData) != 0x5445444958 {
            if kind == .keyDown {
                let key = event.getIntegerValueField(.keyboardEventKeycode)
                // Electron handles this accelerator. It navigates the panel, not the task.
                if key == 36 && !revise.isEmpty && event.flags.intersection(modifierMask) == revise {
                    return Unmanaged.passUnretained(event)
                }
                print(key == 53 ? "escape" : "input")
            } else if kind == .leftMouseDown {
                let point = event.location
                print("click \(Int(point.x)) \(Int(point.y))")
            } else {
                print(kind == .mouseMoved ? "move" : "input")
            }
            fflush(stdout)
        }
        return Unmanaged.passUnretained(event)
    }, userInfo: nil) else { exit(2) }
    CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    print("ready")
    fflush(stdout)
    CFRunLoopRun()
    exit(2)
}
func rect(_ window: UInt32) -> CGRect? {
    guard let entry = windows().first(where: { $0[kCGWindowNumber as String] as? UInt32 == window }),
          let box = entry[kCGWindowBounds as String] as? [String:Any] else { return nil }
    return CGRect(dictionaryRepresentation: box as CFDictionary)
}
func windowBounds(_ frame: CGRect) -> String {
    [frame.minX,frame.minY,frame.width,frame.height].map { String(Double($0)) }.joined(separator:",")
}
// ReplayKit can show a system alert after capture has already returned. It
// can float over another app without becoming the frontmost application.
if CommandLine.arguments.last == "wait-screen-alert" {
    let presenters = ["com.apple.UserNotificationCenter", "com.apple.CoreServicesUIAgent"]
    func alertVisible() -> Bool {
        let owners = Set(presenters.flatMap {
            NSRunningApplication.runningApplications(withBundleIdentifier: $0).map(\.processIdentifier)
        })
        guard !owners.isEmpty else { return false }
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]]
        return list?.contains { info in
            guard let pid = info[kCGWindowOwnerPID as String] as? Int32,
                  owners.contains(pid),
                  let box = info[kCGWindowBounds as String] as? [String:Any],
                  let frame = CGRect(dictionaryRepresentation: box as CFDictionary) else { return false }
            return frame.width > 1 && frame.height > 1
        } ?? false
    }
    let startup = ProcessInfo.processInfo.systemUptime + 0.6
    var sawAlert = false
    repeat {
        if alertVisible() { sawAlert = true }
        else if sawAlert || ProcessInfo.processInfo.systemUptime >= startup { break }
        Thread.sleep(forTimeInterval: 0.15)
    } while true
    if sawAlert && NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.systempreferences" {
        fail("Check Screen Recording in System Settings before sharing your screen.")
    }
    print(sawAlert ? "dismissed" : "none")
    exit(0)
}
// Activation history is separate from Input Monitoring. Manual review must
// work without permission to observe keyboard or pointer events.
if CommandLine.arguments.last == "front-monitor" {
    let workspace = NSWorkspace.shared
    let parent = getppid()
    var previous: NSRunningApplication?
    func report(_ application: NSRunningApplication?) {
        let pid = application?.processIdentifier ?? 0
        // Only resolve a window when Tedix takes focus. Keep no titles or screen content.
        if pid == parent, let prior = previous, !prior.isTerminated,
           let id = frontWindow(prior.processIdentifier) {
            print(pid, prior.processIdentifier, id)
        } else {
            print(pid)
        }
        if pid != parent { previous = application }
        fflush(stdout)
    }
    let observer = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
        report(note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
    }
    report(workspace.frontmostApplication)
    CFRunLoopRun()
    workspace.notificationCenter.removeObserver(observer)
    exit(2)
}
/// Apps built on Chromium describe their controls only some time after someone
/// asked. Ask before the model plans, so that most of it is over by then.
func wake(_ pid: Int32, _ frame: CGRect?) {
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.1)
    // Chrome activates native accessibility when the application role is read.
    // Request it during observation, before checking the actual focused field.
    var role: CFTypeRef?
    AXUIElementCopyAttributeValue(root, kAXRoleAttribute as CFString, &role)
    AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    guard let frame = frame else { return }
    var hit: AXUIElement?
    AXUIElementCopyElementAtPosition(root, Float(frame.midX), Float(frame.midY), &hit)
}
guard let app = NSWorkspace.shared.frontmostApplication,
      app.bundleIdentifier != "com.apple.loginwindow",
      let session = CGSessionCopyCurrentDictionary() as? [String:Any],
      session["CGSSessionScreenIsLocked"] as? Bool != true else { fail("No unlocked session") }
// Undo activation by our panel only. Never raise a different window, even
// within the same app, or switch away from a third app that came forward.
/// Brings an app to the front and says whether it got there. Since macOS 14
/// `activate` is only a request, which the system may ignore from a helper
/// that is not the active app. Accessibility, which Tedix already has, sets
/// the front app directly. `window`: that one must be its front window too.
func bringForward(_ owner: NSRunningApplication, window: UInt32? = nil) -> Bool {
    let pid = owner.processIdentifier
    AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    owner.activate(options: [.activateIgnoringOtherApps])
    for _ in 0..<30 {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
           window == nil || frontWindow(pid) == window { return true }
        usleep(10_000)
        RunLoop.current.run(until: Date())
    }
    return false
}
if CommandLine.arguments.count == 6 && CommandLine.arguments[1] == "restore" {
    let args = CommandLine.arguments
    guard let own = Int32(args[2]), app.processIdentifier == own,
          let pid = Int32(args[3]), pid != own,
          let id = UInt32(args[4]), id != 0, AXIsProcessTrusted(),
          let owner = NSRunningApplication(processIdentifier: pid),
          frontWindow(pid) == id, let frame = rect(id),
          // "any": a person may move or resize the window between two requests.
          args[5] == "any" || windowBounds(frame) == args[5],
          NSWorkspace.shared.frontmostApplication?.processIdentifier == own,
          bringForward(owner, window: id) else { fail("Window changed") }
    exit(0)
}
// A display task can bring a visible window forward, never click through it.
// Check the same point again before raising. A fresh plan chooses the control.
if CommandLine.arguments.count == 6 && CommandLine.arguments[1] == "destination" {
    let args = CommandLine.arguments
    guard let display = UInt32(args[2]), CGDisplayIsActive(display) != 0,
          let x = Double(args[3]), let y = Double(args[4]),
          let expected = UInt32(args[5]), AXIsProcessTrusted() else { fail("Missing display") }
    let area = CGDisplayBounds(display)
    let point = CGPoint(x: area.minX + x * area.width/1000, y: area.minY + y * area.height/1000)
    // Tedix's own windows are never where a task is heading.
    guard area.contains(point), let hit = windows().first(where: {
        guard $0[kCGWindowOwnerPID as String] as? Int32 != getppid(),
              let box = $0[kCGWindowBounds as String] as? [String:Any],
              let frame = CGRect(dictionaryRepresentation: box as CFDictionary) else { return false }
        return frame.contains(point)
    }), let id = hit[kCGWindowNumber as String] as? UInt32,
        let pid = hit[kCGWindowOwnerPID as String] as? Int32,
        let owner = NSRunningApplication(processIdentifier: pid), owner.activationPolicy == .regular,
        let frame = rect(id) else { fail("Missing destination") }
    if expected == 0 { print(id); exit(0) }
    guard expected == id, let r = try? JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile()),
          r.pid == app.processIdentifier, r.window == frontWindow(r.pid),
          r.action == "click", r.x == x, r.y == y, r.display == display else { fail("Window changed") }
    var name: String?
    // The control under the point must still be the checked one, in the
    // window that comes forward. This only raises it and never clicks.
    guard identity(r, &name, owner: pid) == r.target else { fail("Control changed") }
    if frontWindow(pid) != id {
        let application = AXUIElementCreateApplication(pid)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &value) == .success,
              let items = value as? [AXUIElement] else { fail("No windows") }
        let matches = items.filter { axFrame($0) == frame }
        guard matches.count == 1, AXUIElementPerformAction(matches[0], kAXRaiseAction as CFString) == .success else { fail("Ambiguous window") }
    }
    guard bringForward(owner, window: id) else { fail("Window changed") }
    exit(0)
}
// A window capture remains valid when the toolbar is the active app.
// Never substitute the foreground window for a missing capture target.
// Ephemeral planning identity only. Never read field values or selected text.
func planningFocus(_ pid: pid_t, _ window: UInt32) -> String {
    guard window != 0, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          frontWindow(pid) == window else { return "-" }
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.3)
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &raw) == .success,
          let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return "-" }
    let field = raw as! AXUIElement
    var owner: pid_t = 0
    guard AXUIElementGetPid(field, &owner) == .success, owner == pid else { return "-" }
    var stamp = String(CFHash(field))
    var selection: CFTypeRef?
    AXUIElementSetMessagingTimeout(field, 0.3)
    let status = AXUIElementCopyAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, &selection)
    if status == .success, let selection, CFGetTypeID(selection) == AXValueGetTypeID() {
        var range = CFRange()
        guard AXValueGetValue(selection as! AXValue, .cfRange, &range) else { return "-" }
        stamp += ":\(range.location):\(range.length)"
    } else if status != .attributeUnsupported && status != .noValue { return "-" }
    return Data(SHA256.hash(data: Data(stamp.utf8))).base64EncodedString()
}
// Walk roles and names, never field values. Unknown accessibility state fails closed.
func checkMemoryWindow(_ id: UInt32, _ pid: pid_t, _ frame: CGRect) {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, frontWindow(pid) == id,
          rect(id) == frame, !IsSecureEventInputEnabled(), AXIsProcessTrusted() else { fail("Window is private") }
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.1)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &value) == .success,
          let windows = value as? [AXUIElement] else { fail("Window is private") }
    let matches = windows.filter { axFrame($0) == frame }
    guard matches.count == 1 else { fail("Window is private") }
    var nodes = matches
    var visited = 0
    let deadline = ProcessInfo.processInfo.systemUptime + 0.15
    while let node = nodes.popLast() {
        visited += 1
        guard visited < 1500, ProcessInfo.processInfo.systemUptime < deadline else { fail("Window is private") }
        let item = Reads(node, [kAXRoleAttribute] + textKeys + nameKeys + secretKeys.filter { !nameKeys.contains($0) })
        guard let role = item.text(kAXRoleAttribute), role != "AXUnknown" else { fail("Window is private") }
        if ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role), secretField(item) {
            fail("Window is private")
        }
        if item.text(kAXSubroleAttribute) == "AXSecureTextField" || item["AXProtectedContent"] as? Bool == true {
            fail("Window is private")
        }
        var children: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &children)
        if status == .success, let children = children as? [AXUIElement] {
            nodes.append(contentsOf: children)
        } else if status != .attributeUnsupported && status != .noValue {
            fail("Window is private")
        }
    }
    guard visited > 1, !IsSecureEventInputEnabled(), frontWindow(pid) == id, rect(id) == frame else { fail("Window is private") }
}
// A separate capture avoids copying other visible apps from a shared display.
if CommandLine.arguments.count == 4 && CommandLine.arguments[1] == "memory-window" {
    guard #available(macOS 14, *), let id = UInt32(CommandLine.arguments[2]),
          let pid = Int32(CommandLine.arguments[3]), let frame = rect(id),
          frame.width > 0, frame.height > 0 else { fail("Window is private") }
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let window = content.windows.first(where: {
                $0.windowID == id && $0.owningApplication?.processID == pid
            }) else { fail("Window is private") }
            checkMemoryWindow(id, pid, frame)
            let settings = SCStreamConfiguration()
            let scale = min(1, 640 / max(frame.width, frame.height))
            settings.width = max(1, Int(frame.width * scale))
            settings.height = max(1, Int(frame.height * scale))
            settings.showsCursor = false
            let image = try await SCScreenshotManager.captureImage(
                contentFilter: SCContentFilter(desktopIndependentWindow: window), configuration: settings)
            checkMemoryWindow(id, pid, frame)
            let bitmap = NSBitmapImageRep(cgImage: image)
            guard let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.72]),
                  jpeg.count <= 180_000 else { fail("Window picture unavailable") }
            print(jpeg.base64EncodedString())
            exit(0)
        } catch { fail("Window picture unavailable") }
    }
    RunLoop.main.run()
    exit(1)
}
let activateInFront = CommandLine.arguments.count == 5 && CommandLine.arguments[1] == "activate"
if activateInFront || (CommandLine.arguments.count == 3 && ["window", "plan-window", "activate"].contains(CommandLine.arguments[1])) {
    guard let id = UInt32(CommandLine.arguments[2]),
          let entry = windows().first(where: { $0[kCGWindowNumber as String] as? UInt32 == id }),
          let pid = entry[kCGWindowOwnerPID as String] as? Int32,
          let owner = NSRunningApplication(processIdentifier: pid),
          let frame = rect(id) else { fail("Shared window unavailable") }
    if CommandLine.arguments[1] == "activate" {
        guard let activeWindow = frontWindow(pid) else { fail("Select the window in its app") }
        // Exit status 3 tells the desktop controller the capture is still usable.
        guard activeWindow == id else { fail("Another window is focused in its app", status: 3) }
        if activateInFront {
            guard pid == Int32(CommandLine.arguments[3]), windowBounds(frame) == CommandLine.arguments[4],
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { fail("App changed") }
        }
        // The caller reads what is in front afterwards.
        _ = bringForward(owner, window: id)
        exit(0)
    }
    print(pid)
    print(owner.localizedName ?? "Shared app")
    print(id)
    print(owner.bundleIdentifier ?? "-")
    print([frame.minX,frame.minY,frame.width,frame.height].map { String(Double($0)) }.joined(separator:","))
    wake(pid, frame)
    if CommandLine.arguments[1] == "plan-window" { print(planningFocus(pid, id)) }
    exit(0)
}
if let command = CommandLine.arguments.last, ["front", "focus", "plan-front", "plan-focus"].contains(command) {
    print(app.processIdentifier)
    print(app.localizedName ?? "Active app")
    let id = frontWindow(app.processIdentifier) ?? 0
    print(id)
    print(app.bundleIdentifier ?? "-")
    if let frame = rect(id) {
        print(windowBounds(frame))
    }
    if command == "front" || command == "plan-front" { wake(app.processIdentifier, rect(id)) }
    if command.hasPrefix("plan-") { print(planningFocus(app.processIdentifier, id)) }
    exit(0)
}
/// Where keys go now. A non-activating panel can have them while another app is in front.
func keyboardOwner() -> pid_t? {
    let wide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(wide, 0.3)
    var focused: CFTypeRef?
    var pid: pid_t = 0
    guard AXUIElementCopyAttributeValue(wide, kAXFocusedApplicationAttribute as CFString, &focused) == .success,
          let focused, CFGetTypeID(focused) == AXUIElementGetTypeID(),
          AXUIElementGetPid(focused as! AXUIElement, &pid) == .success, pid > 0 else { return nil }
    return pid
}
if CommandLine.arguments.last == "keyboard" {
    print(keyboardOwner() ?? 0)
    exit(0)
}
/// Whether the app's own focus is inside this window. Reads no content.
/// This is no proof that keys arrive there: the app reports the same focus
/// while a Tedix panel or another app's floating panel has the keyboard.
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "keyboard-window" {
    guard let id = UInt32(CommandLine.arguments[2]),
          let entry = windows().first(where: { $0[kCGWindowNumber as String] as? UInt32 == id }),
          let pid = entry[kCGWindowOwnerPID as String] as? Int32,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          frontWindow(pid) == id, let frame = rect(id) else { print(0); exit(0) }
    let application = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(application, 0.4)
    var focused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(application, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
          let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { print(0); exit(0) }
    let element = focused as! AXUIElement
    var holder: CFTypeRef?
    var window = element
    if AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &holder) == .success,
       let holder, CFGetTypeID(holder) == AXUIElementGetTypeID() { window = holder as! AXUIElement }
    print(axFrame(window) == frame ? 1 : 0)
    exit(0)
}
guard var r = try? JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile()),
      CGDisplayIsActive(r.display) != 0, AXIsProcessTrusted() else { fail("Check Accessibility and the shared display") }
if let bundle = NSRunningApplication(processIdentifier: r.pid)?.bundleIdentifier?.lowercased(),
   ["com.apple.securityagent", "com.apple.usernotificationcenter", "com.apple.coreauthui", "com.apple.security.authorizationhost"].contains(bundle) {
    fail("System permissions require the person")
}
// Let an in-flight key or button release finish when the session stops.
var cancelled: sig_atomic_t = 0
signal(SIGTERM) { _ in cancelled = 1 }
func checkDeadline() {
    if let timing = r.timing,
       Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1_000_000 >= timing.expiryUptimeMs {
        fail("Scheduled action expired")
    }
}
checkDeadline()
if r.timing != nil {
    guard r.background != true, r.noteBody != true, r.window != nil,
          ["click", "drag", "type", "press"].contains(r.action) else { fail("Unsupported scheduled action") }
}
// Adapted from Freefall Executor.axClick and replaceSelection (97f98bf, MIT).
// Never focus a field or fall through to global input.
if r.background == true {
    let typing = r.action == "type"
    guard typing || r.action == "click" || r.action == "drag", let id = r.window, id != 0, r.pid > 0,
          (0..<1000).contains(r.x), (0..<1000).contains(r.y),
          let frame = rect(id) else { fail("Select a window and a button") }
    let display = CGDisplayBounds(r.display)
    let point = CGPoint(x: display.minX + r.x * display.width / 1000,
                        y: display.minY + r.y * display.height / 1000)
    let root = AXUIElementCreateApplication(r.pid)
    AXUIElementSetMessagingTimeout(root, 0.25)
    func read(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, key as CFString, &result) == .success ? result : nil
    }
    // AX windows have no public CGWindowID. Require a unique match on
    // both sides so stacked, same-sized documents cannot be confused.
    let matching = windows().filter { entry in
        guard entry[kCGWindowOwnerPID as String] as? Int32 == r.pid,
              let box = entry[kCGWindowBounds as String] as? [String:Any] else { return false }
        return CGRect(dictionaryRepresentation: box as CFDictionary) == frame
    }
    guard frame.contains(point), matching.count == 1,
          matching.first?[kCGWindowNumber as String] as? UInt32 == id,
          let owned = read(root, kAXWindowsAttribute) as? [AXUIElement] else { fail("Window changed") }
    let candidates = owned.filter { axFrame($0) == frame }
    guard candidates.count == 1, let window = candidates.first else { fail("Ambiguous window") }
    let windowReads = Reads(window, dialogKeys + [kAXTitleAttribute])
    if isDialog(windowReads) { fail("Handle the dialog yourself") }
    guard windowReads.answered(kAXTitleAttribute) else { failUnreadable() }
    let windowTitle = windowReads.text(kAXTitleAttribute) ?? ""
    // Safari can send AXValue to a different, focused field and discard a drag.
    // A read after the write is too late. Keep these actions in the foreground
    // for Safari and unverified web views. AXPress still targets the button.
    func supportsDirectInput(_ node: AXUIElement) -> Bool {
        if NSRunningApplication(processIdentifier: r.pid)?.bundleIdentifier?.hasPrefix("com.apple.Safari") == true {
            return false
        }
        var current = node
        for _ in 0..<32 {
            if CFEqual(current, window) { return true }
            let item = Reads(current, [kAXRoleAttribute, kAXParentAttribute])
            guard let role = item.text(kAXRoleAttribute) else { return false }
            if role == "AXWebArea" { return read(current, "ChromeAXNodeId") != nil }
            guard let parent = item.element(kAXParentAttribute) else { return false }
            current = parent
        }
        return false
    }
    if r.action == "drag" {
        // Freefall EventPoster.deliver and mouse dispatch (MIT). Route every
        // event to one process and one window, including the final release.
        let end = CGPoint(x: display.minX + r.x2 * display.width / 1000,
                          y: display.minY + r.y2 * display.height / 1000)
        let interior = frame.insetBy(dx: 4, dy: 4)
        guard interior.contains(point), interior.contains(end), min(point.y, end.y) >= frame.minY + 36,
              point != end, display.contains(end),
              let underPointer = CGEventField(rawValue: 91),
              let canHandle = CGEventField(rawValue: 92) else { fail("Drag outside content") }
        var parts = [String(r.pid), String(id), String(describing: frame), windowTitle]
        for location in [point, end] {
            var hit: AXUIElement?
            guard elementAt(root, location, &hit, settle: true) == .success,
                  let node = hit,
                  case let item = Reads(node, [kAXWindowAttribute, kAXRoleAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXIdentifierAttribute,
                                               kAXTitleAttribute, kAXParentAttribute]),
                  let owner = item[kAXWindowAttribute], CFEqual(owner, window),
                  let role = item.text(kAXRoleAttribute),
                  ["AXGroup","AXImage","AXScrollArea","AXLayoutArea","AXSlider","AXSplitGroup","AXSplitter","AXCanvas"].contains(role),
                  let bounds = controlFrame(item), bounds.contains(location),
                  item.answered(kAXIdentifierAttribute, kAXTitleAttribute),
                  supportsDirectInput(node) else { fail("Not a draggable surface") }
            parts += instance(node, [item])
            parts += [String(describing: location), role, String(describing: bounds),
                      item.text(kAXIdentifierAttribute) ?? "", item.text(kAXTitleAttribute) ?? ""]
        }
        guard let encoded = try? JSONEncoder().encode(parts) else { fail("Missing drag target") }
        let hash = Data(SHA256.hash(data: encoded)).base64EncodedString()
        if CommandLine.arguments.last == "inspect" { print(hash + "\ndrag"); exit(0) }
        // A Quartz mouse event with only the window-under-pointer fields
        // still arrives in AppKit with windowNumber 0. For a foreign window
        // NSEvent flips y against the main display, then the receiver flips it
        // against its own frame. Supply the offset from the window's top left.
        let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
        func event(_ type: NSEvent.EventType, _ at: CGPoint) -> CGEvent? {
            let location = CGPoint(x: at.x - frame.minX, y: mainHeight - (at.y - frame.minY))
            guard let ev = NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(id), context: nil,
                eventNumber: 1, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1)?.cgEvent else { return nil }
            ev.setIntegerValueField(underPointer, value: Int64(id))
            ev.setIntegerValueField(canHandle, value: Int64(id))
            ev.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
            ev.setIntegerValueField(.mouseEventClickState, value: 1)
            return ev
        }
        func drag() -> Bool {
            guard r.target == hash, let down = event(.leftMouseDown, point),
                  var up = event(.leftMouseUp, point), rect(id) == frame, cancelled == 0 else { return false }
            down.postToPid(r.pid)
            defer { up.postToPid(r.pid) }
            for i in 1...20 {
                let t = CGFloat(i) / 20
                let pos = CGPoint(x: point.x + (end.x - point.x) * t, y: point.y + (end.y - point.y) * t)
                guard rect(id) == frame, cancelled == 0, let move = event(.leftMouseDragged, pos),
                      let release = event(.leftMouseUp, pos) else { return false }
                up = release
                move.postToPid(r.pid)
                usleep(10000)
            }
            return true
        }
        guard drag() else { fail("Drag interrupted") }
        exit(0)
    }
    func emptyWritableField(_ node: AXUIElement) -> Bool {
        guard supportsDirectInput(node) else { return false }
        // Refuse unknown subroles and failed security reads before inspecting the value.
        guard acceptsText(node) else { return false }
        var writable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(node, kAXValueAttribute as CFString, &writable) == .success &&
            writable.boolValue && read(node, kAXValueAttribute) as? String == ""
    }
    var hit: AXUIElement?
    guard elementAt(root, point, &hit, settle: true) == .success else {
        fail("No accessible button")
    }
    for _ in 0..<4 {
        guard let node = hit, !CFEqual(node, window) else { break }
        var pid: pid_t = 0
        guard AXUIElementGetPid(node, &pid) == .success, pid == r.pid else { break }
        let item = Reads(node, [kAXWindowAttribute, kAXRoleAttribute, kAXEnabledAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                kAXPositionAttribute, kAXSizeAttribute, kAXIdentifierAttribute, kAXParentAttribute])
        guard let owner = item[kAXWindowAttribute], CFEqual(owner, window) else { break }
        let role = item.text(kAXRoleAttribute)
        if role == (typing ? kAXTextFieldRole : kAXButtonRole) {
            guard item[kAXEnabledAttribute] as? Bool == true, item.answered(kAXTitleAttribute, kAXIdentifierAttribute),
                  let name = item.text(kAXTitleAttribute) ?? item.text(kAXDescriptionAttribute),
                  !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name.count <= 80,
                  name.rangeOfCharacter(from: .controlCharacters) == nil,
                  let bounds = controlFrame(item), bounds.contains(point) else { break }
            if typing {
                guard !r.text.isEmpty, r.text.count <= 400, r.text.rangeOfCharacter(from: .controlCharacters) == nil,
                      name.range(of: "password|passwort|passcode|secret|one.time.code|pin code", options: [.regularExpression, .caseInsensitive]) == nil,
                      emptyWritableField(node) else { break }
            } else {
                checkPermissionButton(name)
                var names: CFArray?
                guard AXUIElementCopyActionNames(node, &names) == .success,
                      (names as? [String])?.contains(kAXPressAction) == true else { break }
            }
            let parts = [r.action, r.text, String(pid), String(id), String(describing: frame),
                         windowTitle, String(describing: bounds), item.text(kAXIdentifierAttribute) ?? "", name]
                        + instance(node, [item])
            guard let encoded = try? JSONEncoder().encode(parts) else { break }
            let hash = Data(SHA256.hash(data: encoded)).base64EncodedString()
            if CommandLine.arguments.last == "inspect" { print(hash + "\n" + name + "\n" + (role ?? "") + (typing && secretField(item) ? "\nprivate" : "")); exit(0) }
            guard r.target == hash, cancelled == 0, rect(id) == frame else { fail("Background control changed") }
            if typing {
                // No keyboard, focus, selection, clipboard or retry on an ambiguous write.
                guard emptyWritableField(node), cancelled == 0 else { fail("Could not verify text") }
                let text = typedText(r.text, into: node, exact: r.exactText == true)
                guard AXUIElementSetAttributeValue(node, kAXValueAttribute as CFString, text as CFString) == .success
                else { fail("Could not verify text") }
                // Chromium can acknowledge the write before its accessibility tree updates.
                // Only wait on the original empty value. Never send the text again.
                let deadline = ProcessInfo.processInfo.systemUptime + 0.2
                while cancelled == 0, let value = read(node, kAXValueAttribute) as? String {
                    if value.utf8.elementsEqual(text.utf8) {
                        print(["Text inserted.", holds(node)].compactMap { $0 }.joined(separator: " "))
                        exit(0)
                    }
                    guard value.isEmpty, ProcessInfo.processInfo.systemUptime < deadline else { break }
                    usleep(10000)
                }
                fail("Could not verify text")
            } else if AXUIElementPerformAction(node, kAXPressAction as CFString) != .success {
                fail("Background button changed or unavailable")
            } else {
                print("Clicked the \(quoted(name) ?? name) button.")
            }
            exit(0)
        }
        guard role == kAXStaticTextRole || role == kAXImageRole,
              let parent = item.element(kAXParentAttribute) else { break }
        hit = parent
    }
    fail("No supported background control")
}
var action: WireGUIAction
switch r.action {
case "move": action = .move(x: r.x, y: r.y)
case "click", "double_click", "right_click":
    action = .click(x: r.x, y: r.y, button: r.action == "right_click" ? "right" : "left", clicks: r.action == "double_click" ? 2 : 1)
case "drag": action = .drag(x1: r.x, y1: r.y, x2: r.x2, y2: r.y2)
case "scroll": action = .scroll(x: r.x, y: r.y, dx: Int32(r.x2), dy: Int32(r.y2))
case "type": action = .typeText(r.text)
case "press": action = .press(keys: r.text.lowercased().components(separatedBy: "+"))
case "hold": action = .hold(x: r.x, y: r.y, keys: r.text.isEmpty ? [] : r.text.lowercased().components(separatedBy: "+"), milliseconds: r.x2)
default: fail("Unknown action")
}
// The task's app and window are in front, and the point lies on that window
// with nothing above it. Run first, and again as the last thing before the
// event goes out: reading the control takes long enough on a busy Mac for
// another app to come forward.
func stillInFront(_ r: Request) -> String? {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid else { return "App changed" }
    guard let window = r.window else { return nil }
    guard frontWindow(r.pid) == window else { return "Window changed" }
    let display = CGDisplayBounds(r.display)
    func inside(_ x: Double, _ y: Double) -> Bool {
        let pt = CGPoint(x: display.minX + x * display.width / 1000, y: display.minY + y * display.height / 1000)
        let hit = windows().first { entry in
            guard let box = entry[kCGWindowBounds as String] as? [String:Any],
                  let rect = CGRect(dictionaryRepresentation: box as CFDictionary) else { return false }
            return rect.contains(pt)
        }
        if hit?[kCGWindowNumber as String] as? UInt32 == window { return true }
        // The app's own menu bar and its open menus are not document windows.
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
        let menu = all.contains { entry in
            guard (entry[kCGWindowLayer as String] as? Int ?? 0) > 0,
                  entry[kCGWindowOwnerPID as String] as? Int32 == r.pid,
                  let box = entry[kCGWindowBounds as String] as? [String:Any],
                  let rect = CGRect(dictionaryRepresentation: box as CFDictionary) else { return false }
            return rect.contains(pt)
        }
        if menu { return true }
        let screen = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID) == r.display }
        let bar = screen.map { $0.frame.maxY - $0.visibleFrame.maxY } ?? 0
        return hit == nil && pt.y - display.minY < bar
    }
    if !usesKeys(r) {
        guard inside(r.x,r.y), r.action != "drag" || inside(r.x2,r.y2) else { return "Outside approved window" }
    }
    return nil
}
if let changed = stillInFront(r) { fail(changed) }
// Only confirm a change in the inspected editor, and never retry a possibly
// partial write. Report the same field value that was verified.
func insertionCheck(_ field: AXUIElement, _ r: Request) -> (() -> String?)? {
    let app = AXUIElementCreateApplication(r.pid)
    func read(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, key as CFString, &result) == .success ? result : nil
    }
    func focused() -> Bool {
        guard stillInFront(r) == nil,
              let current = read(app, kAXFocusedUIElementAttribute) else { return false }
        return CFEqual(current, field)
    }
    func selection() -> NSRange? {
        var range = CFRange()
        guard let selected = read(field, kAXSelectedTextRangeAttribute),
              CFGetTypeID(selected) == AXValueGetTypeID(),
              AXValueGetValue(selected as! AXValue, .cfRange, &range) else { return nil }
        return NSRange(location: range.location, length: range.length)
    }
    guard focused() else { fail("Focus changed: field lost focus before typing") }
    var item = Reads(field, [kAXRoleAttribute] + textKeys + nameKeys + secretKeys.filter { !nameKeys.contains($0) })
    item.allowFailedTextAreaDescription()
    guard let role = item.text(kAXRoleAttribute),
          [kAXTextAreaRole, kAXTextFieldRole, kAXComboBoxRole].contains(role),
          let selected = selection(),
          let before = read(field, kAXValueAttribute) as? String,
          let edit = TextInsertion(before, replacing: selected, with: r.text) else { return nil }
    let canQuote = !secretField(item)
    guard focused() else { fail("Focus changed: field lost focus before writing") }
    if r.exactText == true {
        // Replace the current selection once, without sending a word boundary
        // as a key event or changing the app's spelling settings.
        let attribute = kAXSelectedTextAttribute as CFString
        var writable = DarwinBoolean(false)
        guard canQuote, AXUIElementIsAttributeSettable(field, attribute, &writable) == .success,
              writable.boolValue else { fail("Exact text is not supported in this field") }
        guard selection() == selected,
              let current = read(field, kAXValueAttribute) as? String,
              current.utf8.elementsEqual(before.utf8), focused() else { fail("Control changed") }
        if let owner = keyboardOwner(), owner != r.pid { fail("Focus changed: keys go to another app before typing") }
        checkDeadline()
        guard cancelled == 0 else { fail("Interrupted") }
        guard AXUIElementSetAttributeValue(field, attribute, r.text as CFString) == .success
        else { fail("Could not verify text") }
    }
    return {
        guard focused(), let after = read(field, kAXValueAttribute) as? String,
              let match = edit.verify(after, exact: r.exactText == true, caret: {
                  guard let caret = selection(), caret.length == 0 else { return nil }
                  return caret.location
              }, correction: { range in
                  guard canQuote else { return nil }
                  let checker = NSSpellChecker.shared
                  return checker.correction(forWordRange: range, in: edit.expected,
                                            language: checker.language(), inSpellDocumentWithTag: 0)
              }), canQuote || match.substitutions.isEmpty else { return nil }
        let state = holds(field, through: match.end, verifiedText: after)
        guard focused() else { return nil }
        let changes = match.substitutions.compactMap { change -> String? in
            guard let from = quoted(change.from), let to = quoted(change.to) else { return nil }
            return "\(from) to \(to)"
        }
        let receipt = "Text inserted." + (changes.isEmpty ? "" : " macOS changed " + changes.joined(separator: ", ") + ".")
        guard let state else {
            return changes.isEmpty ? receipt : nil
        }
        return receipt + (changes.isEmpty ? " " : "\n") + state
    }
}
var typingTarget: AXUIElement?
var noteEditor: AXUIElement?
var clickLabel: String?
var original: AXUIElement?
let fingerprint = identity(r, &clickLabel) { original = $0 }
if CommandLine.arguments.last == "inspect" {
    // Four lines: identity, the control's name, its kind, and where it sits.
    print(fingerprint)
    print(clickLabel ?? "")
    print(targetRole ?? "")
    print(targetFlags.sorted().joined(separator: " "))
    exit(0)
}
guard let target = r.target, target == fingerprint else { fail("Control changed") }
if usesKeys(r), let owner = keyboardOwner(), owner != r.pid { fail("Focus changed: keys go to another app") }
if let field = pointedField(r),
   !(typingTarget.map { CFEqual($0, field) } ?? false) || !focus(field, r.pid) { fail("Control changed") }
if r.action == "type", noteEditor == nil, let field = typingTarget {
    if let changed = stillInFront(r) { fail(changed) }
    checkDeadline()
    guard cancelled == 0 else { fail("Interrupted") }
    r.text = typedText(r.text, into: field, exact: r.exactText == true, moveCaret: true)
    if r.text.isEmpty {
        print("Not typed: there is already a space before the cursor.")
        exit(0)
    }
    action = .typeText(r.text)
}
guard cancelled == 0 else { fail("Interrupted") }
if let editor = noteEditor {
    // Notes can drop chunks of a stream of key events. Insert once into the
    // approved empty editor. Never replay a write whose result is uncertain.
    let attribute = kAXSelectedTextAttribute as CFString
    var writable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(editor, attribute, &writable) == .success,
          writable.boolValue else { fail("Note editor is not writable") }
    var count: CFTypeRef?
    let item = Reads(editor, [kAXFocusedAttribute, kAXNumberOfCharactersAttribute])
    guard item[kAXFocusedAttribute] as? Bool == true,
          item[kAXNumberOfCharactersAttribute] as? Int == 0, cancelled == 0,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid else { fail("Focus changed: app not in front for keys") }
    AXUIElementSetAttributeValue(editor, attribute, r.text as CFString)
    for _ in 0..<10 {
        var value: CFTypeRef?
        var range = CFRange(location: 0, length: r.text.utf16.count)
        if let span = AXValueCreate(.cfRange, &range),
           AXUIElementCopyParameterizedAttributeValue(editor, kAXStringForRangeParameterizedAttribute as CFString, span, &value) == .success,
           value as? String == r.text,
           AXUIElementCopyAttributeValue(editor, kAXNumberOfCharactersAttribute as CFString, &count) == .success,
           count as? Int == r.text.utf16.count { exit(0) }
        usleep(30000)
    }
    fail("Could not verify the note")
}
let displayBounds = CGDisplayBounds(r.display)
if let timing = r.timing {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid,
          let window = r.window, frontWindow(r.pid) == window,
          let frame = rect(window),
          [frame.minX,frame.minY,frame.width,frame.height].map({ String(Double($0)) }).joined(separator:",") == timing.bounds
    else { fail("Focus changed: focused control is not the checked one") }
}
guard cancelled == 0 else { fail("Interrupted") }
let pointed = ["click", "double_click", "right_click"].contains(r.action) ? clicked(r) : nil
checkDeadline()
if let beats = r.beats {
    guard let original, !fingerprint.hasPrefix("dialog:"), fingerprint != "unknown" else { fail("No stable target") }
    if let changed = stillInFront(r) { fail(changed) }
    if let error = QuartzActionExecutor().cycle(beats, r, original) { fail(error) }
    exit(0)
}
let inserted = typingTarget.flatMap { insertionCheck($0, r) }
if r.action == "type", r.exactText == true {
    guard inserted != nil else { fail("Exact text is not supported in this field") }
} else {
    if let changed = stillInFront(r) { fail(changed) }
    if usesKeys(r), let owner = keyboardOwner(), owner != r.pid { fail("Focus changed: keys go to another app at send") }
    checkDeadline()
    let executor = QuartzActionExecutor()
    executor.eachKey = r.action == "type" && r.text.count <= 40 &&
        ![kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXWebArea"].contains(targetRole ?? "")
    if let error = executor.perform(action, text: r.text, bounds: displayBounds, pid: r.pid, timed: r.timing != nil) {
        fail(error)
    }
}
if let inserted {
    for attempt in 0...8 {
        guard cancelled == 0 else { fail("Interrupted") }
        if attempt > 0 { usleep(30000) }
        guard cancelled == 0 else { fail("Interrupted") }
        if let receipt = inserted() {
            print(receipt)
            exit(0)
        }
    }
    fail("Could not verify text")
}
var now = outcome(r)
// The clicked control is not named twice.
if let pointed, let state = now, state.hasPrefix("“"), let close = state.firstIndex(of: "”"), pointed.contains(state[...close]) {
    now = "It" + state[state.index(after: close)...]
}
let said = [pointed, now].compactMap { $0 }.joined(separator: " ")
if !said.isEmpty { print(said) }
