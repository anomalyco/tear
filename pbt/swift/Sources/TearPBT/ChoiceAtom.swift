/// Primitive choice decision recorded on a tape (§2.4).
public struct ChoiceAtom: Sendable, Equatable, Hashable {
    public let value: UInt64
    /// Domain cardinality; 0 denotes 2^64, otherwise 1...UInt64.max.
    public let width: UInt64
    public let shrinkToward: UInt64

    public init(value: UInt64, width: UInt64, shrinkToward: UInt64 = 0) {
        if width >= 1 {
            precondition(value < width, "ChoiceAtom value \(value) out of width \(width)")
            precondition(shrinkToward < width, "ChoiceAtom shrinkToward \(shrinkToward) out of width \(width)")
        }
        self.value = value
        self.width = width
        self.shrinkToward = shrinkToward
    }

    /// Validated initializer returning nil when value or shrinkToward >= width (for width >= 1).
    public init?(validatingValue value: UInt64, width: UInt64, shrinkToward: UInt64) {
        if width >= 1 && (value >= width || shrinkToward >= width) {
            return nil
        }
        self.value = value
        self.width = width
        self.shrinkToward = shrinkToward
    }
}
