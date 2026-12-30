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
    private static let modifiers: [String: (CGKeyCode, CGEventFlags)] = {
        let command = (CGKeyCode(55), CGEventFlags.maskCommand), shift = (CGKeyCode(56), CGEventFlags.maskShift)
        let option = (CGKeyCode(58), CGEventFlags.maskAlternate), control = (CGKeyCode(59), CGEventFlags.maskControl)
        return ["cmd": command, "command": command, "meta": command, "super": command, "shift": shift, "alt": option, "opt": option, "option": option,
                "ctrl": control, "control": control]
    }()
    private func postKey(_ code: CGKeyCode, down: Bool, again: Bool = false) {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { return }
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
                    // Whatever was down before, this is plain text.
                    down.flags = []
                    up.flags = []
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

struct Request: Decodable {
    struct Timing: Decodable {
        let expiryUptimeMs: Double
        let bounds: String
    }
    let action: String
    let x, y, x2, y2: Double
    let text: String
    let display: UInt32
    let pid: Int32
    let window: UInt32?
    let target: String?
    let background: Bool?
    let noteBody: Bool?
    let timing: Timing?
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
func axFrame(_ window: AXUIElement) -> CGRect? {
    var position: CFTypeRef?
    var size: CFTypeRef?
    var frame = CGRect.zero
    guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &position) == .success,
          AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &size) == .success,
          let pos = position, let dimensions = size,
          CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(dimensions) == AXValueGetTypeID(),
          AXValueGetValue(pos as! AXValue, .cgPoint, &frame.origin),
          AXValueGetValue(dimensions as! AXValue, .cgSize, &frame.size) else { return nil }
    return frame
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
    return matches.count == 1 ? matches[0][kCGWindowNumber as String] as? UInt32 : nil
}
// Listen-only takeover adapted from Freefall. Never transmit key values.
if CommandLine.arguments.last == "monitor" {
    let events: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .mouseMoved, .leftMouseDragged]
    let mask = events.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, kind, event, _ in
        if kind == .tapDisabledByTimeout || kind == .tapDisabledByUserInput { exit(2) }
        if event.getIntegerValueField(.eventSourceUserData) != 0x5445444958 {
            print(kind == .mouseMoved ? "move" : "input")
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
// Bind approval to the destination and its container. Never read field values.
func usesKeys(_ r: Request) -> Bool { r.action == "press" || r.action == "type" || (r.action == "hold" && !r.text.isEmpty) }
/// A model often names the field it wants to type into by its place, without a
/// click before. Only a field counts, so nothing else can be pressed by this.
func pointedField(_ r: Request) -> AXUIElement? {
    guard r.action == "type", r.background != true, r.x > 0 || r.y > 0 else { return nil }
    let bounds = CGDisplayBounds(r.display)
    let point = CGPoint(x: bounds.minX + r.x * bounds.width / 1000, y: bounds.minY + r.y * bounds.height / 1000)
    if let window = r.window, rect(window)?.contains(point) != true { return nil }
    var hit: AXUIElement?
    AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit)
    // The text in a field can be an element of its own.
    for _ in 0..<3 {
        var pid: pid_t = 0
        guard let node = hit, AXUIElementGetPid(node, &pid) == .success, pid == r.pid else { return nil }
        var role: CFTypeRef?
        AXUIElementCopyAttributeValue(node, kAXRoleAttribute as CFString, &role)
        if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role as? String ?? "") {
            var settable = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(node, kAXFocusedAttribute as CFString, &settable) == .success && settable.boolValue ? node : nil
        }
        var parent: CFTypeRef?
        guard AXUIElementCopyAttributeValue(node, kAXParentAttribute as CFString, &parent) == .success,
              let parent, CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
        hit = (parent as! AXUIElement)
    }
    return nil
}
func focus(_ field: AXUIElement, _ pid: Int32) -> Bool {
    let app = AXUIElementCreateApplication(pid)
    for attempt in 0..<10 {
        var now: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &now) == .success,
           let now, CFEqual(now, field) { return true }
        if attempt == 0 { AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue) }
        usleep(50_000)
    }
    return false
}
func controlName(_ node: AXUIElement, _ read: (AXUIElement, String) -> CFTypeRef?) -> String? {
    func clean(_ value: CFTypeRef?) -> String? {
        guard let text = value as? String else { return nil }
        let line = text.components(separatedBy: .controlCharacters).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return line.isEmpty ? nil : line
    }
    for key in [kAXTitleAttribute, kAXDescriptionAttribute] {
        if let text = clean(read(node, key)) { return text }
    }
    guard let label = read(node, kAXTitleUIElementAttribute), CFGetTypeID(label) == AXUIElementGetTypeID() else { return nil }
    return clean(read(label as! AXUIElement, kAXValueAttribute)) ?? clean(read(label as! AXUIElement, kAXTitleAttribute))
}

