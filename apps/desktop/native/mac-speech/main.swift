// Turns speech into text on this Mac with Apple's own recognizer. It opens no
// microphone and needs no network: the app sends sound on standard input
// (16 kHz, 16-bit, mono) and reads one JSON line per event.
//
//   mac-speech check en-US de-DE     which languages are ready
//   mac-speech install de-DE         download one from Apple, after a yes
//   mac-speech listen en-US de-DE    recognize, in the language that fits best
//
// The room level follows OpenSky's app/speech.js (MIT, Copyright (c) 2026
// Saad Kamal and Opensky contributors).
import AVFoundation
import Foundation
import Speech

func send(_ event: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func fail(_ code: String, _ message: String = "") -> Never {
    send(["type": "error", "code": code, "message": message])
    exit(1)
}

/// 20 ms of sound.
let blockSamples = 320

/// Tells a voice from the room, also with a fan or a hissing headset.
struct Room {
    let audible = 380.0 * 380.0
    var levels: [Double] = []
    lazy var limit = audible

    mutating func loud(_ block: [Int16]) -> Bool {
        let level = block.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(max(1, block.count))
        levels.append(level)
        if levels.count > 150 {
            levels.removeFirst()
            // The quietest moments of the last three seconds are the room.
            let floor = levels.sorted()[7]
            limit = max(audible, min(floor * 9, max(4096.0 * 4096.0, floor * 2.89)))
        }
        return level > limit
    }
}

@available(macOS 26, *)
func transcriber(_ locale: Locale) -> SpeechTranscriber {
    SpeechTranscriber(
        locale: locale,
        transcriptionOptions: [],
        reportingOptions: [.volatileResults, .fastResults],
        attributeOptions: [.transcriptionConfidence]
    )
}

/// Another app or macOS may have the language already. Then it only has to be
/// reserved for this app, which downloads nothing.
@available(macOS 26, *)
func ready(_ locale: Locale) async -> Bool {
    let module = transcriber(locale)
    if await AssetInventory.status(forModules: [module]) == .installed { return true }
    let here = await SpeechTranscriber.installedLocales
    guard here.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) }) else { return false }
    _ = try? await AssetInventory.reserve(locale: locale)
    return await AssetInventory.status(forModules: [module]) == .installed
}

@available(macOS 26, *)
func check(_ names: [String]) async {
    var languages: [String: String] = [:]
    for name in names {
        guard SpeechTranscriber.isAvailable,
              let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: name))
        else { languages[name] = "unsupported"; continue }
        if await ready(locale) { languages[name] = "ready"; continue }
        switch await AssetInventory.status(forModules: [transcriber(locale)]) {
        case .downloading: languages[name] = "downloading"
        case .supported: languages[name] = "needs_download"
        default: languages[name] = "unsupported"
        }
    }
    send(["type": "languages", "languages": languages])
}

@available(macOS 26, *)
func install(_ name: String) async {
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: name))
    else { fail("unsupported_language", name) }
    do {
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber(locale)]) {
            let watch = Task {
                while !Task.isCancelled {
                    send(["type": "progress", "fraction": request.progress.fractionCompleted])
                    try? await Task.sleep(for: .milliseconds(500))
                }
            }
            try await request.downloadAndInstall()
            watch.cancel()
        }
        send(["type": "installed", "language": name])
    } catch { fail("download_failed", error.localizedDescription) }
}

/// What each language made of the sentence that is spoken now.
@available(macOS 26, *)
actor Sentence {
    struct Part { let range: CMTimeRange; let text: String; let confidence: Double }
    var readings: [String: [Part]] = [:]
    var number = 0
    var active = false
    var last = ""

    func begin() { number += 1; active = true; last = ""; readings = [:]; send(["type": "speech_started", "utterance": number]) }

    func heard(_ language: String, _ result: SpeechTranscriber.Result, in sentence: Int) {
        guard active, sentence == number else { return }
        var sum = 0.0, count = 0.0
        for run in result.text.runs {
            guard let confidence = run.transcriptionConfidence else { continue }
            let size = Double(result.text[run.range].characters.count)
            sum += confidence * size
            count += size
        }
        let text = String(result.text.characters)
        let known = readings[language] ?? []
        let same = known.filter { $0.range.end > result.range.start && $0.range.start < result.range.end }
        // The last result can be only the end of the words: "." after "Stop.".
        if same.contains(where: { $0.range.start < result.range.start && $0.text.count > text.count && $0.text.hasSuffix(text) }) { return }
        // Otherwise a newer reading replaces the older one of the same moment.
        let parts = known.filter { $0.range.end <= result.range.start || $0.range.start >= result.range.end }
            + [Part(range: result.range, text: text, confidence: count > 0 ? sum / count : 0)]
        readings[language] = parts.sorted { $0.range.start < $1.range.start }
        if let (language, text) = best(), text != last {
            last = text
            send(["type": "partial", "utterance": number, "text": text, "language": language])
        }
    }

    func best() -> (String, String)? {
        readings
            .map { language, parts -> (String, String, Double) in
                let text = parts.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines)
                let size = parts.reduce(0) { $0 + $1.text.count }
                let sure = parts.reduce(0.0) { $0 + $1.confidence * Double($1.text.count) }
                return (language, text, size > 0 ? sure / Double(size) : 0)
            }
            .filter { !$0.1.isEmpty }
            .max { $0.2 < $1.2 }
            .map { ($0.0, $0.1) }
    }

    func end() {
        let found = best()
        active = false
        send(["type": "final", "utterance": number, "text": found?.1 ?? "", "language": found?.0 ?? ""])
    }
}

