import AppKit
import ApplicationServices

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

guard let calculator = NSWorkspace.shared.frontmostApplication,
      calculator.bundleIdentifier == "com.apple.calculator" else { exit(0) }
let pid = calculator.processIdentifier
let application = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(application, 0.25)

if CommandLine.arguments.dropFirst() == ["seed"] {
    // Clear the display, enter 735, then commit it as a result so no operation is pending.
    for key: CGKeyCode in [53, 53, 26, 20, 23, 36] {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down) else { exit(1) }
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { exit(1) }
            event.flags = []
            event.postToPid(pid)
            usleep(45000)
        }
    }
    exit(0)
}

guard CommandLine.arguments.dropFirst() == [String(pid)],
      let window: CFTypeRef = attribute(application, kAXFocusedWindowAttribute),
      CFGetTypeID(window) == AXUIElementGetTypeID() else { exit(0) }
var nodes = [window as! AXUIElement]
var numbers: [String] = []
var displays: [String?] = []
let displayLabels: Set<String> = ["Display", "Result"]
var visited = 0
while let element = nodes.popLast() {
    visited += 1
    guard visited <= 150 else { exit(0) }
    let role: String? = attribute(element, kAXRoleAttribute)
    if role == kAXStaticTextRole || role == kAXTextFieldRole {
        let raw: String? = attribute(element, kAXValueAttribute)
        // Calculator can wrap a displayed number in direction marks.
        let value = raw?.trimmingCharacters(in: CharacterSet(charactersIn: "\u{200e}\u{200f}"))
        let description: String? = attribute(element, kAXDescriptionAttribute)
        let title: String? = attribute(element, kAXTitleAttribute)
        if displayLabels.contains(description ?? "") || displayLabels.contains(title ?? "") {
            displays.append(value)
        } else if let value, value.range(of: #"^[0-9]+$"#, options: .regularExpression) != nil {
            numbers.append(value)
        }
    }
    nodes.append(contentsOf: attribute(element, kAXChildrenAttribute) ?? [])
}
// Basic Calculator with its history closed has one numeric readout. If there
// are several, require an explicitly labelled display rather than guessing.
let candidates = displays.isEmpty ? numbers.map(Optional.some) : displays
if candidates.count == 1, let value = candidates[0] { print(value) }
