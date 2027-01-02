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
    private var failed: Set<String> = []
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
            if status == .failure { failed.insert(key) }
        }
    }
    /// The text view of TextEdit and Notes lists a description and then fails
    /// to give it, every time. A text area is never a password field, so what
    /// it holds may be told without one. Nothing else reads it as absent.
    mutating func allowFailedTextAreaDescription() {
        if text(kAXRoleAttribute) == kAXTextAreaRole, failed.contains(kAXDescriptionAttribute) { absent.insert(kAXDescriptionAttribute) }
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
    var text: String
    let display: UInt32
    let pid: Int32
    let window: UInt32?
    let target: String?
    let background: Bool?
    let noteBody: Bool?
    var exactText: Bool? = nil
    var beats: [String]? = nil
    let timing: Timing?
}

func fail(_ reason: String, status: Int32 = 1) -> Never {
    print(reason)
    exit(status)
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

/// Chrome and apps built on it answer with what the question before found, and
/// only then look up the new point: asked about a field, the first answer may
/// be the whole page that `wake` asked about. So ask until the answer stays.
/// A scheduled action has no time to wait and takes the first one, which its
/// check before delivery has just asked for.
@discardableResult
func elementAt(_ root: AXUIElement, _ point: CGPoint, _ hit: inout AXUIElement?, settle: Bool) -> AXError {
    var status = AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit)
    // Apple's own apps are not built on Chromium and answer for this point at
    // once. Safari shows web pages and keeps the wait.
    var owner: pid_t = 0
    if settle, let found = hit, AXUIElementGetPid(found, &owner) == .success,
       let bundle = NSRunningApplication(processIdentifier: owner)?.bundleIdentifier,
       bundle.hasPrefix("com.apple."), !bundle.hasPrefix("com.apple.Safari") { return status }
    for _ in 0..<(settle ? 5 : 0) {
        usleep(80_000)
        var next: AXUIElement?
        status = AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &next)
        let same = next.map { found in hit.map { CFEqual($0, found) } ?? false } ?? (hit == nil)
        hit = next
        if same { break }
    }
    return status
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
    elementAt(AXUIElementCreateSystemWide(), point, &hit, settle: r.timing == nil)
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
/// Keep a planned separator only where it is needed. A screenshot can't
/// show whether there's already whitespace before the cursor.
func typedText(_ text: String, into field: AXUIElement, exact: Bool = false, moveCaret: Bool = false) -> String {
    guard !exact else { return text }
    let role = Reads(field, [kAXRoleAttribute]).text(kAXRoleAttribute)
    let singleLine = role == kAXTextFieldRole || role == kAXComboBoxRole
    guard singleLine || role == kAXTextAreaRole,
          moveCaret || text.first?.isWhitespace == true || text.last == " " else { return text }
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(field, kAXValueAttribute as CFString, &value) == .success,
          let whole = value as? NSString else { return text }
    var result = text[...]
    if singleLine, whole.length == 0 {
        let rest = result.drop(while: \.isWhitespace)
        if !rest.isEmpty { result = rest }
    }
    let selectionKey = kAXSelectedTextRangeAttribute as CFString
    func selection() -> NSRange? {
        var selected: CFTypeRef?
        var range = CFRange()
        guard AXUIElementCopyAttributeValue(field, selectionKey, &selected) == .success,
              let selected, CFGetTypeID(selected) == AXValueGetTypeID(),
              AXValueGetValue(selected as! AXValue, .cfRange, &range) else { return nil }
        return NSRange(location: range.location, length: range.length)
    }
    guard var range = selection(),
          range.location >= 0, range.length >= 0, range.location <= whole.length - range.length
    else { return String(result) }
    // Use an existing end-of-line separator for this text or the next step.
    if moveCaret, range.length == 0, range.location < whole.length,
       whole.character(at: range.location) == 0x20,
       !result.isEmpty, result.drop(while: { $0 == " " }).first?.isWhitespace != true,
       !result.contains(where: \.isNewline) {
        var start = 0, end = 0
        whole.getLineStart(&start, end: nil, contentsEnd: &end, for: range)
        let prefix = whole.substring(with: NSRange(location: start, length: range.location - start))
        let suffix = whole.substring(with: NSRange(location: range.location, length: end - range.location))
        if prefix.contains(where: { !$0.isWhitespace }), suffix.allSatisfy({ $0 == " " }) {
            var pid: pid_t = 0
            var focused: CFTypeRef?, current: CFTypeRef?
            var destination = CFRange(location: end, length: 0)
            guard let caret = AXValueCreate(.cfRange, &destination),
                  AXUIElementGetPid(field, &pid) == .success,
                  AXUIElementCopyAttributeValue(field, kAXValueAttribute as CFString, &current) == .success,
                  let current = current as? NSString, current == whole, selection() == range,
                  AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute as CFString, &focused) == .success,
                  let focused, CFEqual(focused, field)
            else { fail("Control changed before typing") }
            range.location = end
            guard AXUIElementSetAttributeValue(field, selectionKey, caret) == .success,
                  selection() == range else { fail("Could not move the cursor to the end of the line") }
        }
    }
    if result.first == " ", range.length == 0, range.location > 0,
       let before = Unicode.Scalar(whole.character(at: range.location - 1)),
       CharacterSet.whitespacesAndNewlines.contains(before) {
        result = result.drop(while: { $0 == " " })
    }
    // A separator typed by itself can be followed by a paste. Drop trailing
    // spaces only from actual text that ends the entry.
    if result.last == " ", range.location + range.length == whole.length,
       let lastContent = result.lastIndex(where: { $0 != " " }), !result[lastContent].isWhitespace {
        result = result[...lastContent]
    }
    return String(result)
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
        // The same message also says where the control sits.
        let place = Reads(owner, [kAXRoleAttribute, kAXSubroleAttribute, kAXModalAttribute, kAXDocumentAttribute, kAXIdentifierAttribute])
        if place.text(kAXIdentifierAttribute) == "save-panel" { targetFlags.insert("save-panel") }
        if let document = place.text(kAXDocumentAttribute), !document.isEmpty { targetFlags.insert("document") }
        return modal(place)
    }
    return modal(item)
}

