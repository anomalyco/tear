import Foundation

/// Composable generator drawing deterministic choices from a ChoiceSource (§4).
public struct Gen<Value>: Sendable {
    public let generate: @Sendable (ChoiceSource) throws -> Value

    public init(_ generate: @escaping @Sendable (ChoiceSource) throws -> Value) {
        self.generate = generate
    }

    /// Evaluates this generator as a top-level property argument wrapped in SpanKind.arg (§4.1).
    public func drawRoot(from source: ChoiceSource) throws -> Value {
        let sp = source.beginSpan(.arg)
        defer { source.endSpan(sp) }
        let value: Value
        do {
            value = try generate(source)
        } catch {
            // A draw can cross the span cap after its last atom, when no atom draw aborts.
            // Overflow wins over the error that ended the draw: a filter that exhausted its
            // tries after crossing the cap is too large, not merely rejected.
            if source.spansOverflowed {
                throw ChoiceError.dataTooLarge
            }
            throw error
        }
        if source.spansOverflowed {
            throw ChoiceError.dataTooLarge
        }
        return value
    }

    /// Evaluates this generator directly without adding an outer Arg span.
    public func draw(from source: ChoiceSource) throws -> Value {
        try generate(source)
    }

    /// Constant generator consuming zero atoms and emitting zero spans (§4.7).
    public static func constant(_ value: Value) -> Gen<Value> where Value: Sendable {
        Gen { _ in value }
    }

    /// Functor map: transforms generated values without adding atoms or spans (§4.7).
    public func map<NewValue>(_ transform: @escaping @Sendable (Value) -> NewValue) -> Gen<NewValue> {
        let base = self.generate
        return Gen<NewValue> { src in
            try transform(base(src))
        }
    }

    /// Rejection filter with bounded retries wrapped in SpanKind.alt (§4.7).
    public func filter(
        maxTries: Int = 16,
        _ predicate: @escaping @Sendable (Value) -> Bool
    ) -> Gen<Value> {
        precondition(maxTries >= 1, "filter maxTries must be >= 1")
        let base = self.generate
        return Gen<Value> { src in
            for _ in 0..<maxTries {
                let mark = src.labels.count
                let sp = src.beginSpan(.alt)
                // The crossing span is recorded but beginSpan cannot fail, so stop retrying
                // here: zero-atom generators would otherwise keep opening spans past the cap.
                if src.spansOverflowed {
                    src.endSpan(sp)
                    throw ChoiceError.dataTooLarge
                }
                let val: Value
                do {
                    val = try base(src)
                } catch {
                    src.endSpan(sp)
                    if src.spansOverflowed {
                        throw ChoiceError.dataTooLarge
                    }
                    throw error
                }
                src.endSpan(sp)
                if src.spansOverflowed {
                    throw ChoiceError.dataTooLarge
                }
                if predicate(val) {
                    return val
                }
                src.labels.removeSubrange(mark...)
            }
            throw ChoiceError.filterRejected("filter exhausted \(maxTries) attempts")
        }
    }

    /// Switches the 1-in-8 edge bias on or off for every draw inside this generator (§4.1, §4.7
    /// item 9). Edges are on by default; the innermost `edges` wins. Adds no atoms or spans.
    public func edges(_ enabled: Bool) -> Gen<Value> {
        let base = self.generate
        return Gen<Value> { src in
            let prev = src.biasEnabled
            src.biasEnabled = enabled && src.isExploring
            defer { src.biasEnabled = prev }
            return try base(src)
        }
    }

    /// Switches edge bias on or off for every draw inside `gen` (§4.7 item 9); same as `gen.edges(enabled)`.
    public static func edges(_ gen: Gen<Value>, _ enabled: Bool) -> Gen<Value> {
        gen.edges(enabled)
    }

    /// Records `name` as a label each time this generator is drawn, exactly as `cx.collect(name)`
    /// in the property would (§4.7 item 10). Adds no atoms or spans.
    public func label(_ name: String) -> Gen<Value> {
        let base = self.generate
        return Gen<Value> { src in
            let val = try base(src)
            src.labels.append(name)
            return val
        }
    }

    /// Records `name` as a label each time `gen` is drawn (§4.7 item 10); same as `gen.label(name)`.
    public static func label(_ name: String, _ gen: Gen<Value>) -> Gen<Value> {
        gen.label(name)
    }

    /// Dependent bind wrapped in SpanKind.alt (§4.7).
    public func flatMap<NewValue>(
        _ transform: @escaping @Sendable (Value) -> Gen<NewValue>
    ) -> Gen<NewValue> {
        let base = self.generate
        return Gen<NewValue> { src in
            let sp = src.beginSpan(.alt)
            defer { src.endSpan(sp) }
            let a = try base(src)
            let nextGen = transform(a)
            return try nextGen.generate(src)
        }
    }

