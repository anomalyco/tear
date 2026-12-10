/// Normative character set identifiers for Gen.string (§4.5).
public enum StringCharset: String, Sendable, Equatable, Hashable, CaseIterable {
    case alphanumeric = "alphanumeric"
    case asciiPrintable = "ascii_printable"
    case ascii = "ascii"
    case unicode = "unicode"
}

/// Contiguous Unicode scalar interval in simplicity rank order (§4.5).
public struct CharSegment: Sendable, Equatable {
    public let label: String
    public let start: UInt32
    public let end: UInt32
    public let rankOffset: UInt64
    public let count: UInt64
}

/// Simplicity-ordered Unicode scalar table matching pbt/spec/data/char_table.json (§4.5).
public enum CharTable {
    public static let totalUnicodeScalars: UInt64 = 0x110000 - 0x800 // 1,112,064

    public static let edgeCodepoints: [UInt32] = [
        0x0000,   // NUL
        0x000A,   // LF
        0x0020,   // SPACE
        0x0022,   // '"'
        0x0025,   // '%'
        0x0027,   // '\''
        0x005C,   // '\\'
        0x007F,   // DEL
        0x00E9,   // 'é'
        0x0301,   // COMBINING ACUTE ACCENT
        0x200B,   // ZERO WIDTH SPACE
        0x202E,   // RIGHT-TO-LEFT OVERRIDE
        0xD7FF,   // Highest scalar below surrogates
        0xE000,   // Lowest scalar above surrogates
        0xFEFF,   // BOM
        0xFFFD,   // REPLACEMENT CHARACTER
        0xFFFF,   // BMP noncharacter edge
        0x10000,  // Lowest SMP scalar
        0x1F642,  // SLIGHTLY SMILING FACE
        0x10FFFF, // Highest Unicode scalar
    ]

    private static let priorityRanges: [(UInt32, UInt32, String)] = [
        (0x0061, 0x007A, "ascii_lower"),
        (0x0041, 0x005A, "ascii_upper"),
        (0x0030, 0x0039, "ascii_digit"),
        (0x0020, 0x0020, "space"),
        (0x0021, 0x002F, "ascii_punct_1"),
        (0x003A, 0x0040, "ascii_punct_2"),
        (0x005B, 0x0060, "ascii_punct_3"),
        (0x007B, 0x007E, "ascii_punct_4"),
        (0x000A, 0x000A, "lf"),
        (0x000D, 0x000D, "cr"),
        (0x0009, 0x0009, "tab"),
        (0x0000, 0x0000, "nul"),
        (0x0001, 0x0008, "ascii_ctrl_1"),
        (0x000B, 0x000C, "ascii_ctrl_2"),
        (0x000E, 0x001F, "ascii_ctrl_3"),
        (0x007F, 0x007F, "del"),
        (0x00A0, 0x00FF, "latin1_supplement"),
        (0x0080, 0x009F, "c1_controls"),
        (0x0300, 0x036F, "combining_diacriticals"),
        (0x200B, 0x200F, "zero_width_and_bidi_marks"),
        (0x202A, 0x202E, "bidi_embeddings_overrides"),
        (0xFEFF, 0xFEFF, "bom"),
        (0xD7FB, 0xD7FF, "bmp_pre_surrogate_edge"),
        (0xE000, 0xE004, "private_use_start_edge"),
        (0xFFFD, 0xFFFF, "specials_and_nonchars"),
        (0x10000, 0x10004, "astral_start_edge"),
        (0x1F600, 0x1F64F, "emoticons"),
        (0x10FFFB, 0x10FFFF, "max_scalar_edge"),
    ]

    private struct CharsetEntry: Sendable {
        let total: UInt64
        let segments: [CharSegment]
        let edgeRanks: [UInt64]
    }

