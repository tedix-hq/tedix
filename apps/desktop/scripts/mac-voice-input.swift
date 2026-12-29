import AppKit
import CoreGraphics
import Carbon

func fail(_ message: String) -> Never {
    print(message)
    exit(1)
}

struct WindowTarget: Encodable {
    let pid: pid_t
    let window: UInt32
    let name: String
}

func frontWindow(on display: CGRect) -> WindowTarget? {
    guard let app = NSWorkspace.shared.frontmostApplication,
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                   kCGNullWindowID) as? [[String: Any]]
    else { return nil }
    for window in windows where (window[kCGWindowOwnerPID as String] as? Int32) == app.processIdentifier {
        guard (window[kCGWindowLayer as String] as? Int) == 0,
              let dictionary = window[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary),
              let id = window[kCGWindowNumber as String] as? UInt32
        else { continue }
        guard display.contains(CGPoint(x: bounds.midX, y: bounds.midY)) else { return nil }
        return WindowTarget(pid: app.processIdentifier, window: id, name: app.localizedName ?? "the active app")
    }
    return nil
}

struct Action: Decodable {
    let name: String
    let bundle: String?
    let x: Int?
    let y: Int?
    let button: String?
    let lines: Int32?
    let text: String?
    let key: String?
    let modifiers: [String]?
    let pid: pid_t?
    let window: UInt32?
}

let args = CommandLine.arguments
if args == [args[0], "permission"] {
    print(CGPreflightPostEventAccess() ? "granted" : "denied")
    exit(0)
}
guard args.count == 3, let id = CGDirectDisplayID(args[2]), CGDisplayIsActive(id) != 0
else { fail("The shared display is no longer available.") }
let display = CGDisplayBounds(id)
if args[1] == "target" {
    let data = try JSONEncoder().encode(frontWindow(on: display))
    print(String(decoding: data, as: UTF8.self))
    exit(0)
}
guard args[1] == "apply",
      let action = try? JSONDecoder().decode(Action.self, from: FileHandle.standardInput.readDataToEndOfFile())
else { fail("Invalid Mac action.") }

if action.name == "open_app" {
    guard let bundle = action.bundle, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle)
    else { fail("That app is not installed.") }
    let open = Process()
    open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    open.arguments = ["-a", url.path]
    try open.run()
    open.waitUntilExit()
    guard open.terminationStatus == 0 else { fail("macOS could not open that app.") }
    print("Asked macOS to open the app.")
    exit(0)
}

guard CGPreflightPostEventAccess() else {
    fail("Allow Accessibility for the preview in System Settings before using mouse or keyboard actions.")
}
guard let source = CGEventSource(stateID: .privateState) else { fail("Mac input is unavailable.") }

func post(_ event: CGEvent?) {
    guard let event else { fail("macOS could not create that input event.") }
    event.post(tap: .cghidEventTap)
}

func keyboard(_ code: Int, _ down: Bool, to pid: pid_t, flags: CGEventFlags = [], text: String? = nil) {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
    else { fail("macOS could not create the key event.") }
    event.flags = flags
    if let text {
        let characters = Array(text.utf16)
        event.keyboardSetUnicodeString(stringLength: characters.count, unicodeString: characters)
    }
    event.postToPid(pid)
}

switch action.name {
case "click", "scroll":
    guard let x = action.x, (0...999).contains(x), let y = action.y, (0...999).contains(y)
    else { fail("That point is outside the shared display.") }
    let point = CGPoint(x: display.minX + CGFloat(x) * display.width / 1000,
                        y: display.minY + CGFloat(y) * display.height / 1000)
    if action.name == "scroll" {
        guard let lines = action.lines, (-10...10).contains(lines), lines != 0,
              let event = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 1, wheel1: lines, wheel2: 0, wheel3: 0)
        else { fail("Invalid scroll.") }
        event.location = point
        event.flags = []
        post(event)
    } else {
        guard let button = action.button, ["left", "right", "double"].contains(button)
        else { fail("Invalid mouse button.") }
        let right = button == "right"
        for count in 1...(button == "double" ? 2 : 1) {
            for type: CGEventType in right ? [.rightMouseDown, .rightMouseUp] : [.leftMouseDown, .leftMouseUp] {
                let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point,
                                    mouseButton: right ? .right : .left)
                event?.flags = []
                event?.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                post(event)
            }
        }
    }
case "type_text", "press_key":
    guard let target = frontWindow(on: display), target.pid == action.pid, target.window == action.window
    else { fail("The focused window changed. Ask again in the window you want to use.") }
    if action.name == "type_text" {
        guard let text = action.text, text.utf16.count <= 120 else { fail("Invalid text.") }
        for character in text {
            keyboard(kVK_ANSI_A, true, to: target.pid, text: String(character))
            keyboard(kVK_ANSI_A, false, to: target.pid, text: String(character))
        }
    } else {
        let codes = [
            "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D,
            "e": kVK_ANSI_E, "f": kVK_ANSI_F, "g": kVK_ANSI_G, "h": kVK_ANSI_H,
            "i": kVK_ANSI_I, "j": kVK_ANSI_J, "k": kVK_ANSI_K, "l": kVK_ANSI_L,
            "m": kVK_ANSI_M, "n": kVK_ANSI_N, "o": kVK_ANSI_O, "p": kVK_ANSI_P,
            "q": kVK_ANSI_Q, "r": kVK_ANSI_R, "s": kVK_ANSI_S, "t": kVK_ANSI_T,
            "u": kVK_ANSI_U, "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X,
            "y": kVK_ANSI_Y, "z": kVK_ANSI_Z, "0": kVK_ANSI_0, "1": kVK_ANSI_1,
            "2": kVK_ANSI_2, "3": kVK_ANSI_3, "4": kVK_ANSI_4, "5": kVK_ANSI_5,
            "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8, "9": kVK_ANSI_9,
            "return": kVK_Return, "escape": kVK_Escape, "tab": kVK_Tab, "space": kVK_Space,
            "delete": kVK_Delete, "left": kVK_LeftArrow, "right": kVK_RightArrow,
            "up": kVK_UpArrow, "down": kVK_DownArrow,
        ]
        guard let key = action.key, let code = codes[key] else { fail("Unknown key.") }
        let masks: [String: CGEventFlags] = ["command": .maskCommand, "option": .maskAlternate,
                                             "control": .maskControl, "shift": .maskShift]
        var flags: CGEventFlags = []
        for flag in action.modifiers ?? [] {
            guard let mask = masks[flag] else { fail("Unknown modifier.") }
            flags.insert(mask)
        }
        keyboard(code, true, to: target.pid, flags: flags)
        keyboard(code, false, to: target.pid, flags: flags)
    }
default:
    fail("Unknown Mac action.")
}
print("Sent the approved input to macOS.")
