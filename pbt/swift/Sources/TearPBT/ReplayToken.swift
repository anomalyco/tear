import TearPBTCore

/// Why a replay token couldn't be decoded (§7.4); `message` says how it's malformed.
public struct TokenDecodeError: Error, Sendable, Equatable, CustomStringConvertible {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var description: String { message }
}

/// Why `encodeToken` refused its input; `message` says what's wrong.
public struct TokenEncodeError: Error, Sendable, Equatable, CustomStringConvertible {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var description: String { message }
}

/// The property a token belongs to (§7.1.1).
public struct TokenIdentity: Sendable, Equatable, Hashable {
    /// The 16-byte identity hash, lowercase hex.
    public let id: String
    public let name: String
    public let file: String?

    public init(id: String, name: String, file: String?) {
        self.id = id
        self.name = name
        self.file = file
    }
}

/// Where a token's identity comes from when encoding one for a property.
public struct PropertyIdentity: Sendable, Equatable, Hashable {
    public let name: String
    public let file: String?

    public init(name: String, file: String? = nil) {
        self.name = name
        self.file = file
    }
}

/// Decoded replay token (§7.1), tpbt2_ or tpbt1_.
public struct DecodedToken: Sendable, Equatable, Hashable {
    public let version: UInt8
    public let seed: UInt64
    public let tape: PlainTape
    public let identity: TokenIdentity?
    /// The token re-encoded from this value, preserving a v1 frame (conformance uses it).
    public let reencoded: String

    public init(version: UInt8 = 2, seed: UInt64, tape: PlainTape, identity: TokenIdentity? = nil, reencoded: String = "") {
        self.version = version
        self.seed = seed
        self.tape = tape
        self.identity = identity
        self.reencoded = reencoded
    }
}

/// The tpbt2_ replay token for `seed` and `tape` (§7), encoded by tear-pbt-core. Pass
/// `identity` from a property run so a replay can check the token belongs to it. An empty
/// identity name is rejected: the core treats it as no identity, which would silently drop the
/// binding. Throws if the tape is invalid (an atom outside its width, spans out of order).
public func encodeToken(
    seed: UInt64,
    tape: PlainTape,
    identity: PropertyIdentity? = nil
) throws(TokenEncodeError) -> String {
    if let identity, identity.name.isEmpty {
        throw TokenEncodeError(
            "encodeToken identity.name must not be empty; omit identity to encode an identity-less token"
        )
    }
    var w = CoreWriter()
    w.u64(seed)
    w.str(identity?.name ?? "")
    w.optStr(identity?.file)
    w.spans(tape.spans)
    let words = Core.send(w.bytes, words: tape.words)
    do {
        try Core.check(tear_pbt_token_encode(words, UInt32(w.bytes.count)))
    } catch {
        throw TokenEncodeError(error.message)
    }
    return Core.receive().msg.str()
}

/// Same as `encodeToken(seed:tape:identity:)`.
public func encodeToken(
    seed: UInt64,
    plainTape: PlainTape,
    identity: PropertyIdentity? = nil
) throws(TokenEncodeError) -> String {
    try encodeToken(seed: seed, tape: plainTape, identity: identity)
}

/// Decodes a tpbt2_ or tpbt1_ replay token (§7.4).
public func decodeToken(_ token: String) throws(TokenDecodeError) -> DecodedToken {
    guard token.hasPrefix("tpbt2_") || token.hasPrefix("tpbt1_") else {
        throw TokenDecodeError("missing tpbt2_ or tpbt1_ prefix")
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
    let identity: TokenIdentity? = msg.bool()
        ? TokenIdentity(
            id: msg.raw().map { String(format: "%02x", $0) }.joined(),
            name: msg.str(),
            file: msg.optStr()
        )
        : nil
    let tape = PlainTape(words: words, spans: msg.spans())
    return DecodedToken(version: version, seed: seed, tape: tape, identity: identity, reencoded: msg.str())
}

/// Re-encodes a decoded token, keeping its frame version and identity (§13.3).
public func reencodeToken(_ dec: DecodedToken) -> String {
    dec.reencoded
}