    private static func buildUnicodeSegments() -> [CharSegment] {
        var free: [(UInt32, UInt32)] = [(0x0000, 0xD7FF), (0xE000, 0x10FFFF)]
        for (lo, hi, _) in priorityRanges {
            var nextFree: [(UInt32, UInt32)] = []
            for (a, b) in free {
                if hi < a || lo > b {
                    nextFree.append((a, b))
                } else {
                    if a < lo {
                        nextFree.append((a, lo - 1))
                    }
                    if hi < b {
                        nextFree.append((hi + 1, b))
                    }
                }
            }
            free = nextFree
        }
        var ordered = priorityRanges
        for (idx, (a, b)) in free.enumerated() {
            ordered.append((a, b, "unicode_rest_\(idx)"))
        }
        var segments: [CharSegment] = []
        segments.reserveCapacity(ordered.count)
        var offset: UInt64 = 0
        for (lo, hi, label) in ordered {
            let cnt = UInt64(hi - lo + 1)
            segments.append(CharSegment(label: label, start: lo, end: hi, rankOffset: offset, count: cnt))
            offset += cnt
        }
        return segments
    }

    private static func buildEntry(from uni: [CharSegment], prefixCount: Int) -> CharsetEntry {
        var segs: [CharSegment] = []
        segs.reserveCapacity(prefixCount)
        var offset: UInt64 = 0
        for s in uni.prefix(prefixCount) {
            segs.append(CharSegment(label: s.label, start: s.start, end: s.end, rankOffset: offset, count: s.count))
            offset += s.count
        }
        var edges: [UInt64] = []
        for cp in edgeCodepoints {
            if let r = findRank(in: segs, codepoint: cp) {
                edges.append(r)
            }
        }
        return CharsetEntry(total: offset, segments: segs, edgeRanks: edges)
    }

    private static func findRank(in segments: [CharSegment], codepoint: UInt32) -> UInt64? {
        for s in segments {
            if s.start <= codepoint && codepoint <= s.end {
                return s.rankOffset + UInt64(codepoint - s.start)
            }
        }
        return nil
    }

    private static let unicodeEntry: CharsetEntry = {
        let uni = buildUnicodeSegments()
        return buildEntry(from: uni, prefixCount: uni.count)
    }()

    private static let alphanumericEntry: CharsetEntry = buildEntry(from: unicodeEntry.segments, prefixCount: 3)
    private static let asciiPrintableEntry: CharsetEntry = buildEntry(from: unicodeEntry.segments, prefixCount: 8)
    private static let asciiEntry: CharsetEntry = buildEntry(from: unicodeEntry.segments, prefixCount: 16)

    private static func entry(for charset: StringCharset) -> CharsetEntry {
        switch charset {
        case .alphanumeric: return alphanumericEntry
        case .asciiPrintable: return asciiPrintableEntry
        case .ascii: return asciiEntry
        case .unicode: return unicodeEntry
        }
    }

    public static func size(of charset: StringCharset) -> UInt64 {
        entry(for: charset).total
    }

    public static func segments(of charset: StringCharset) -> [CharSegment] {
        entry(for: charset).segments
    }

    public static func edgeRanks(of charset: StringCharset) -> [UInt64] {
        entry(for: charset).edgeRanks
    }

    /// Maps simplicity rank in 0 ..< size(of: charset) to its Unicode.Scalar via binary search.
    public static func rankToScalar(charset: StringCharset, rank: UInt64) -> Unicode.Scalar {
        let e = entry(for: charset)
        precondition(rank < e.total, "rank \(rank) out of bounds for \(charset)")
        let segs = e.segments
        var lo = 0
        var hi = segs.count
        while lo < hi {
            let mid = lo + (hi - lo) / 2
            if segs[mid].rankOffset <= rank {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        let seg = segs[lo - 1]
        let cp = seg.start + UInt32(rank - seg.rankOffset)
        return Unicode.Scalar(cp)!
    }

    public static func scalarToRank(charset: StringCharset, scalar: Unicode.Scalar) -> UInt64? {
        findRank(in: entry(for: charset).segments, codepoint: scalar.value)
    }
}
