import TearPBTCore

/// Why a `tpbt1_` replay token couldn't be decoded (§7.4); `message` says how it's malformed.
public struct TokenDecodeError: Error, Sendable, Equatable, CustomStringConvertible {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var description: String { message }
}

/// Decoded tpbt1_ replay token (§7).
public struct DecodedToken: Sendable, Equatable, Hashable {
    public let version: UInt8
    public let seed: UInt64
    public let tape: PlainTape

    public init(version: UInt8 = 1, seed: UInt64, tape: PlainTape) {
        self.version = version
        self.seed = seed
        self.tape = tape
    }
}

/// The `tpbt1_` replay token for `seed` and `tape` (§7), encoded by tear-pbt-core.
/// Traps if the tape is invalid (an atom outside its width, spans out of order).
public func encodeToken(seed: UInt64, tape: PlainTape) -> String {
    var w = CoreWriter()
    w.u64(seed)
    w.spans(tape.spans)
    let words = Core.send(w.bytes, words: tape.words)
    do {
        try Core.check(tear_pbt_token_encode(words, UInt32(w.bytes.count)))
    } catch {
        preconditionFailure("encodeToken: \(error.message)")
    }
    return Core.receive().msg.str()
}

/// Same as `encodeToken(seed:tape:)`.
public func encodeToken(seed: UInt64, plainTape: PlainTape) -> String {
    encodeToken(seed: seed, tape: plainTape)
}

/// Decodes a `tpbt1_` replay token (§7.4).
public func decodeToken(_ token: String) throws(TokenDecodeError) -> DecodedToken {
    guard token.hasPrefix("tpbt1_") else {
        throw TokenDecodeError("missing tpbt1_ prefix")
    }
    var w = CoreWriter()
    w.str(token)
    Core.send(w.bytes)
    let status: UInt32
    do {
        status = try Core.check(tear_pbt_token_decode(UInt32(w.bytes.count)))
    } catch {
        throw TokenDecodeError(error.message)
    }
    let (words, msg) = Core.receive()
    if status != 0 {
        throw TokenDecodeError(msg.str())
    }
    let version = msg.u8()
    let seed = msg.u64()
    return DecodedToken(version: version, seed: seed, tape: PlainTape(words: words, spans: msg.spans()))
}