// A model label is not evidence of what will receive input. Check the
// native container on inspection and again when delivering the action.
func isDialog(_ element: AXUIElement, _ read: (AXUIElement, String) -> CFTypeRef?) -> Bool {
    func modal(_ window: AXUIElement) -> Bool {
        let role = read(window, kAXRoleAttribute) as? String
        let subrole = read(window, kAXSubroleAttribute) as? String ?? ""
        if subrole == "AXSystemDialog" { fail("System permissions require the person") }
        return role == "AXSheet" || subrole == "AXDialog" || subrole == "AXAlert" ||
            read(window, kAXModalAttribute) as? Bool == true
    }
    for key in [kAXTopLevelUIElementAttribute, kAXWindowAttribute] {
        guard let owner = read(element, key), CFGetTypeID(owner) == AXUIElementGetTypeID() else { continue }
        return modal(owner as! AXUIElement)
    }
    return modal(element)
}

func checkPermissionButton(_ name: String) {
    if name.trimmingCharacters(in: .whitespacesAndNewlines).range(
        of: #"^(allow( once| always| access)?|always allow|don['’]?t allow|deny|erlauben|nicht erlauben|immer erlauben|permitir|no permitir|autoriser|ne pas autoriser)$"#,
        options: [.regularExpression, .caseInsensitive]) != nil {
        fail("Permission requires the person")
    }
}