/// Only an app that answers both questions can have text put into its field.
let textKeys = [kAXSubroleAttribute, "AXProtectedContent"]
func acceptsText(_ field: AXUIElement) -> Bool { plainText(Reads(field, textKeys)) }
func plainText(_ item: Reads) -> Bool {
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

/// One line of what a control shows or is called, quoted and cut short. With
/// `through`, a long text shows the part that ends there.
func quoted(_ text: String?, through end: Int? = nil) -> String? {
    guard var line = text else { return nil }
    if let end, (line as NSString).length > 80 {
        let all = line as NSString
        let from = max(0, min(end, all.length) - 80)
        line = (from > 0 ? "…" : "") + all.substring(with: all.rangeOfComposedCharacterSequences(for: NSRange(location: from, length: min(80, all.length - from))))
    }
    // Spaces stay: a stray one in a field is something to see.
    line = line.components(separatedBy: .controlCharacters).joined(separator: " ")
    return line.isEmpty ? nil : "“" + line.prefix(81) + (line.count > 81 ? "…" : "") + "”"
}
let secretKeys = [kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute, "AXDOMIdentifier"]
/// Whether a field may hold a secret, so that its text is never read. A shown
/// password is a plain field, so its names count too, and so does a failed check.
func secretField(_ item: Reads) -> Bool {
    guard plainText(item), let name = try? controlName(item) ?? "" else { return true }
    return ([name] + secretKeys.compactMap { item.text($0) }).joined(separator: " ").range(
        of: #"passw|passcode|passphrase|kennwort|contraseña|mot de passe|secret|token|api.?key|one.?time|verification.?code|security.?code|recovery|\bpin\b|\bcv[cv]\b|card.?number"#,
        options: [.regularExpression, .caseInsensitive]) != nil
}
/// What the control says now. The mouse pointer often covers a checkbox that
/// was just clicked, so the next picture does not show it.
func holds(_ node: AXUIElement, through end: Int? = nil, verifiedText: String? = nil) -> String? {
    var item = Reads(node, [kAXRoleAttribute] + textKeys + nameKeys + secretKeys.filter { !nameKeys.contains($0) })
    item.allowFailedTextAreaDescription()
    guard let role = item.text(kAXRoleAttribute) else { return nil }
    func name() -> String { quoted(try? controlName(item)) ?? "It" }
    // Never part of a batch: a password must not be read at all.
    func value() -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(node, kAXValueAttribute as CFString, &result) == .success ? result : nil
    }
    switch role {
    case kAXCheckBoxRole, kAXRadioButtonRole:
        guard let on = value() as? Int else { return nil }
        return name() + (on == 1 ? " is on now." : on == 0 ? " is off now." : " is partly on now.")
    case kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, kAXPopUpButtonRole:
        guard !secretField(item) else { return nil }
        // An empty note has no value at all, only a count of nothing.
        guard let text = verifiedText ?? value() as? String ?? (role == kAXTextAreaRole && characters(node) == 0 ? "" : nil) else { return nil }
        return name() + (quoted(text, through: end).map { " says " + $0 + " now." } ?? " is empty now.")
    default: return nil
    }
}
func characters(_ node: AXUIElement) -> Int? {
    var result: CFTypeRef?
    return AXUIElementCopyAttributeValue(node, kAXNumberOfCharactersAttribute as CFString, &result) == .success ? result as? Int : nil
}
func element(_ r: Request, _ pid: Int32, settle: Bool) -> AXUIElement? {
    let bounds = CGDisplayBounds(r.display)
    var hit: AXUIElement?
    let point = CGPoint(x: bounds.minX + r.x * bounds.width / 1000, y: bounds.minY + r.y * bounds.height / 1000)
    elementAt(AXUIElementCreateSystemWide(), point, &hit, settle: settle)
    var owner: pid_t = 0
    guard let node = hit, AXUIElementGetPid(node, &owner) == .success, owner == pid else { return nil }
    return node
}
/// Which control is under a click, asked before it: the click may remove it.
/// A field is named by its label, never by what it holds.
func clicked(_ r: Request) -> String? {
    let kinds = [kAXButtonRole: "button", "AXLink": "link", kAXCheckBoxRole: "checkbox", kAXRadioButtonRole: "radio button",
                 kAXTextFieldRole: "text field", kAXTextAreaRole: "text area", kAXComboBoxRole: "combo box",
                 kAXPopUpButtonRole: "pop-up button", kAXMenuButtonRole: "menu button", kAXMenuItemRole: "menu item",
                 kAXMenuBarItemRole: "menu", "AXTab": "tab", kAXSliderRole: "slider"]
    let verb = r.action == "right_click" ? "Right-clicked" : r.action == "double_click" ? "Double-clicked" : "Clicked"
    var current = element(r, r.pid, settle: r.timing == nil)
    var words: String?
    for _ in 0..<4 {
        guard let node = current else { break }
        let item = Reads(node, [kAXRoleAttribute, kAXParentAttribute, kAXPlaceholderValueAttribute] + nameKeys)
        guard let role = item.text(kAXRoleAttribute) else { break }
        // Only text: the value of a field may be a password.
        if role == kAXStaticTextRole, words == nil { words = Reads(node, [kAXValueAttribute]).text(kAXValueAttribute) }
        if let kind = kinds[role] {
            let field = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role)
            let text = (try? controlName(item)) ?? (field ? item.text(kAXPlaceholderValueAttribute) : words)
            return quoted(text).map { "\(verb) the \($0) \(kind)." } ?? "\(verb) a \(kind) without a name."
        }
        current = item.element(kAXParentAttribute)
    }
    return quoted(words).map { "\(verb) the text \($0)." }
}
/// What the clicked or typed-into control says after the step.
func outcome(_ r: Request) -> String? {
    guard r.action == "click" || r.action == "type" else { return nil }
    usleep(100_000)
    if r.action == "click" { return element(r, r.pid, settle: true).flatMap { holds($0) } }
    let focused = Reads(AXUIElementCreateApplication(r.pid), [kAXFocusedUIElementAttribute]).element(kAXFocusedUIElementAttribute)
    return focused.flatMap { holds($0) }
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
var targetRole: String?
var targetFlags = Set<String>()
/// `owner`: the app the control must belong to when a click only brings
/// another app's visible window forward. Otherwise the request's own app.
func identity(_ request: Request, _ label: inout String?, owner: Int32? = nil, capture: (AXUIElement) -> Void = { _ in }) -> String {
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
        // Inspection may wake Electron's accessibility tree. Delivery has
        // already inspected an exact control and must not wait for a new one.
        let wakes = CommandLine.arguments.last == "inspect" &&
            AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
        for attempt in 0..<(wakes ? 30 : 1) where element == nil {
            if attempt > 0 { usleep(100_000) }
            if let obj = read(root, kAXFocusedUIElementAttribute), CFGetTypeID(obj) == AXUIElementGetTypeID() { element = (obj as! AXUIElement) }
        }
    } else {
        let bounds = CGDisplayBounds(request.display)
        let point = CGPoint(x: bounds.minX + request.x * bounds.width / 1000, y: bounds.minY + request.y * bounds.height / 1000)
        elementAt(AXUIElementCreateSystemWide(), point, &element, settle: request.timing == nil)
    }
    guard let hit = element else { if keyboard { fail("No focus") }; return "unknown" }
    capture(hit)
    var pid: pid_t = 0
    guard AXUIElementGetPid(hit, &pid) == .success else { fail("Missing target") }
    // A system prompt may cover an approved window without changing the front app.
    if let owner {
        guard pid == owner, !keyboard else { fail("Focus changed: control is not in the window to bring forward") }
    } else if pid != request.pid {
        if keyboard || request.window != nil { fail("Focus changed: control belongs to another app") }
        // Keep cross-app planning possible, but never perform the foreign click.
        if CommandLine.arguments.last != "inspect" { fail("Target app changed") }
    }
    let clicking = ["click","right_click","double_click","hold"].contains(request.action)
    // Space and Return work the focused button as a click does, also with other
    // keys held down, and so does a typed space. Only that control is named
    // then, never one around it.
    let activating = request.action == "press" && request.text.lowercased().split(separator: "+").contains { ["space","return","enter"].contains($0) }
        || request.action == "type" && request.text.contains(" ")
    let place = [kAXRoleAttribute,kAXSubroleAttribute,kAXIdentifierAttribute,kAXTitleAttribute,kAXPositionAttribute,kAXSizeAttribute]
    func ask(_ element: AXUIElement, _ more: [String] = []) -> Reads {
        let names = (clicking || activating) && label == nil ? nameKeys : []
        var keys = place + [kAXParentAttribute]
        for key in names + more where !keys.contains(key) { keys.append(key) }
        return Reads(element, keys)
    }
    var current = ask(hit, dialogKeys + (request.noteBody == true ? [kAXNumberOfCharactersAttribute] : []))
    let dialog = isDialog(current)
    // What the app's own risk check goes by: the kind of control. `isDialog`
    // noted whether it sits in a document window or in the app's save panel.
    targetRole = current.text(kAXRoleAttribute)
    if request.action == "type" {
        typingTarget = hit
        // Only marks the field: what is typed there is left out of the step list.
        let field = Reads(hit, textKeys + nameKeys + secretKeys.filter { !nameKeys.contains($0) })
        if plainText(field), secretField(field) { targetFlags.insert("private") }
    }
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
        if clicking || (activating && level == 0), label == nil, let role = current.text(kAXRoleAttribute),
           [kAXCheckBoxRole, kAXRadioButtonRole, kAXButtonRole, kAXMenuItemRole, kAXMenuBarItemRole,
            kAXMenuButtonRole, kAXPopUpButtonRole, "AXLink"].contains(role) {
            // Without its name a permission button would pass for any other.
            let found: String?
            do { found = try controlName(current) } catch { failUnreadable() }
            if let name = found {
                checkPermissionButton(name)
                // A long name is not told, but a change to it still counts.
                if name.count <= 80 { label = name }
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
