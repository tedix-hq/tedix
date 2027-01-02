// Runs ../target.swift on made-up controls for src/mac-control.test.ts. The
// functions below replace the system's, so nothing here reads or moves the
// desktop. Usage: check <click|press|type|said|field|typed> [batch=<busy|refused|short>]
// [stale=<control>] [keys=<the step's text>] [<control>.<attribute>=<text|number|!empty|!missing|!failed|!null|@start:length>]...
import AppKit
import ApplicationServices

var typingTarget: AXUIElement?
var noteEditor: AXUIElement?
func rect(_ window: UInt32) -> CGRect? { nil }

func control(_ id: Int32) -> AXUIElement { AXUIElementCreateApplication(id) }
func box(_ x: Double, _ y: Double) -> [String: CFTypeRef] {
    var point = CGPoint(x: x, y: y), size = CGSize(width: 90, height: 30)
    return [kAXPositionAttribute: AXValueCreate(.cgPoint, &point)!, kAXSizeAttribute: AXValueCreate(.cgSize, &size)!]
}
// 1 is the control, 2 to 4 contain it, 5 is the window and 6 a separate label.
var controls: [Int32: [String: CFTypeRef]] = [
    1: box(10, 10).merging([kAXRoleAttribute: kAXButtonRole as CFString, kAXTitleAttribute: "Save" as CFString,
                            kAXWindowAttribute: control(5), kAXTopLevelUIElementAttribute: control(5),
                            kAXValueAttribute: "hello" as CFString, kAXParentAttribute: control(2)]) { $1 },
    5: box(0, 0).merging([kAXRoleAttribute: kAXWindowRole as CFString, kAXSubroleAttribute: kAXStandardWindowSubrole as CFString,
                          kAXTitleAttribute: "Document" as CFString, kAXModalAttribute: kCFBooleanFalse]) { $1 },
    6: [kAXRoleAttribute: kAXStaticTextRole as CFString],
]
for id in Int32(2)...4 {
    controls[id] = box(0, Double(id)).merging([kAXRoleAttribute: kAXGroupRole as CFString, kAXParentAttribute: control(id + 1)]) { $1 }
}
controls[2]![kAXChildrenAttribute] = [control(1)] as CFArray
controls[3]![kAXChildrenAttribute] = [control(2), control(6)] as CFArray
var failed: Set<String> = []
var nulls: Set<String> = []
var batch = "", messages = 0, sawValue = false
/// What the first question about a point finds instead, as Chrome does.
var stale: Int32?
let app: Int32 = 99

func id(_ element: AXUIElement) -> Int32 { (Int32(1)...6).first { CFEqual(control($0), element) } ?? 0 }
func answer(_ element: AXUIElement, _ key: String) -> (AXError, CFTypeRef?) {
    let id = id(element)
    if id == 0, key == kAXFocusedUIElementAttribute { return (.success, control(1)) }
    if id == 1, key == kAXValueAttribute { sawValue = true }
    if failed.contains("\(id).\(key)") { return (.failure, nil) }
    guard let value = controls[id]?[key] else { return (.attributeUnsupported, nil) }
    return (.success, value)
}
@discardableResult func AXUIElementCopyAttributeValue(_ element: AXUIElement, _ key: CFString, _ value: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    messages += 1
    if batch == "busy" { return .cannotComplete }
    let (status, found) = answer(element, key as String)
    value.pointee = found
    return status
}
@discardableResult func AXUIElementCopyMultipleAttributeValues(_ element: AXUIElement, _ keys: CFArray, _ options: AXCopyMultipleAttributeOptions,
                                            _ values: UnsafeMutablePointer<CFArray?>) -> AXError {
    messages += 1
    if batch == "busy" { return .cannotComplete }
    if batch == "refused" { return .failure }
    var list: [AnyObject] = (keys as! [String]).map { key in
        if nulls.contains("\(id(element)).\(key)") { return kCFNull }
        var (status, found) = answer(element, key)
        return found ?? AXValueCreate(.axError, &status)!
    }
    if batch == "short" { list.removeLast() }
    values.pointee = list as CFArray
    return .success
}
@discardableResult func AXUIElementCopyElementAtPosition(_ root: AXUIElement, _ x: Float, _ y: Float, _ hit: UnsafeMutablePointer<AXUIElement?>) -> AXError {
    hit.pointee = control(stale ?? 1)
    stale = nil
    return .success
}
@discardableResult func AXUIElementGetPid(_ element: AXUIElement, _ pid: UnsafeMutablePointer<pid_t>) -> AXError { pid.pointee = app; return .success }
@discardableResult func AXUIElementSetAttributeValue(_ element: AXUIElement, _ key: CFString, _ value: CFTypeRef) -> AXError {
    guard id(element) == 1, key as String == kAXSelectedTextRangeAttribute else { return .attributeUnsupported }
    controls[1]![kAXSelectedTextRangeAttribute] = value
    return .success
}
@discardableResult func AXUIElementIsAttributeSettable(_ element: AXUIElement, _ key: CFString, _ can: UnsafeMutablePointer<DarwinBoolean>) -> AXError { .success }

