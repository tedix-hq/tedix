// Pictures of a display without the windows a person wants to keep to
// themselves. macOS leaves them out before this program gets a picture, also
// while they move, and their place is painted black.
//
//   mac-screen list               the open windows, as JSON
//   mac-screen stream <display>   JPEG pictures, each after its length in four
//                                 bytes; length 0 means nothing changed
//
// `stream` reads {"apps":[bundle ids],"windows":[window numbers]} as its first
// line and ends when its input closes.
import AppKit
import ScreenCaptureKit

func fail(_ reason: String) -> Never {
    FileHandle.standardError.write((reason + "\n").data(using: .utf8)!)
    exit(1)
}

struct Window {
    let id: UInt32
    let pid: Int32
    let layer: Int
    let alpha: Double
    let frame: CGRect
    let app: String
    let title: String
}

/// Front to back.
func openWindows() -> [Window] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return list.compactMap { entry in
        guard let id = entry[kCGWindowNumber as String] as? UInt32,
              let pid = entry[kCGWindowOwnerPID as String] as? Int32,
              let box = entry[kCGWindowBounds as String] as? [String: Any],
              let frame = CGRect(dictionaryRepresentation: box as CFDictionary) else { return nil }
        return Window(
            id: id, pid: pid,
            layer: entry[kCGWindowLayer as String] as? Int ?? 0,
            alpha: entry[kCGWindowAlpha as String] as? Double ?? 1,
            frame: frame,
            app: entry[kCGWindowOwnerName as String] as? String ?? "",
            title: entry[kCGWindowName as String] as? String ?? "")
    }
}

func bundle(_ pid: Int32) -> String? {
    NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
}

/// What is left of `area` beside `other`.
func remainder(_ area: CGRect, _ other: CGRect) -> [CGRect] {
    let cut = area.intersection(other)
    if cut.isNull || cut.isEmpty { return [area] }
    return [
        CGRect(x: area.minX, y: area.minY, width: area.width, height: cut.minY - area.minY),
        CGRect(x: area.minX, y: cut.maxY, width: area.width, height: area.maxY - cut.maxY),
        CGRect(x: area.minX, y: cut.minY, width: cut.minX - area.minX, height: cut.height),
        CGRect(x: cut.maxX, y: cut.minY, width: area.maxX - cut.maxX, height: cut.height),
    ].filter { $0.width > 0 && $0.height > 0 }
}

struct Hidden: Decodable {
    let apps: [String]
    let windows: [UInt32]
}

final class Pictures: NSObject, SCStreamOutput, SCStreamDelegate {
    let hidden: Hidden
    let queue = DispatchQueue(label: "pictures")
    let context = CIContext()
    var display: SCDisplay!
    var stream: SCStream!
    /// Apps with a hidden window. Windows they open later are hidden too.
    var partly = Set<Int32>()
    /// The other windows of these apps, which were open at the start.
    var shown = Set<UInt32>()
    /// Apps that macOS leaves out now.
    var left = Set<Int32>()
    var updating = false
    var latest: CVPixelBuffer?
    var changed = false
    /// Pictures from before this moment can show a window that is hidden now.
    var validAfter = CMTime.zero
    var covered: [CGRect] = []
    var bundles: [Int32: String] = [:]

    init(_ hidden: Hidden) { self.hidden = hidden }

    func isHidden(_ window: Window) -> Bool {
        if partly.contains(window.pid) { return !shown.contains(window.id) }
        if bundles[window.pid] == nil { bundles[window.pid] = bundle(window.pid) ?? "" }
        return hidden.apps.contains(bundles[window.pid]!)
    }

    func filter(_ content: SCShareableContent) -> SCContentFilter {
        let apps = content.applications.filter {
            hidden.apps.contains($0.bundleIdentifier) || partly.contains($0.processID)
        }
        left = Set(apps.map(\.processID))
        return SCContentFilter(
            display: display, excludingApplications: apps,
            exceptingWindows: content.windows.filter { shown.contains($0.windowID) })
    }

