/// Structural span categories on a PlainTape (§2.5).
public enum SpanKind: UInt8, Sendable, Equatable, Hashable {
    case arg = 0
    case collection = 1
    case elem = 2
    case alt = 3
    case custom = 4

    public var wireName: String {
        switch self {
        case .arg: return "arg"
        case .collection: return "collection"
        case .elem: return "elem"
        case .alt: return "alt"
        case .custom: return "custom"
        }
    }

    public init?(wireName: String) {
        switch wireName {
        case "arg": self = .arg
        case "collection": self = .collection
        case "elem": self = .elem
        case "alt": self = .alt
        case "custom": self = .custom
        default: return nil
        }
    }
}

/// Pre-order structural span over PlainTape.atoms[start ..< end] (§2.5).
public struct Span: Sendable, Equatable, Hashable {
    public let kind: SpanKind
    public let start: UInt32
    public let end: UInt32

    public init(kind: SpanKind, start: UInt32, end: UInt32) {
        self.kind = kind
        self.start = start
        self.end = end
    }
}

/// Flat choice tape with pre-order structural spans (§2.5).
public struct PlainTape: Sendable, Equatable, Hashable {
    public var atoms: [ChoiceAtom]
    public var spans: [Span]

    public init(atoms: [ChoiceAtom] = [], spans: [Span] = []) {
        self.atoms = atoms
        self.spans = spans
    }
}
