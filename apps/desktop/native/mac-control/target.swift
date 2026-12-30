// The checks that decide what a reviewed Control Mac action may reach. They are
// apart from main.swift so that src/mac-control.test.ts can run them on made-up
// controls, without a desktop.
import AppKit
import ApplicationServices
import CryptoKit
import Foundation

/// One element's answers to a batched read. An app that returned an error did
/// not say that a value is absent. Only an answer may count towards a check.
struct Reads {
    private var values: [String: CFTypeRef] = [:]
    private var absent: Set<String> = []
    subscript(_ key: String) -> CFTypeRef? { values[key] }
    func text(_ key: String) -> String? { values[key] as? String }
    func element(_ key: String) -> AXUIElement? {
        guard let value = values[key], CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }
    /// Also false for an attribute that nobody asked for.
    func answered(_ keys: String...) -> Bool { keys.allSatisfy { values[$0] != nil || absent.contains($0) } }

    /// Adapted from Freefall AXNode.reads and batchReads (97f98bf, MIT). One
    /// message to the app replaces one for each attribute. A busy app fails them
    /// all at once instead of running into the timeout for each. Whatever else
    /// the batch leaves open is read alone, for its exact status.
    init(_ element: AXUIElement, _ keys: [String]) {
        var out: CFArray?
        let status = AXUIElementCopyMultipleAttributeValues(element, keys as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &out)
        if status == .cannotComplete { return }
        let list = status == .success ? out as [AnyObject]? : nil
        let batch = list?.count == keys.count ? list : nil
        for (index, key) in keys.enumerated() {
            var value: CFTypeRef?
            var status = AXError.success
            if let item = batch?[index], !(item is NSNull) {
                if CFGetTypeID(item) == AXValueGetTypeID(), AXValueGetType(item as! AXValue) == .axError {
                    if !AXValueGetValue(item as! AXValue, .axError, &status) { status = .failure }
                } else { value = item }
            } else {
                status = AXUIElementCopyAttributeValue(element, key as CFString, &value)
            }
            if status == .success, let value { values[key] = value }
            if status == .noValue || status == .attributeUnsupported { absent.insert(key) }
        }
    }
}
struct Unreadable: Error {}
/// The controller takes this like a control that moved: it looks again.
func failUnreadable() -> Never { fail("Control changed: it could not be read") }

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
func controlFrame(_ item: Reads) -> CGRect? {
    var frame = CGRect.zero
    guard let pos = item[kAXPositionAttribute], let dimensions = item[kAXSizeAttribute],
          CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(dimensions) == AXValueGetTypeID(),
          AXValueGetValue(pos as! AXValue, .cgPoint, &frame.origin),
          AXValueGetValue(dimensions as! AXValue, .cgSize, &frame.size) else { return nil }
    return frame
}
func axFrame(_ window: AXUIElement) -> CGRect? { controlFrame(Reads(window, [kAXPositionAttribute, kAXSizeAttribute])) }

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
        let item = Reads(node, [kAXRoleAttribute, kAXParentAttribute])
        guard item.answered(kAXRoleAttribute, kAXParentAttribute) else { failUnreadable() }
        if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(item.text(kAXRoleAttribute) ?? "") {
            var settable = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(node, kAXFocusedAttribute as CFString, &settable) == .success && settable.boolValue ? node : nil
        }
        guard let parent = item.element(kAXParentAttribute) else { return nil }
        hit = parent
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
let nameKeys = [kAXTitleAttribute, kAXDescriptionAttribute, kAXTitleUIElementAttribute]
/// Throws instead of passing over a name that the app failed to give.
func controlName(_ node: Reads) throws -> String? {
    func clean(_ item: Reads, _ key: String) throws -> String? {
        guard item.answered(key) else { throw Unreadable() }
        guard let text = item.text(key) else { return nil }
        let line = text.components(separatedBy: .controlCharacters).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return line.isEmpty ? nil : line
    }
    if let text = try clean(node, kAXTitleAttribute) ?? clean(node, kAXDescriptionAttribute) { return text }
    guard node.answered(kAXTitleUIElementAttribute) else { throw Unreadable() }
    guard let label = node.element(kAXTitleUIElementAttribute) else { return nil }
    let item = Reads(label, [kAXValueAttribute, kAXTitleAttribute])
    return try clean(item, kAXValueAttribute) ?? clean(item, kAXTitleAttribute)
}

// A model label is not evidence of what will receive input. Check the
// native container on inspection and again when delivering the action.
let dialogKeys = [kAXTopLevelUIElementAttribute, kAXWindowAttribute, kAXRoleAttribute, kAXSubroleAttribute, kAXModalAttribute]
func isDialog(_ item: Reads) -> Bool {
    func modal(_ window: Reads) -> Bool {
        guard window.answered(kAXRoleAttribute, kAXSubroleAttribute) else { failUnreadable() }
        let subrole = window.text(kAXSubroleAttribute) ?? ""
        if subrole == "AXSystemDialog" { fail("System permissions require the person") }
        if window.text(kAXRoleAttribute) == "AXSheet" || subrole == "AXDialog" || subrole == "AXAlert" { return true }
        guard window.answered(kAXModalAttribute) else { failUnreadable() }
        return window[kAXModalAttribute] as? Bool == true
    }
    for key in [kAXTopLevelUIElementAttribute, kAXWindowAttribute] {
        guard item.answered(key) else { failUnreadable() }
        guard let owner = item.element(key) else { continue }
        return modal(Reads(owner, [kAXRoleAttribute, kAXSubroleAttribute, kAXModalAttribute]))
    }
    return modal(item)
}

