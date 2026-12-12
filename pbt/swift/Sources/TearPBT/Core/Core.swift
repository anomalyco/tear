import TearPBTCore

/// tear-pbt-core's C ABI (`crates/tear-pbt-ffi`): the same calls and messages `@tear/pbt`
/// uses through WebAssembly. A call's input goes into the calling thread's scratch area and its
/// output comes back in that thread's output area, so each call and the reads of its output
/// happen together; handles (runs, shrink sessions, archives) work from any thread.
/// See `docs/architecture/pbt-bindings.md`.
enum Core {
    /// The ABI version this wrapper speaks.
    static let abiVersion: UInt32 = 2
    static let error: UInt32 = UInt32.max

    /// Fails loudly if the linked library speaks another ABI (a stale `Artifacts` build).
    static let checked: Void = {
        let have = tear_pbt_abi_version()
        precondition(
            have == abiVersion,
            "TearPBT: the linked tear-pbt-core speaks ABI \(have), this wrapper speaks \(abiVersion): rebuild pbt/swift/Artifacts with pbt/swift/scripts/build-core.ts"
        )
    }()

    /// Puts a call's input in the scratch area: `words` (atoms as value, width, shrink-toward
    /// triples), then `msg`. Returns the word count, for the call.
    @discardableResult
    static func send(_ msg: [UInt8], words: [UInt64] = []) -> UInt32 {
        _ = checked
        let bytes = words.count * 8 + msg.count
        guard let ptr = tear_pbt_scratch(UInt32(bytes)) else {
            preconditionFailure("TearPBT: input of \(bytes) bytes is too large for tear-pbt-core")
        }
        words.withUnsafeBytes { w in
            if !w.isEmpty { UnsafeMutableRawPointer(ptr).copyMemory(from: w.baseAddress!, byteCount: w.count) }
        }
        msg.withUnsafeBytes { m in
            if !m.isEmpty { UnsafeMutableRawPointer(ptr + words.count * 8).copyMemory(from: m.baseAddress!, byteCount: m.count) }
        }
        return UInt32(words.count)
    }

    /// The last call's output: its words and a reader over its message.
    static func receive() -> (words: [UInt64], msg: CoreReader) {
        let raw = UnsafeRawPointer(tear_pbt_out_ptr()!)
        let header = raw.loadUnaligned(as: UInt64.self)
        let count = Int(header & 0xFFFF_FFFF)
        let len = Int(header >> 32)
        let words = Array(UnsafeBufferPointer(start: (raw + 8).assumingMemoryBound(to: UInt64.self), count: count))
        let msg = Array(UnsafeRawBufferPointer(start: raw + 8 + count * 8, count: len))
        return (words, CoreReader(msg))
    }

    /// Just the last call's output words (for the PRNG stream).
    static func receiveWords() -> [UInt64] {
        let raw = UnsafeRawPointer(tear_pbt_out_ptr()!)
        let count = Int(raw.loadUnaligned(as: UInt64.self) & 0xFFFF_FFFF)
        return Array(UnsafeBufferPointer(start: (raw + 8).assumingMemoryBound(to: UInt64.self), count: count))
    }

    /// Throws the call's error if `status` says it failed.
    @discardableResult
    static func check(_ status: UInt32) throws(CoreError) -> UInt32 {
        if status == error { throw CoreError(message: receive().msg.str()) }
        return status
    }

    /// Throws the call's error if `handle` is 0. A 0 handle from a core that wrote no reason
    /// (no call has written this thread's output) carries an empty message, so the wrappers never
    /// read an area that was never written.
    static func handle(_ h: UInt32) throws(CoreError) -> UInt32 {
        if h == 0 { throw CoreError(message: lastMessage()) }
        return h
    }

    /// The last call's message, or "" when no call has written one on this thread.
    static func lastMessage() -> String {
        guard let ptr = tear_pbt_out_ptr() else { return "" }
        let header = UnsafeRawPointer(ptr).loadUnaligned(as: UInt64.self)
        return header == 0 ? "" : receive().msg.str()
    }
}

/// A call into tear-pbt-core that failed on its input; `message` says why.
public struct CoreError: Error, Sendable, Equatable, CustomStringConvertible {
    public let message: String
    public var description: String { message }
}