@available(macOS 26, *)
func listen(_ names: [String]) async {
    var locales: [Locale] = []
    for name in names {
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: name))
        else { fail("unsupported_language", name) }
        guard await ready(locale) else { fail("needs_download", name) }
        locales.append(locale)
    }
    guard !locales.isEmpty else { fail("no_language") }
    let sentence = Sentence()
    var recognizer = await Recognizer.prepare(names, locales, sentence)
    send(["type": "ready"])

    var room = Room()
    var before: [[Int16]] = []  // The start of a word is quieter than the word.
    var loud = 0, quiet = 0, speaking = false
    var rest = Data()
    let silence = [Int16](repeating: 0, count: blockSamples)
    for await chunk in standardInput() {
        rest.append(chunk)
        while rest.count >= blockSamples * 2 {
            let bytes = Data(rest.prefix(blockSamples * 2))
            rest = Data(rest.dropFirst(blockSamples * 2))
            let block = bytes.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
            if room.loud(block) { loud += 1; quiet = 0 } else { quiet += 1; if quiet > 5 { loud = 0 } }
            if !speaking {
                before.append(block)
                if before.count > 20 { before.removeFirst() }
                guard loud >= 4 else { continue }
                speaking = true
                await sentence.begin()
                before.forEach(recognizer.push)
                before = []
                continue
            }
            recognizer.push(block)
            // Text comes about once a second of sound. At the first short pause
            // a second of silence brings out what is known, so that "scroll
            // down" need not wait. Asking for a final result instead garbled
            // the words that followed.
            if quiet == 10 { for _ in 0 ..< 50 { recognizer.push(silence) } }
            // Exact commands already ran from the partial text, so a person
            // can take a short breath without losing the sentence.
            if quiet >= 35 {
                speaking = false
                loud = 0
                await recognizer.finish()
                await sentence.end()
                recognizer = await Recognizer.prepare(names, locales, sentence)
            }
        }
    }
    if speaking {
        await recognizer.finish()
        await sentence.end()
    }
    exit(0)
}

/// Apple's recognizer for one sentence. A second sentence in the same one can
/// come out as "...". The model stays loaded, so a new one is quick.
@available(macOS 26, *)
struct Recognizer {
    let analyzer: SpeechAnalyzer
    let format: AVAudioFormat
    let feed: AsyncStream<AnalyzerInput>.Continuation
    let readers: [Task<Void, Never>]

    static func prepare(_ names: [String], _ locales: [Locale], _ sentence: Sentence) async -> Recognizer {
        let modules = locales.map(transcriber)
        guard let wanted = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules, considering: wanted),
              format.sampleRate == 16000, format.commonFormat == .pcmFormatInt16
        else { fail("audio_format") }
        let analyzer = SpeechAnalyzer(modules: modules, options: .init(priority: .userInitiated, modelRetention: .processLifetime))
        let next = await sentence.number + 1
        let readers = zip(names, modules).map { name, module in
            Task {
                do { for try await result in module.results { await sentence.heard(name, result, in: next) } }
                catch is CancellationError {}
                catch { send(["type": "error", "code": "recognition_failed", "message": error.localizedDescription]) }
            }
        }
        let (input, feed) = AsyncStream<AnalyzerInput>.makeStream()
        do {
            try await analyzer.prepareToAnalyze(in: format)
            try await analyzer.start(inputSequence: input)
        } catch { fail("recognition_failed", error.localizedDescription) }
        return Recognizer(analyzer: analyzer, format: format, feed: feed, readers: readers)
    }

    func push(_ block: [Int16]) {
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(block.count)),
              let channel = buffer.int16ChannelData
        else { return }
        buffer.frameLength = AVAudioFrameCount(block.count)
        for (at, sample) in block.enumerated() { channel[0][at] = sample }
        feed.yield(AnalyzerInput(buffer: buffer))
    }

    func finish() async {
        feed.finish()
        // Apple can revise a volatile word at the end of the audio. Let every
        // language deliver its last revision before Sentence picks the winner.
        do { try await analyzer.finalizeAndFinishThroughEndOfInput() }
        catch {
            await analyzer.cancelAndFinishNow()
            send(["type": "error", "code": "recognition_failed", "message": error.localizedDescription])
        }
        for reader in readers { await reader.value }
    }
}

func standardInput() -> AsyncStream<Data> {
    AsyncStream { stream in
        let input = FileHandle.standardInput
        input.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                stream.finish()
                // A helper left behind keeps the recognizer from everyone else.
                DispatchQueue.global().asyncAfter(deadline: .now() + 2) { exit(0) }
            } else { stream.yield(data) }
        }
    }
}

let words = Array(CommandLine.arguments.dropFirst())
guard let command = words.first else { fail("usage") }
if #available(macOS 26, *) {
    switch command {
    case "check": await check(Array(words.dropFirst()))
    case "install": await install(words.dropFirst().first ?? "")
    case "listen": await listen(Array(words.dropFirst()))
    default: fail("usage")
    }
} else {
    fail("needs_macos_26")
}