/// What the control says now. The mouse pointer often covers a checkbox that
/// was just clicked, so the next picture does not show it.
func outcome(_ r: Request) -> String? {
    guard r.action == "click" || r.action == "type" else { return nil }
    usleep(100_000)
    func read(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, key as CFString, &result) == .success ? result : nil
    }
    var hit: AXUIElement?
    if r.action == "click" {
        let bounds = CGDisplayBounds(r.display)
        AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(bounds.minX + r.x * bounds.width / 1000), Float(bounds.minY + r.y * bounds.height / 1000), &hit)
    } else if let focused = read(AXUIElementCreateApplication(r.pid), kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() {
        hit = (focused as! AXUIElement)
    }
    var pid: pid_t = 0
    guard let node = hit, AXUIElementGetPid(node, &pid) == .success, pid == r.pid,
          let role = read(node, kAXRoleAttribute) as? String,
          read(node, kAXSubroleAttribute) as? String != "AXSecureTextField",
          let value = read(node, kAXValueAttribute) else { return nil }
    func short(_ text: String?) -> String? {
        guard let line = text?.components(separatedBy: .controlCharacters).joined(separator: " ").trimmingCharacters(in: .whitespaces), !line.isEmpty else { return nil }
        return "“" + line.prefix(80) + (line.count > 80 ? "…" : "") + "”"
    }
    func name() -> String? { short(controlName(node, read)) }
    switch role {
    case kAXCheckBoxRole, kAXRadioButtonRole:
        guard let on = value as? Int else { return nil }
        return (name() ?? "It") + (on == 1 ? " is on now." : on == 0 ? " is off now." : " is partly on now.")
    case kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, kAXPopUpButtonRole:
        guard let text = value as? String else { return nil }
        return (name() ?? "It") + (short(text).map { " says " + $0 + " now." } ?? " is empty now.")
    default: return nil
    }
}
/// Which element this is, not what it looks like: a replacement with the same
/// name in the same place differs, and so does the window it is in. A list may
/// reuse one button for another item, so the words of its row count too.
func instance(_ element: AXUIElement, _ read: (AXUIElement, String) -> CFTypeRef?) -> [String] {
    var parts = [String(CFHash(element))]
    if let window = read(element, kAXWindowAttribute), CFGetTypeID(window) == AXUIElementGetTypeID() {
        parts.append(String(CFHash(window)))
    }
    var budget = 40
    func words(_ item: AXUIElement, _ depth: Int) {
        guard budget > 0 else { return }
        budget -= 1
        if read(item, kAXRoleAttribute) as? String == kAXStaticTextRole {
            parts.append(read(item, kAXValueAttribute) as? String ?? "")
        } else if depth < 3 {
            for child in read(item, kAXChildrenAttribute) as? [AXUIElement] ?? [] { words(child, depth + 1) }
        }
    }
    var current = element
    for _ in 0..<5 {
        if read(current, kAXRoleAttribute) as? String == kAXRowRole {
            words(current, 0)
            break
        }
        guard let parent = read(current, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        current = parent as! AXUIElement
    }
    return parts
}
func identity(_ request: Request, _ label: inout String?) -> String {
    let keyboard = usesKeys(request)
    let root = AXUIElementCreateApplication(request.pid)
    AXUIElementSetMessagingTimeout(root, 0.3)
    func read(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, key as CFString, &result) == .success ? result : nil
    }
    var element = pointedField(request)
    if element != nil {
        // Typing goes there.
    } else if keyboard {
        // An Electron app needs about 2.5 seconds after it was asked, once.
        let wakes = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
        for attempt in 0..<(wakes ? 30 : 1) where element == nil {
            if attempt > 0 { usleep(100_000) }
            if let obj = read(root, kAXFocusedUIElementAttribute), CFGetTypeID(obj) == AXUIElementGetTypeID() { element = (obj as! AXUIElement) }
        }
    } else {
        let bounds = CGDisplayBounds(request.display)
        AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(bounds.minX + request.x * bounds.width/1000), Float(bounds.minY + request.y * bounds.height/1000), &element)
    }
    guard let hit = element else { if keyboard { fail("No focus") }; return "unknown" }
    var pid: pid_t = 0
    guard AXUIElementGetPid(hit, &pid) == .success else { fail("Missing target") }
    // A system prompt may cover an approved window without changing the front app.
    if pid != request.pid {
        if keyboard || request.window != nil { fail("Focus changed") }
        // Keep cross-app planning possible, but never perform the foreign click.
        if CommandLine.arguments.last != "inspect" { fail("Target app changed") }
    }
    let dialog = isDialog(hit, read)
    if request.action == "type" { typingTarget = hit }
    if request.noteBody == true {
        guard request.action == "type", NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.Notes",
              read(hit, kAXRoleAttribute) as? String == kAXTextAreaRole,
              read(hit, kAXNumberOfCharactersAttribute) as? Int == 0 else { fail("Expected an empty note") }
        noteEditor = hit
    }
    var parts = [String(pid)] + instance(hit, read)
    var current = hit
    for _ in 0..<5 {
        if ["click","right_click","double_click","hold"].contains(request.action), label == nil,
           let role = read(current, kAXRoleAttribute) as? String,
           [kAXCheckBoxRole, kAXRadioButtonRole, kAXButtonRole].contains(role),
           let name = controlName(current, read), name.count <= 80 {
            checkPermissionButton(name)
            label = name
            parts.append(name)
        }
        for key in [kAXRoleAttribute,kAXSubroleAttribute,kAXIdentifierAttribute,kAXTitleAttribute,kAXPositionAttribute,kAXSizeAttribute] {
            let attr = read(current,key)
            if let value = attr as? String, value == "AXSecureTextField" { fail("Secure input") }
            if let attr = attr, CFGetTypeID(attr) == AXValueGetTypeID() {
                let v = attr as! AXValue
                var point = CGPoint.zero
                var size = CGSize.zero
                if AXValueGetType(v) == .cgPoint && AXValueGetValue(v,.cgPoint,&point) { parts.append(String(describing:point)) }
                if AXValueGetType(v) == .cgSize && AXValueGetValue(v,.cgSize,&size) { parts.append(String(describing:size)) }
            } else { parts.append(attr as? String ?? "") }
        }
        guard let parent = read(current,kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        current = parent as! AXUIElement
    }
    return (dialog ? "dialog:" : "") + Data(SHA256.hash(data: Data(parts.joined(separator:"\u{1f}").utf8))).base64EncodedString()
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
// A display task can bring a visible window forward, never click through it.
// Check the same point again before raising. A fresh plan chooses the control.
if CommandLine.arguments.count == 6 && CommandLine.arguments[1] == "destination" {
    let args = CommandLine.arguments
    guard let display = UInt32(args[2]), CGDisplayIsActive(display) != 0,
          let x = Double(args[3]), let y = Double(args[4]),
          let expected = UInt32(args[5]), AXIsProcessTrusted() else { fail("Missing display") }
    let area = CGDisplayBounds(display)
    let point = CGPoint(x: area.minX + x * area.width/1000, y: area.minY + y * area.height/1000)
    guard area.contains(point), let hit = windows().first(where: {
        guard let box = $0[kCGWindowBounds as String] as? [String:Any],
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
    guard identity(r, &name) == r.target else { fail("Control changed") }
    if frontWindow(pid) != id {
        let application = AXUIElementCreateApplication(pid)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &value) == .success,
              let items = value as? [AXUIElement] else { fail("No windows") }
        let matches = items.filter { axFrame($0) == frame }
        guard matches.count == 1, AXUIElementPerformAction(matches[0], kAXRaiseAction as CFString) == .success else { fail("Ambiguous window") }
    }
    guard owner.activate(options: [.activateIgnoringOtherApps]) else { fail("Window changed") }
    exit(0)
}
// A window capture remains valid when the toolbar is the active app.
// Never substitute the foreground window for a missing capture target.
if CommandLine.arguments.count == 3 && ["window", "activate"].contains(CommandLine.arguments[1]) {
    guard let id = UInt32(CommandLine.arguments[2]),
          let entry = windows().first(where: { $0[kCGWindowNumber as String] as? UInt32 == id }),
          let pid = entry[kCGWindowOwnerPID as String] as? Int32,
          let owner = NSRunningApplication(processIdentifier: pid),
          let frame = rect(id) else { fail("Shared window unavailable") }
    if CommandLine.arguments[1] == "activate" {
        guard frontWindow(pid) == id else { fail("Select the window in its app") }
        _ = owner.activate(options: [.activateIgnoringOtherApps])
        exit(0)
    }
    print(pid)
    print(owner.localizedName ?? "Shared app")
    print(id)
    print(owner.bundleIdentifier ?? "-")
    print([frame.minX,frame.minY,frame.width,frame.height].map { String(Double($0)) }.joined(separator:","))
    wake(pid, frame)
    exit(0)
}
if let command = CommandLine.arguments.last, command == "front" || command == "focus" {
    print(app.processIdentifier)
    print(app.localizedName ?? "Active app")
    let id = frontWindow(app.processIdentifier) ?? 0
    print(id)
    print(app.bundleIdentifier ?? "-")
    if let frame = rect(id) {
        print([frame.minX,frame.minY,frame.width,frame.height].map { String(Double($0)) }.joined(separator:","))
    }
    if command == "front" { wake(app.processIdentifier, rect(id)) }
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
guard let r = try? JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile()),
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
    if isDialog(window, read) { fail("Handle the dialog yourself") }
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
            guard let role = read(current, kAXRoleAttribute) as? String else { return false }
            if role == "AXWebArea" { return read(current, "ChromeAXNodeId") != nil }
            guard let parent = read(current, kAXParentAttribute),
                  CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
            current = parent as! AXUIElement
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
        var parts = [String(r.pid), String(id), String(describing: frame),
                     read(window, kAXTitleAttribute) as? String ?? ""]
        for location in [point, end] {
            var hit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(root, Float(location.x), Float(location.y), &hit) == .success,
                  let node = hit, let owner = read(node, kAXWindowAttribute), CFEqual(owner, window),
                  let role = read(node, kAXRoleAttribute) as? String,
                  ["AXGroup","AXImage","AXScrollArea","AXLayoutArea","AXSlider","AXSplitGroup","AXSplitter","AXCanvas"].contains(role),
                  let bounds = axFrame(node), bounds.contains(location),
                  supportsDirectInput(node) else { fail("Not a draggable surface") }
            parts += instance(node, read)
            parts += [String(describing: location), role, String(describing: bounds),
                      read(node, kAXIdentifierAttribute) as? String ?? "", read(node, kAXTitleAttribute) as? String ?? ""]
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
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit) == .success else {
        fail("No accessible button")
    }
    for _ in 0..<4 {
        guard let node = hit, !CFEqual(node, window) else { break }
        var pid: pid_t = 0
        guard AXUIElementGetPid(node, &pid) == .success, pid == r.pid,
              let owner = read(node, kAXWindowAttribute), CFEqual(owner, window) else { break }
        let role = read(node, kAXRoleAttribute) as? String
        if role == (typing ? kAXTextFieldRole : kAXButtonRole) {
            func emptyWritableField() -> Bool {
                guard supportsDirectInput(node) else { return false }
                // Refuse unknown subroles and failed security reads before inspecting the value.
                var subrole: CFTypeRef?
                let status = AXUIElementCopyAttributeValue(node, kAXSubroleAttribute as CFString, &subrole)
                guard status == .attributeUnsupported || status == .noValue ||
                      (status == .success && subrole as? String == "AXSearchField") else { return false }
                var protected: CFTypeRef?
                let privacy = AXUIElementCopyAttributeValue(node, "AXProtectedContent" as CFString, &protected)
                guard privacy == .attributeUnsupported || privacy == .noValue ||
                      (privacy == .success && protected as? Bool == false) else { return false }
                var writable = DarwinBoolean(false)
                return AXUIElementIsAttributeSettable(node, kAXValueAttribute as CFString, &writable) == .success &&
                    writable.boolValue && read(node, kAXValueAttribute) as? String == ""
            }
            guard read(node, kAXEnabledAttribute) as? Bool == true,
                  let name = (read(node, kAXTitleAttribute) as? String) ?? (read(node, kAXDescriptionAttribute) as? String),
                  !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name.count <= 80,
                  name.rangeOfCharacter(from: .controlCharacters) == nil,
                  let bounds = axFrame(node), bounds.contains(point) else { break }
            if typing {
                guard !r.text.isEmpty, r.text.count <= 400, r.text.rangeOfCharacter(from: .controlCharacters) == nil,
                      name.range(of: "password|passwort|passcode|secret|one.time.code|pin code", options: [.regularExpression, .caseInsensitive]) == nil,
                      emptyWritableField() else { break }
            } else {
                checkPermissionButton(name)
                var names: CFArray?
                guard AXUIElementCopyActionNames(node, &names) == .success,
                      (names as? [String])?.contains(kAXPressAction) == true else { break }
            }
            let parts = [r.action, r.text, String(pid), String(id), String(describing: frame),
                         read(window, kAXTitleAttribute) as? String ?? "",
                         String(describing: bounds), read(node, kAXIdentifierAttribute) as? String ?? "", name]
                        + instance(node, read)
            guard let encoded = try? JSONEncoder().encode(parts) else { break }
            let hash = Data(SHA256.hash(data: encoded)).base64EncodedString()
            if CommandLine.arguments.last == "inspect" { print(hash + "\n" + name); exit(0) }
            guard r.target == hash, cancelled == 0, rect(id) == frame else { fail("Background control changed") }
            if typing {
                // No keyboard, focus, selection, clipboard or retry on an ambiguous write.
                guard emptyWritableField(), cancelled == 0,
                      AXUIElementSetAttributeValue(node, kAXValueAttribute as CFString, r.text as CFString) == .success
                else { fail("Could not verify text") }
                // Chromium can acknowledge the write before its accessibility tree updates.
                // Only wait on the original empty value. Never send the text again.
                let deadline = ProcessInfo.processInfo.systemUptime + 0.2
                while cancelled == 0, let value = read(node, kAXValueAttribute) as? String {
                    if value == r.text { exit(0) }
                    guard value.isEmpty, ProcessInfo.processInfo.systemUptime < deadline else { break }
                    usleep(10000)
                }
                fail("Could not verify text")
            } else if AXUIElementPerformAction(node, kAXPressAction as CFString) != .success {
                fail("Background button changed or unavailable")
            }
            exit(0)
        }
        guard role == kAXStaticTextRole || role == kAXImageRole,
              let parent = read(node, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        hit = (parent as! AXUIElement)
    }
    fail("No supported background control")
}
let action: WireGUIAction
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
    if !usesKeys(r) {
        guard inside(r.x,r.y), r.action != "drag" || inside(r.x2,r.y2) else { fail("Outside approved window") }
    }
}
// Only confirm a change in the inspected editor. Never send its contents
// back to the planner as proof, or retry a possibly partial write.
func insertionCheck(_ field: AXUIElement, _ r: Request) -> (() -> Bool)? {
    let app = AXUIElementCreateApplication(r.pid)
    func read(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, key as CFString, &result) == .success ? result : nil
    }
    func focused() -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid,
              let current = read(app, kAXFocusedUIElementAttribute) else { return false }
        return CFEqual(current, field)
    }
    guard focused() else { fail("Focus changed") }
    var range = CFRange()
    guard let role = read(field, kAXRoleAttribute) as? String,
          [kAXTextAreaRole, kAXTextFieldRole, kAXComboBoxRole].contains(role),
          let selected = read(field, kAXSelectedTextRangeAttribute),
          CFGetTypeID(selected) == AXValueGetTypeID(),
          AXValueGetValue(selected as! AXValue, .cfRange, &range),
          let before = read(field, kAXValueAttribute) as? String,
          before.utf16.count <= 65536,
          range.location >= 0, range.length >= 0,
          range.location <= before.utf16.count - range.length,
          let span = Range(NSRange(location: range.location, length: range.length), in: before) else { return nil }
    let expected = before.replacingCharacters(in: span, with: r.text)
    guard focused() else { fail("Focus changed") }
    guard !expected.utf8.elementsEqual(before.utf8) else { return nil }
    return {
        guard focused(), let after = read(field, kAXValueAttribute) as? String else { return false }
        return after.utf8.elementsEqual(expected.utf8) && focused()
    }
}
var typingTarget: AXUIElement?
var noteEditor: AXUIElement?
var clickLabel: String?
let fingerprint = identity(r, &clickLabel)
if CommandLine.arguments.last == "inspect" {
    print(fingerprint)
    if let label = clickLabel { print(label) }
    exit(0)
}
guard let target = r.target, target == fingerprint else { fail("Control changed") }
if usesKeys(r), let owner = keyboardOwner(), owner != r.pid { fail("Focus changed") }
if let field = pointedField(r),
   !(typingTarget.map { CFEqual($0, field) } ?? false) || !focus(field, r.pid) { fail("Control changed") }