    func start(_ id: CGDirectDisplayID) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let found = content.displays.first(where: { $0.displayID == id }) else { fail("display") }
        display = found
        let all = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
        func pid(_ entry: [String: Any]) -> Int32? { entry[kCGWindowOwnerPID as String] as? Int32 }
        func number(_ entry: [String: Any]) -> UInt32? { entry[kCGWindowNumber as String] as? UInt32 }
        let chosen = all.filter { hidden.windows.contains(number($0) ?? 0) }
        partly = Set(chosen.compactMap(pid)).filter { !hidden.apps.contains(bundle($0) ?? "") }
        shown = Set(all.filter { partly.contains(pid($0) ?? 0) }.compactMap(number)).subtracting(hidden.windows)
        let settings = SCStreamConfiguration()
        let mode = CGDisplayCopyDisplayMode(id)
        let sharp = CGFloat(mode?.pixelWidth ?? display.width) / CGFloat(max(1, mode?.width ?? display.width))
        let scale = min(sharp, 1920 / CGFloat(display.width))
        settings.width = Int(CGFloat(display.width) * scale)
        settings.height = Int(CGFloat(display.height) * scale)
        settings.minimumFrameInterval = CMTime(value: 1, timescale: 15)
        settings.showsCursor = true
        stream = SCStream(filter: filter(content), configuration: settings, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(66))
        timer.setEventHandler { [self] in tick() }
        timer.resume()
        self.timer = timer
    }
    var timer: DispatchSourceTimer?

    func stream(_ stream: SCStream, didStopWithError error: Error) { fail("stopped") }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              info[.status] as? Int == SCFrameStatus.complete.rawValue,
              sample.presentationTimeStamp >= validAfter, let buffer = sample.imageBuffer else { return }
        latest = buffer
        changed = true
    }

    /// Runs on `queue`, like the pictures. The windows are read after the picture
    /// was taken, so a hidden app that just opened holds the picture back.
    func tick() {
        guard !updating, let buffer = latest else { return }
        let windows = openWindows()
        let secret = windows.filter(isHidden)
        if !secret.allSatisfy({ left.contains($0.pid) }) { return update() }
        var areas: [CGRect] = []
        for (index, window) in windows.enumerated() where isHidden(window) && window.alpha > 0 {
            var rest = [window.frame.intersection(display.frame)].filter { !$0.isNull && !$0.isEmpty }
            for front in windows[..<index] where front.layer == 0 && front.alpha >= 1 && !isHidden(front) {
                rest = rest.flatMap { remainder($0, front.frame) }
            }
            areas += rest
        }
        if !changed && areas == covered { return send(Data()) }
        guard let picture = draw(buffer, areas) else { fail("picture") }
        changed = false
        covered = areas
        send(picture)
    }

    func update() {
        updating = true
        latest = nil
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { [self] content, _ in
            guard let content else { fail("content") }
            queue.async { [self] in
                stream.updateContentFilter(filter(content)) { [self] error in
                    if error != nil { fail("filter") }
                    queue.async { [self] in
                        validAfter = CMClockGetTime(CMClockGetHostTimeClock())
                        updating = false
                        latest = nil
                    }
                }
            }
        }
    }

    func draw(_ buffer: CVPixelBuffer, _ areas: [CGRect]) -> Data? {
        let width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer)
        guard let image = context.createCGImage(CIImage(cvPixelBuffer: buffer), from: CGRect(x: 0, y: 0, width: width, height: height)),
              let page = CGContext(
                data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        page.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let x = CGFloat(width) / display.frame.width, y = CGFloat(height) / display.frame.height
        page.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
        for area in areas {
            page.fill(CGRect(
                x: (area.minX - display.frame.minX) * x,
                y: CGFloat(height) - (area.maxY - display.frame.minY) * y,
                width: area.width * x, height: area.height * y).integral)
        }
        guard let result = page.makeImage() else { return nil }
        return NSBitmapImageRep(cgImage: result).representation(using: .jpeg, properties: [.compressionFactor: 0.9])
    }

    func send(_ picture: Data) {
        var length = UInt32(picture.count).bigEndian
        FileHandle.standardOutput.write(Data(bytes: &length, count: 4) + picture)
    }
}

let arguments = CommandLine.arguments
if arguments.count == 2 && arguments[1] == "list" {
    let windows = openWindows().filter { $0.layer == 0 && $0.frame.width > 60 && $0.frame.height > 60 }.map {
        ["window": Int($0.id), "app": $0.app, "title": $0.title, "bundle": bundle($0.pid) ?? ""] as [String: Any]
    }
    FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: windows))
    exit(0)
}
guard arguments.count == 3, arguments[1] == "stream", let id = UInt32(arguments[2]),
      let line = readLine(), let hidden = try? JSONDecoder().decode(Hidden.self, from: Data(line.utf8)) else { fail("usage") }
signal(SIGPIPE, SIG_DFL)
Thread.detachNewThread {
    while readLine() != nil {}
    exit(0)
}
// Connects to the window server, which reading windows needs.
_ = NSApplication.shared
let pictures = Pictures(hidden)
Task {
    do { try await pictures.start(id) } catch { fail("start: \(error)") }
}
RunLoop.main.run()
