// Runs ../../input.swift for src/mac-takeover.test.ts. Events are recorded and
// never posted, so nothing here reads or moves the desktop.
// Usage: input <action> <stop|click|move|key|scroll|own|none> <after so many events>
import AppKit
import ApplicationServices

var typingTarget: AXUIElement?
var noteEditor: AXUIElement?
func rect(_ window: UInt32) -> CGRect? { nil }
func frontWindow(_ pid: Int32) -> UInt32? { nil }
func keyboardOwner() -> pid_t? { nil }

let args = CommandLine.arguments
let actions: [String: (WireGUIAction, String)] = [
    "move": (.move(x: 10, y: 10), ""),
    "click": (.click(x: 10, y: 10, button: "left", clicks: 1), ""),
    "double_click": (.click(x: 10, y: 10, button: "left", clicks: 2), ""),
    "shift_click": (.click(x: 10, y: 10, button: "left", clicks: 1), "shift"),
    "drag": (.drag(x1: 10, y1: 10, x2: 500, y2: 500), ""),
    "scroll": (.scroll(x: 10, y: 10, dx: 0, dy: 100), ""),
    "type": (.typeText(String(repeating: "a", count: 40)), ""),
    "press": (.press(keys: ["cmd", "a"]), "cmd+a"),
    "hold_mouse": (.hold(x: 10, y: 10, keys: [], milliseconds: 100), ""),
    "hold_keys": (.hold(x: 0, y: 0, keys: ["shift", "a"], milliseconds: 100), "shift+a"),
]
let (action, text) = actions[args[1]]!
let by = args[2], after = Int(args[3])!

func person() {
    switch by {
    case "none": return
    case "stop": cancelled = 1
    default:
        let event: CGEvent
        switch by {
        case "click": event = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: .zero, mouseButton: .left)!
        case "move", "own": event = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: .zero, mouseButton: .left)!
        case "scroll": event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: 1, wheel2: 0, wheel3: 0)!
        default: event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)!
        }
        if by == "own" { event.setIntegerValueField(.eventSourceUserData, value: tedixEvent) }
        noteInput(event.type, event)
    }
}

func name(_ event: CGEvent) -> String {
    let key = event.getIntegerValueField(.keyboardEventKeycode)
    switch event.type {
    case .leftMouseDown: return "mouseDown"
    case .leftMouseUp: return "mouseUp@\(Int(event.location.x))"
    case .leftMouseDragged: return "dragged"
    case .mouseMoved: return "moved"
    case .scrollWheel: return "scroll"
    case .keyDown: return "down:\(key)"
    case .keyUp: return "up:\(key)"
    case .flagsChanged:
        let down = !event.flags.intersection([.maskCommand, .maskShift]).isEmpty
        return (down ? "down:" : "up:") + "\(key)"
    default: return "other:\(event.type.rawValue)"
    }
}

var sent: [String] = []
let executor = QuartzActionExecutor()
executor.front = { 1 }
executor.cursor = { CGPoint(x: 7, y: 7) }
executor.post = { event in
    sent.append(name(event))
    if sent.count == after { person() }
}
if after == 0 { person() }
let error = executor.perform(action, text: text, bounds: CGRect(x: 0, y: 0, width: 1000, height: 1000), pid: 1, timed: false)
print(error ?? "done")
print(sent.joined(separator: " "))
