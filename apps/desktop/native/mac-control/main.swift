// Derived from MiG-NJU/MiniSkydive, Apache-2.0 (see LICENSE).
// https://github.com/MiG-NJU/MiniSkydive/blob/3c226bec170be70a6e536a2414df216b1cb6598c/app/Sources/MiniSkydiveKit/Input/QuartzActionExecutor.swift
// Tedix changes: replace the daemon protocol with a single reviewed action, use
// normalized coordinates and validate the foreground process before key input.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation

/// Parsed representation of a wire GUI action sent over `/v1/session`.
public enum WireGUIAction: Equatable, Sendable {
    case move(x: Double, y: Double)
    case click(x: Double, y: Double, button: String, clicks: Int)
    case drag(x1: Double, y1: Double, x2: Double, y2: Double)
    case scroll(x: Double, y: Double, dx: Int32, dy: Int32)
    case typeText(String)
    case press(keys: [String])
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

    func performQuartz(action: WireGUIAction, frameSize: CGSize, bounds: CGRect, pid: Int32) -> String? {
        switch action {
        case .move(let x, let y):
            let pt = Self.mapToDisplayPoint(x: x, y: y, frameSize: frameSize, displayBounds: bounds)
            postMouse(.mouseMoved, at: pt, button: .left)
            return nil

        case .click(let x, let y, let btn, let clicks):
            let pt = Self.mapToDisplayPoint(x: x, y: y, frameSize: frameSize, displayBounds: bounds)
            postMouse(.mouseMoved, at: pt, button: .left)
            usleep(12_000)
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
            postMouse(.mouseMoved, at: p1, button: .left)
            usleep(15_000)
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
                var end = min(utf16.count, offset + 16)
                if (0xD800...0xDBFF).contains(utf16[end - 1]) { end -= 1 }
                var chunk = Array(utf16[offset..<end])
                if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                   let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
                    down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                    up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                    down.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
                    up.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
                    down.post(tap: .cghidEventTap)
                    usleep(6_000)
                    up.post(tap: .cghidEventTap)
                }
                offset = end
                usleep(10_000)
            }
            return nil

        case .press(let keys):
            var flags: CGEventFlags = []
            var mainKey: String?
            for k in keys {
                switch k {
                case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
                case "ctrl", "control": flags.insert(.maskControl)
                case "alt", "opt", "option": flags.insert(.maskAlternate)
                case "shift": flags.insert(.maskShift)
                default: mainKey = k
                }
            }
            guard let keyName = mainKey, let code = Self.keycodeMap[keyName] else {
                return "unknown_key: \(keys.joined(separator: "+"))"
            }
            if let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
               let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
                down.flags = flags
                up.flags = flags
                down.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
                up.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
                down.post(tap: .cghidEventTap)
                usleep(20_000)
                up.post(tap: .cghidEventTap)
            }
            return nil

        }
    }

    private func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64 = 1) {
        guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            return
        }
        ev.setIntegerValueField(.eventSourceUserData, value: 0x5445444958)
        if clickState > 1 {
            ev.setIntegerValueField(.mouseEventClickState, value: clickState)
        }
        ev.post(tap: .cghidEventTap)
    }

}

struct Request: Decodable {
    let action: String
    let x, y, x2, y2: Double
    let text: String
    let display: UInt32
    let pid: Int32
    let window: UInt32?
}

func fail(_ reason: String) -> Never {
    print(reason)
    exit(1)
}

// Only normal windows can receive a task grant. Ignore floating toolbars.
func windows() -> [[String:Any]] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
    return list.filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
}
func frontWindow(_ pid: Int32) -> UInt32? {
    windows().first { $0[kCGWindowOwnerPID as String] as? Int32 == pid }?[kCGWindowNumber as String] as? UInt32
}
guard let app = NSWorkspace.shared.frontmostApplication else { fail("No active application") }
if CommandLine.arguments.last == "front" {
    print(app.processIdentifier)
    print(app.localizedName ?? "Active app")
    print(frontWindow(app.processIdentifier) ?? 0)
    print(app.bundleIdentifier ?? "-")
    exit(0)
}
guard let r = try? JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile()),
      r.display == CGMainDisplayID(), AXIsProcessTrusted() else { fail("Check Accessibility and the shared display") }
// Let an in-flight key or button release finish when the session stops.
var cancelled: sig_atomic_t = 0
signal(SIGTERM) { _ in cancelled = 1 }
let action: WireGUIAction
switch r.action {
case "move": action = .move(x: r.x, y: r.y)
case "click", "double_click", "right_click":
    action = .click(x: r.x, y: r.y, button: r.action == "right_click" ? "right" : "left", clicks: r.action == "double_click" ? 2 : 1)
case "drag": action = .drag(x1: r.x, y1: r.y, x2: r.x2, y2: r.y2)
case "scroll": action = .scroll(x: r.x, y: r.y, dx: Int32(r.x2), dy: Int32(r.y2))
case "type": action = .typeText(r.text)
case "press": action = .press(keys: r.text.lowercased().components(separatedBy: "+"))
default: fail("Unknown action")
}
guard NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid else { fail("App changed") }
if let window = r.window {
    guard frontWindow(r.pid) == window else { fail("Window changed") }
    let display = CGDisplayBounds(r.display)
    func inside(_ x: Double, _ y: Double) -> Bool {
        let pt = CGPoint(x: display.minX + x * display.width / 1000, y: display.minY + y * display.height / 1000)
        let hit = windows().first { entry in
            guard let box = entry[kCGWindowBounds as String] as? [String:Any],
                  let rect = CGRect(dictionaryRepresentation: box as CFDictionary) else { return false }
            return rect.contains(pt)
        }
        return hit?[kCGWindowNumber as String] as? UInt32 == window
    }
    if r.action != "press" && r.action != "type" {
        guard inside(r.x,r.y), r.action != "drag" || inside(r.x2,r.y2) else { fail("Outside approved window") }
    }
}
guard cancelled == 0 else { fail("Interrupted") }
if let error = QuartzActionExecutor().performQuartz(action: action, frameSize: CGSize(width: 1000, height: 1000), bounds: CGDisplayBounds(r.display), pid: r.pid) {
    fail(error)
}
