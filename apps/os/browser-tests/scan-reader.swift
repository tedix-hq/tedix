import AppKit
import PDFKit
import Vision

enum ScanError: Error {
    case invalidPDF
    case missingImage
}

func makeFixture() throws -> Data {
    let document = PDFDocument()
    let size = NSSize(width: 900, height: 540)
    for (index, sentence) in ["Field notebook", "The hillside sample is Sambucus."].enumerated() {
        let image = NSImage(size: size, flipped: false) { bounds in
            NSColor.white.setFill()
            bounds.fill()
            (sentence as NSString).draw(at: NSPoint(x: 65, y: 260), withAttributes: [
                .font: NSFont.systemFont(ofSize: 43),
                .foregroundColor: NSColor.black,
            ])
            return true
        }
        guard let page = PDFPage(image: image) else { throw ScanError.missingImage }
        document.insert(page, at: index)
    }
    guard let data = document.dataRepresentation() else { throw ScanError.invalidPDF }
    return data
}

func recognize(_ data: Data) throws -> Data {
    guard let document = PDFDocument(data: data), !document.isLocked, document.allowsCopying
    else { throw ScanError.invalidPDF }
    let pages: [String] = try (0..<min(document.pageCount, 12)).map { index in
        guard let page = document.page(at: index) else { throw ScanError.invalidPDF }
        if let text = page.string, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return ""
        }
        let thumbnail = page.thumbnail(of: NSSize(width: 1600, height: 1600), for: .cropBox)
        guard let image = thumbnail.cgImage(forProposedRect: nil, context: nil, hints: nil)
        else { throw ScanError.missingImage }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: image).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }
    return try JSONEncoder().encode(pages)
}

if CommandLine.arguments.contains("--make-fixture") {
    FileHandle.standardOutput.write(try makeFixture())
} else {
    guard let path = CommandLine.arguments.dropFirst().first else { throw ScanError.invalidPDF }
    FileHandle.standardOutput.write(try recognize(Data(contentsOf: URL(fileURLWithPath: path))))
}