/// Only an app that answers both questions can have text put into its field.
func acceptsText(_ field: AXUIElement) -> Bool {
    let item = Reads(field, [kAXSubroleAttribute, "AXProtectedContent"])
    return item.answered(kAXSubroleAttribute, "AXProtectedContent") &&
        (item[kAXSubroleAttribute] == nil || item.text(kAXSubroleAttribute) == "AXSearchField") &&
        (item["AXProtectedContent"] == nil || item["AXProtectedContent"] as? Bool == false)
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
          case let item = Reads(node, [kAXRoleAttribute, kAXSubroleAttribute] + nameKeys),
          let role = item.text(kAXRoleAttribute),
          item.answered(kAXSubroleAttribute), item.text(kAXSubroleAttribute) != "AXSecureTextField",
          // Never part of the batch: a password must not be read at all.
          let value = read(node, kAXValueAttribute) else { return nil }
    func short(_ text: String?) -> String? {
        guard let line = text?.components(separatedBy: .controlCharacters).joined(separator: " ").trimmingCharacters(in: .whitespaces), !line.isEmpty else { return nil }
        return "“" + line.prefix(80) + (line.count > 80 ? "…" : "") + "”"
    }
    func name() -> String? { short(try? controlName(item)) }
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
/// `known` holds what was already read of the element and those around it.
func instance(_ element: AXUIElement, _ known: [Reads]) -> [String] {
    guard let first = known.first, first.answered(kAXWindowAttribute) else { failUnreadable() }
    var parts = [String(CFHash(element))]
    if let window = first.element(kAXWindowAttribute) { parts.append(String(CFHash(window))) }
    var budget = 40
    func words(_ element: AXUIElement, _ depth: Int) {
        guard budget > 0 else { return }
        budget -= 1
        let item = Reads(element, [kAXRoleAttribute] + (depth < 3 ? [kAXChildrenAttribute] : []))
        guard item.answered(kAXRoleAttribute) else { failUnreadable() }
        if item.text(kAXRoleAttribute) == kAXStaticTextRole {
            // Only text: the value of a field may be a password.
            let text = Reads(element, [kAXValueAttribute])
            guard text.answered(kAXValueAttribute) else { failUnreadable() }
            parts.append(text.text(kAXValueAttribute) ?? "")
        } else if depth < 3 {
            guard item.answered(kAXChildrenAttribute) else { failUnreadable() }
            for child in item[kAXChildrenAttribute] as? [AXUIElement] ?? [] { words(child, depth + 1) }
        }
    }
    var current = element
    for level in 0..<5 {
        let item = level < known.count ? known[level] : Reads(current, [kAXRoleAttribute, kAXParentAttribute])
        guard item.answered(kAXRoleAttribute, kAXParentAttribute) else { failUnreadable() }
        if item.text(kAXRoleAttribute) == kAXRowRole {
            words(current, 0)
            break
        }
        guard let parent = item.element(kAXParentAttribute) else { break }
        current = parent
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
    let clicking = ["click","right_click","double_click","hold"].contains(request.action)
    let place = [kAXRoleAttribute,kAXSubroleAttribute,kAXIdentifierAttribute,kAXTitleAttribute,kAXPositionAttribute,kAXSizeAttribute]
    func ask(_ element: AXUIElement, _ more: [String] = []) -> Reads {
        let names = clicking && label == nil ? nameKeys : []
        var keys = place + [kAXParentAttribute]
        for key in names + more where !keys.contains(key) { keys.append(key) }
        return Reads(element, keys)
    }
    var current = ask(hit, dialogKeys + (request.noteBody == true ? [kAXNumberOfCharactersAttribute] : []))
    let dialog = isDialog(current)
    if request.action == "type" { typingTarget = hit }
    if request.noteBody == true {
        guard request.action == "type", NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.Notes",
              current.text(kAXRoleAttribute) == kAXTextAreaRole,
              current[kAXNumberOfCharactersAttribute] as? Int == 0 else { fail("Expected an empty note") }
        noteEditor = hit
    }
    var parts: [String] = []
    var chain: [Reads] = []
    for level in 0..<5 {
        chain.append(current)
        if clicking, label == nil, let role = current.text(kAXRoleAttribute),
           [kAXCheckBoxRole, kAXRadioButtonRole, kAXButtonRole].contains(role) {
            // Without its name a permission button would pass for any other.
            let found: String?
            do { found = try controlName(current) } catch { failUnreadable() }
            if let name = found, name.count <= 80 {
                checkPermissionButton(name)
                label = name
                parts.append(name)
            }
        }
        if place.contains(where: { current.text($0) == "AXSecureTextField" }) { fail("Secure input") }
        for key in place + [kAXParentAttribute] where !current.answered(key) { failUnreadable() }
        for key in place {
            let attr = current[key]
            if let attr = attr, CFGetTypeID(attr) == AXValueGetTypeID() {
                let v = attr as! AXValue
                var point = CGPoint.zero
                var size = CGSize.zero
                if AXValueGetType(v) == .cgPoint && AXValueGetValue(v,.cgPoint,&point) { parts.append(String(describing:point)) }
                if AXValueGetType(v) == .cgSize && AXValueGetValue(v,.cgSize,&size) { parts.append(String(describing:size)) }
            } else { parts.append(attr as? String ?? "") }
        }
        guard level < 4, let parent = current.element(kAXParentAttribute) else { break }
        current = ask(parent)
    }
    parts = [String(pid)] + instance(hit, chain) + parts
    return (dialog ? "dialog:" : "") + Data(SHA256.hash(data: Data(parts.joined(separator:"\u{1f}").utf8))).base64EncodedString()
}