    /// Uniform branch choice wrapped in SpanKind.alt; branch 0 is simplest (§4.7).
    public static func oneOf(_ branches: [Gen<Value>]) -> Gen<Value> {
        precondition(!branches.isEmpty, "Gen.oneOf requires at least one branch")
        return Gen<Value> { src in
            let sp = src.beginSpan(.alt)
            defer { src.endSpan(sp) }
            let idx = Int(try src.drawAtom(width: UInt64(branches.count), shrinkToward: 0))
            return try branches[idx].generate(src)
        }
    }

    /// Picks one of a fixed list of values, shrinking toward the first (§4.7): the same choices as
    /// `oneOf` over `constant`s.
    public static func constantFrom(_ values: [Value]) -> Gen<Value> where Value: Sendable {
        precondition(!values.isEmpty, "Gen.constantFrom requires at least one value")
        return Gen<Value> { src in
            let sp = src.beginSpan(.alt)
            defer { src.endSpan(sp) }
            let idx = Int(try src.drawAtom(width: UInt64(values.count), shrinkToward: 0))
            return values[idx]
        }
    }

    /// Variadic form of `constantFrom(_:)`: `Gen.constantFrom("add", "delete", "update")`.
    public static func constantFrom(_ first: Value, _ rest: Value...) -> Gen<Value> where Value: Sendable {
        constantFrom([first] + rest)
    }

    /// Weighted branch choice recording only the branch index so shrinking is O(log n) (§4.7).
    public static func frequency(_ branches: [(weight: UInt32, gen: Gen<Value>)]) -> Gen<Value> {
        precondition(!branches.isEmpty, "Gen.frequency requires at least one branch")
        let weights = branches.map(\.weight)
        precondition(weights.allSatisfy { $0 >= 1 }, "Gen.frequency weights must be >= 1")
        return Gen<Value> { src in
            let sp = src.beginSpan(.alt)
            defer { src.endSpan(sp) }
            let n = UInt64(branches.count)
            let idx: Int
            if src.isExploring {
                let picked = src.rng!.weightedIndex(weights)
                try src.recordExploredAtom(value: UInt64(picked), width: n, shrinkToward: 0)
                idx = picked
            } else {
                idx = Int(try src.drawAtom(width: n, shrinkToward: 0))
            }
            return try branches[idx].gen.generate(src)
        }
    }

    /// Draws `nil` once in five and a value from `inner` the other four times, shrinking to
    /// `nil` (§4.7 analogue). One two-way Alt over the empty constant then `inner`, weighted 1 : 4:
    /// the same spans, atoms and branch order as Rust's `gen::option` and TypeScript's `gen.option`,
    /// so one tape draws the same value in all three hosts.
    public static func option<Wrapped>(_ inner: Gen<Wrapped>) -> Gen<Wrapped?> where Value == Wrapped? {
        frequency([
            (weight: 1, gen: Gen<Value> { _ in nil }),
            (weight: 4, gen: inner.map { Optional($0) }),
        ])
    }

    /// Convenience overload accepting Int weights >= 1.
    public static func frequency(_ branches: [(Int, Gen<Value>)]) -> Gen<Value> {
        frequency(branches.map { (w, g) in
            precondition(w >= 1 && w <= Int(UInt32.max), "Gen.frequency weight out of range")
            return (weight: UInt32(w), gen: g)
        })
    }

    /// Bounded recursive generator shrinking recursive branches (1) to base leaves (0) (§4.7).
    public static func recursive(
        maxDepth: Int = 5,
        base: Gen<Value>,
        extend: @escaping @Sendable (Gen<Value>) -> Gen<Value>
    ) -> Gen<Value> {
        @Sendable func atDepth(_ d: Int) -> Gen<Value> {
            if d >= maxDepth {
                return base
            }
            return Gen<Value> { src in
                let sub = Gen<Value> { innerSrc in
                    try atDepth(d + 1).generate(innerSrc)
                }
                let combined = Gen.frequency([(3, base), (1, extend(sub))])
                return try combined.generate(src)
            }
        }
        return atDepth(0)
    }