if CommandLine.arguments[1] == "insertion" {
    let args = CommandLine.arguments
    let selection = NSRange(location: Int(args[3])!, length: Int(args[4])!)
    if let edit = TextInsertion(args[2], replacing: selection, with: args[5]),
       let match = edit.verify(args[6], caret: { Int(args[7]) }, correction: { range in
           // Stand in for NSSpellChecker; the verifier still checks the range
           // it asks about and whether the suggestion exactly fits the field.
           (edit.expected as NSString).substring(with: range) == "recieve" ? "receive" :
               (edit.expected as NSString).substring(with: range) == "teh" ? "the" : nil
       }) {
        print(([String(match.end)] + match.substitutions.map { "\($0.from) → \($0.to)" }).joined(separator: " | "))
    } else {
        print("unverified")
    }
    exit(0)
}

if CommandLine.arguments[1] == "exact-insertion" {
    let editor = NSTextView()
    editor.isAutomaticSpellingCorrectionEnabled = CommandLine.arguments[2] == "on"
    editor.string = "I saw "
    let selection = NSRange(location: 6, length: 0)
    editor.setSelectedRange(selection)
    guard let edit = TextInsertion(editor.string, replacing: selection, with: "teh ") else {
        fail("Invalid test edit")
    }
    editor.setAccessibilitySelectedText("teh ")
    let caret = editor.selectedRange()
    guard edit.verify(editor.string, exact: true, caret: { caret.length == 0 ? caret.location : nil },
                      correction: { _ in nil }) != nil,
          edit.verify("I saw the ", exact: true, caret: { 10 }, correction: { _ in "the" }) == nil,
          edit.verify("I saw teh  ", exact: true, caret: { 11 }, correction: { _ in nil }) == nil,
          editor.isAutomaticSpellingCorrectionEnabled == (CommandLine.arguments[2] == "on")
    else { fail("Exact edit was not verified") }
    try editor.string.write(toFile: CommandLine.arguments[3], atomically: true, encoding: .utf8)
    exit(0)
}

var typed = " Lane", keys = "x"
for argument in CommandLine.arguments.dropFirst(2) {
    let pair = argument.split(separator: "=", maxSplits: 1).map(String.init)
    if pair[0] == "batch" { batch = pair[1]; continue }
    if pair[0] == "stale" { stale = Int32(pair[1]); continue }
    if pair[0] == "text" { typed = pair[1]; continue }
    if pair[0] == "keys" { keys = pair[1]; continue }
    let place = pair[0].split(separator: ".").map(String.init), number = Int32(place[0])!
    switch pair[1] {
    case "!empty": controls[number]![place[1]] = "" as CFString
    case "!missing": controls[number]![place[1]] = nil
    case "!failed": failed.insert(pair[0])
    case "!null": nulls.insert(pair[0])
    case "true", "false": controls[number]![place[1]] = pair[1] == "true" ? kCFBooleanTrue : kCFBooleanFalse
    case "#6": controls[number]![place[1]] = control(6)
    default:
        if place[1] == kAXSelectedTextRangeAttribute, pair[1].hasPrefix("@") {
            let parts = pair[1].dropFirst().split(separator: ":")
            var range = CFRange(location: Int(parts[0])!, length: Int(parts[1])!)
            controls[number]![place[1]] = AXValueCreate(.cfRange, &range)
        } else {
            controls[number]![place[1]] = Int(pair[1]).map { $0 as CFNumber } ?? pair[1] as CFString
        }
    }
}
atexit { print("messages=\(messages)" + (sawValue ? " value" : "")) }
let mode = CommandLine.arguments[1]
let request = Request(action: mode == "said" ? "click" : mode, x: 0, y: 0, x2: 0, y2: 0, text: keys, display: 0, pid: app,
                      window: nil, target: nil, background: nil, noteBody: nil, timing: nil)
switch mode {
case "typed", "typed-exact", "typed-result", "typed-exact-result":
    let showResult = mode.hasSuffix("-result")
    let text = typedText(typed, into: control(1), exact: mode.hasPrefix("typed-exact"), moveCaret: showResult)
    if showResult {
        let before = controls[1]![kAXValueAttribute] as! String
        var range = CFRange()
        AXValueGetValue(controls[1]![kAXSelectedTextRangeAttribute] as! AXValue, .cfRange, &range)
        let selection = NSRange(location: range.location, length: range.length)
        print(text.isEmpty ? before : TextInsertion(before, replacing: selection, with: text)!.expected)
    } else {
        print("[" + text + "]")
    }
case "field": print(acceptsText(control(1)))
case "said": print(outcome(request) ?? "nothing")
default:
    var label: String?
    print(identity(request, &label), label ?? "-")
}