guard cancelled == 0 else { fail("Interrupted") }
if let editor = noteEditor {
    // Notes can drop chunks of a stream of key events. Insert once into the
    // approved empty editor. Never replay a write whose result is uncertain.
    let attribute = kAXSelectedTextAttribute as CFString
    var writable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(editor, attribute, &writable) == .success,
          writable.boolValue else { fail("Note editor is not writable") }
    var count: CFTypeRef?
    var focused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(editor, kAXFocusedAttribute as CFString, &focused) == .success,
          focused as? Bool == true,
          AXUIElementCopyAttributeValue(editor, kAXNumberOfCharactersAttribute as CFString, &count) == .success,
          count as? Int == 0, cancelled == 0,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid else { fail("Focus changed") }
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
let inserted = typingTarget.flatMap { insertionCheck($0, r) }
let displayBounds = CGDisplayBounds(r.display)
if let timing = r.timing {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid,
          let window = r.window, frontWindow(r.pid) == window,
          let frame = rect(window),
          [frame.minX,frame.minY,frame.width,frame.height].map({ String(Double($0)) }).joined(separator:",") == timing.bounds
    else { fail("Focus changed") }
}
guard cancelled == 0 else { fail("Interrupted") }
checkDeadline()
if let error = QuartzActionExecutor().perform(action, text: r.text, bounds: displayBounds, pid: r.pid, timed: r.timing != nil) {
    fail(error)
}
if let inserted {
    for _ in 0..<8 {
        usleep(30000)
        if inserted() { print("Text inserted."); exit(0) }
    }
    fail("Could not verify text")
}
if let said = outcome(r) { print(said) }