    /// Composite struct/record builder wrapped in SpanKind.custom (§4.7).
    public static func record(_ build: @escaping @Sendable (RecordDraw) throws -> Value) -> Gen<Value> {
        Gen<Value> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            return try build(RecordDraw(source: src))
        }
    }

    /// 2-tuple combinator wrapped in SpanKind.custom (§4.7).
    public static func tuple<A, B>(_ g0: Gen<A>, _ g1: Gen<B>) -> Gen<(A, B)> where Value == (A, B) {
        Gen<(A, B)> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            let a = try g0.generate(src)
            let b = try g1.generate(src)
            return (a, b)
        }
    }

    /// 3-tuple combinator wrapped in SpanKind.custom (§4.7).
    public static func tuple<A, B, C>(
        _ g0: Gen<A>,
        _ g1: Gen<B>,
        _ g2: Gen<C>
    ) -> Gen<(A, B, C)> where Value == (A, B, C) {
        Gen<(A, B, C)> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            let a = try g0.generate(src)
            let b = try g1.generate(src)
            let c = try g2.generate(src)
            return (a, b, c)
        }
    }

    /// 4-tuple combinator wrapped in SpanKind.custom (§4.7).
    public static func tuple<A, B, C, D>(
        _ g0: Gen<A>,
        _ g1: Gen<B>,
        _ g2: Gen<C>,
        _ g3: Gen<D>
    ) -> Gen<(A, B, C, D)> where Value == (A, B, C, D) {
        Gen<(A, B, C, D)> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            return (try g0.generate(src), try g1.generate(src), try g2.generate(src), try g3.generate(src))
        }
    }

    /// 5-tuple combinator wrapped in SpanKind.custom (§4.7).
    public static func tuple<A, B, C, D, E>(
        _ g0: Gen<A>,
        _ g1: Gen<B>,
        _ g2: Gen<C>,
        _ g3: Gen<D>,
        _ g4: Gen<E>
    ) -> Gen<(A, B, C, D, E)> where Value == (A, B, C, D, E) {
        Gen<(A, B, C, D, E)> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            return (
                try g0.generate(src), try g1.generate(src), try g2.generate(src),
                try g3.generate(src), try g4.generate(src)
            )
        }
    }

    /// 6-tuple combinator wrapped in SpanKind.custom (§4.7).
    public static func tuple<A, B, C, D, E, F>(
        _ g0: Gen<A>,
        _ g1: Gen<B>,
        _ g2: Gen<C>,
        _ g3: Gen<D>,
        _ g4: Gen<E>,
        _ g5: Gen<F>
    ) -> Gen<(A, B, C, D, E, F)> where Value == (A, B, C, D, E, F) {
        Gen<(A, B, C, D, E, F)> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            return (
                try g0.generate(src), try g1.generate(src), try g2.generate(src),
                try g3.generate(src), try g4.generate(src), try g5.generate(src)
            )
        }
    }

    /// 7-tuple combinator wrapped in SpanKind.custom (§4.7).
    public static func tuple<A, B, C, D, E, F, G>(
        _ g0: Gen<A>,
        _ g1: Gen<B>,
        _ g2: Gen<C>,
        _ g3: Gen<D>,
        _ g4: Gen<E>,
        _ g5: Gen<F>,
        _ g6: Gen<G>
    ) -> Gen<(A, B, C, D, E, F, G)> where Value == (A, B, C, D, E, F, G) {
        Gen<(A, B, C, D, E, F, G)> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            return (
                try g0.generate(src), try g1.generate(src), try g2.generate(src),
                try g3.generate(src), try g4.generate(src), try g5.generate(src),
                try g6.generate(src)
            )
        }
    }

    /// 8-tuple combinator wrapped in SpanKind.custom (§4.7).
    public static func tuple<A, B, C, D, E, F, G, H>(
        _ g0: Gen<A>,
        _ g1: Gen<B>,
        _ g2: Gen<C>,
        _ g3: Gen<D>,
        _ g4: Gen<E>,
        _ g5: Gen<F>,
        _ g6: Gen<G>,
        _ g7: Gen<H>
    ) -> Gen<(A, B, C, D, E, F, G, H)> where Value == (A, B, C, D, E, F, G, H) {
        Gen<(A, B, C, D, E, F, G, H)> { src in
            let sp = src.beginSpan(.custom)
            defer { src.endSpan(sp) }
            return (
                try g0.generate(src), try g1.generate(src), try g2.generate(src),
                try g3.generate(src), try g4.generate(src), try g5.generate(src),
                try g6.generate(src), try g7.generate(src)
            )
        }
    }
}

/// Field drawing helper passed to Gen.record closures (§4.7).
public struct RecordDraw {
    internal let source: ChoiceSource

    public func draw<Field>(_ gen: Gen<Field>) throws -> Field {
        try gen.generate(source)
    }
}

/// Types providing a default canonical generator (API.md §1).
public protocol Arbitrary: Sendable {
    static var arbitrary: Gen<Self> { get }
}