/// The little-endian message codec shared with `crates/tear-pbt-ffi/src/codec.rs`.
struct CoreWriter {
    var bytes: [UInt8] = []

    mutating func u8(_ v: UInt8) { bytes.append(v) }
    mutating func bool(_ v: Bool) { bytes.append(v ? 1 : 0) }
    mutating func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { bytes.append(contentsOf: $0) } }
    mutating func count(_ n: Int) { u32(UInt32(n)) }
    mutating func u64(_ v: UInt64) { withUnsafeBytes(of: v.littleEndian) { bytes.append(contentsOf: $0) } }
    mutating func f64(_ v: Double) { u64(v.bitPattern) }
    mutating func str(_ s: String) {
        count(s.utf8.count)
        bytes.append(contentsOf: s.utf8)
    }
    mutating func optStr(_ s: String?) {
        bool(s != nil)
        if let s { str(s) }
    }
    mutating func optU64(_ v: UInt64?) {
        bool(v != nil)
        if let v { u64(v) }
    }
    mutating func origin(_ o: FailureOrigin) {
        str(o.property)
        str(o.operatorPath)
        str(o.verdict)
    }
    mutating func spans(_ spans: [Span]) {
        count(spans.count)
        for s in spans {
            u8(s.kind.rawValue)
            u32(s.start)
            u32(s.end)
        }
    }
}

/// Reads a message the core wrote (trusted: the core checks what it writes).
final class CoreReader {
    private let bytes: [UInt8]
    private var pos = 0

    init(_ bytes: [UInt8]) { self.bytes = bytes }

    private func take(_ n: Int) -> ArraySlice<UInt8> {
        precondition(pos + n <= bytes.count, "tear-pbt-core message ends too soon")
        defer { pos += n }
        return bytes[pos..<(pos + n)]
    }

    private func le<T: FixedWidthInteger>(_: T.Type) -> T {
        let n = MemoryLayout<T>.size
        precondition(pos + n <= bytes.count, "tear-pbt-core message ends too soon")
        defer { pos += n }
        return bytes.withUnsafeBytes { T(littleEndian: $0.loadUnaligned(fromByteOffset: pos, as: T.self)) }
    }

    func u8() -> UInt8 { take(1).first! }
    func bool() -> Bool { u8() != 0 }
    func u32() -> UInt32 { le(UInt32.self) }
    func count() -> Int { Int(u32()) }
    func u64() -> UInt64 { le(UInt64.self) }
    func f64() -> Double { Double(bitPattern: u64()) }
    func str() -> String { String(decoding: take(count()), as: UTF8.self) }
    /// Binary bytes written by the core as a count and that many bytes.
    func raw() -> [UInt8] { Array(take(count())) }
    func optStr() -> String? { bool() ? str() : nil }
    func optU32() -> UInt32? { bool() ? u32() : nil }
    func origin() -> FailureOrigin {
        let property = str()
        let op = str()
        return FailureOrigin(property: property, operatorPath: op, verdict: str())
    }
    func spans() -> [Span] {
        (0..<count()).map { _ in
            let kind = SpanKind(rawValue: u8()) ?? .custom
            let start = u32()
            return Span(kind: kind, start: start, end: u32())
        }
    }
    /// Atoms written inline (`u32` count, then value, width, shrink-toward), then spans.
    func inlineTape() -> PlainTape {
        let atoms = (0..<count()).map { _ in
            let v = u64()
            let w = u64()
            return ChoiceAtom(value: v, width: w, shrinkToward: u64())
        }
        return PlainTape(atoms: atoms, spans: spans())
    }
}

extension PlainTape {
    /// The atoms as value, width, shrink-toward word triples, as the core reads them.
    var words: [UInt64] {
        var out: [UInt64] = []
        out.reserveCapacity(atoms.count * 3)
        for a in atoms { out.append(a.value); out.append(a.width); out.append(a.shrinkToward) }
        return out
    }

    init(words: [UInt64], spans: [Span] = []) {
        var atoms: [ChoiceAtom] = []
        atoms.reserveCapacity(words.count / 3)
        var i = 0
        while i + 2 < words.count {
            atoms.append(ChoiceAtom(value: words[i], width: words[i + 1], shrinkToward: words[i + 2]))
            i += 3
        }
        self.init(atoms: atoms, spans: spans)
    }
}
