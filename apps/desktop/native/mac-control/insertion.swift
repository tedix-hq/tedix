import Foundation

struct TextInsertion {
    struct Match {
        var end: Int
        var substitutions: [(from: String, to: String)] = []
    }

    let before: String
    let expected: String
    let start: Int
    let end: Int

    init?(_ before: String, replacing selection: NSRange, with text: String) {
        guard before.utf16.count <= 65536,
              selection.location >= 0, selection.length >= 0,
              selection.location <= before.utf16.count - selection.length,
              let span = Range(selection, in: before) else { return nil }
        self.before = before
        expected = before.replacingCharacters(in: span, with: text)
        start = selection.location
        end = start + text.utf16.count
        guard !expected.utf8.elementsEqual(before.utf8) else { return nil }
    }

    /// Walk both complete values in order. A substitution can change a word
    /// or punctuation, but can't shift the surrounding text to another spot.
    func verify(_ actual: String, exact: Bool = false, caret: () -> Int?, correction: (NSRange) -> String?) -> Match? {
        guard let position = caret() else { return nil }
        if actual.utf8.elementsEqual(expected.utf8) {
            // Repeated text can yield the same value at several positions.
            return position == end ? Match(end: end) : nil
        }
        guard !exact, !actual.utf8.elementsEqual(before.utf8),
              let insertion = Range(NSRange(location: start, length: end - start), in: expected)
        else { return nil }

        // Include the words just beside the edit, even if there is already a
        // space there. Don't look past a line break or another word.
        func horizontalSpace(_ char: Character) -> Bool { char.isWhitespace && !char.isNewline }
        var left = insertion.lowerBound
        while left > expected.startIndex, horizontalSpace(expected[expected.index(before: left)]) {
            expected.formIndex(before: &left)
        }
        var right = insertion.upperBound
        while right < expected.endIndex, horizontalSpace(expected[right]) {
            expected.formIndex(after: &right)
        }

        func wordEnd(_ text: String, _ start: String.Index) -> String.Index {
            var end = start
            while end < text.endIndex, text[end].isLetter { text.formIndex(after: &end) }
            return end
        }

        var match = Match(end: end)
        var checkedSpelling = false
        var i = expected.startIndex
        var j = actual.startIndex
        while i < expected.endIndex, j < actual.endIndex {
            let old = expected[i]
            let new = actual[j]
            var next = expected.index(after: i)
            var actualNext = actual.index(after: j)
            let word = old.isLetter && new.isLetter
            if word {
                next = wordEnd(expected, i)
                actualNext = wordEnd(actual, j)
            } else if old == "-", new == "—" || new == "–",
                      next < expected.endIndex, expected[next] == "-" {
                expected.formIndex(after: &next)
            }
            let wanted = expected[i..<next]
            let found = actual[j..<actualNext]
            if !wanted.utf8.elementsEqual(found.utf8) {
                let overlapsInsertion = i < insertion.upperBound && next > insertion.lowerBound
                let adjacentWord = word && (next == left || i == right)
                guard overlapsInsertion || adjacentWord else { return nil }
                let capitalized = word && old.isLowercase && old.uppercased() == String(new)
                    && wanted.dropFirst().utf8.elementsEqual(found.dropFirst().utf8)
                let smartPunctuation = (old == "\"" && (new == "“" || new == "”"))
                    || (old == "'" && (new == "‘" || new == "’"))
                    || (wanted == "--" && (new == "—" || new == "–"))
                if !capitalized && !smartPunctuation {
                    guard word, !checkedSpelling,
                          let corrected = correction(NSRange(i..<next, in: expected)),
                          corrected.utf8.elementsEqual(found.utf8) else { return nil }
                    checkedSpelling = true
                }
                if next <= insertion.upperBound {
                    match.end += found.utf16.count - wanted.utf16.count
                } else if i < insertion.upperBound, !capitalized {
                    // A replacement that crosses the caret has no clear end.
                    return nil
                }
                match.substitutions.append((String(wanted), String(found)))
            }
            i = next
            j = actualNext
        }
        guard i == expected.endIndex, j == actual.endIndex, position == match.end else { return nil }
        return match
    }
}
