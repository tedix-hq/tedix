// A made-up Accessibility tree for run.ts. These names take the place of the
// system calls in main.swift. An element is only a token, as it is there.
import ApplicationServices
import Foundation

let world = try! JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath:
    ProcessInfo.processInfo.environment["FAKE_AX"]!))) as! [String: Any]
let nodes = world["nodes"] as! [String: [String: Any]]

func token(_ id: String) -> AXUIElement { ApplicationServices.AXUIElementCreateApplication(pid_t(id)!) }
func node(_ element: AXUIElement) -> [String: Any] {
    nodes.first { CFEqual(token($0.key), element) }?.value ?? [:]
}
func AXIsProcessTrusted() -> Bool { true }
func AXUIElementCreateApplication(_ pid: pid_t) -> AXUIElement { token("1") }
func AXUIElementSetMessagingTimeout(_ element: AXUIElement, _ seconds: Float) -> AXError { .success }
func AXUIElementSetAttributeValue(_ element: AXUIElement, _ key: CFString, _ value: CFTypeRef) -> AXError { .failure }
func AXUIElementGetPid(_ element: AXUIElement, _ pid: UnsafeMutablePointer<pid_t>) -> AXError {
    pid.pointee = (world["pid"] as! NSNumber).int32Value
    return .success
}
func AXUIElementCopyElementAtPosition(_ root: AXUIElement, _ x: Float, _ y: Float,
                                      _ hit: UnsafeMutablePointer<AXUIElement?>) -> AXError {
    hit.pointee = token(world["hit"] as! String)
    return .success
}
func AXUIElementCopyAttributeValue(_ element: AXUIElement, _ key: CFString,
                                   _ result: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    let value = node(element)[key as String]
    switch key as String {
    case "AXParent", "AXWindow", "AXFocusedUIElement": result.pointee = (value as? String).map(token)
    case "AXChildren": result.pointee = (value as? [String]).map { $0.map(token) as CFArray }
    default: result.pointee = value as CFTypeRef?
    }
    return result.pointee == nil ? .noValue : .success
}
func AXUIElementCopyMultipleAttributeValues(_ element: AXUIElement, _ keys: CFArray, _ options: AXCopyMultipleAttributeOptions,
                                            _ values: UnsafeMutablePointer<CFArray?>) -> AXError {
    values.pointee = (keys as! [String]).map { key -> AnyObject in
        var value: CFTypeRef?
        _ = AXUIElementCopyAttributeValue(element, key as CFString, &value)
        if let value { return value }
        var missing = AXError.noValue
        return AXValueCreate(.axError, &missing)!
    } as CFArray
    return .success
}
