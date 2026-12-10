import { SpanKind } from "../engine/atom.ts";
import { ChoiceSource, FilterRejectedError } from "../engine/source.ts";

export type DrawFn<T> = (source: ChoiceSource) => T;

export class Gen<T> {
  public readonly draw: DrawFn<T>;

  constructor(draw: DrawFn<T>) {
    this.draw = draw;
  }

  /**
   * Pure value transformation; adds zero atoms and zero spans (§4.7.5).
   */
  map<U>(fn: (value: T) => U): Gen<U> {
    return new Gen<U>((source) => fn(this.draw(source)));
  }

  /**
   * Rejection filter up to maxTries (default 16), wrapping each attempt in SpanKind.Alt (§4.7.6).
   */
  filter(predicate: (value: T) => boolean, maxTries = 16): Gen<T> {
    if (!Number.isInteger(maxTries) || maxTries < 1) {
      throw new RangeError("filter maxTries must be a positive integer, got " + String(maxTries));
    }
    return new Gen<T>((source) => {
      for (let attempt = 0; attempt < maxTries; attempt++) {
        const mark = source.labels.length;
        const sp = source.beginSpan(SpanKind.Alt);
        let value: T;
        try {
          value = this.draw(source);
        } finally {
          source.endSpan(sp);
        }
        if (predicate(value)) {
          return value;
        }
        source.labels.length = mark;
      }
      throw new FilterRejectedError("filter predicate rejected all " + String(maxTries) + " attempts");
    });
  }

  /**
   * Switches the invisible 1-in-8 edge bias on or off for every draw inside this generator
   * (§4.1, §4.7 item 9). Edges are on by default; the innermost `edges` wins. Adds no atoms or spans.
   */
  edges(enabled: boolean): Gen<T> {
    return new Gen<T>((source) => {
      const prev = source.biasEnabled;
      source.biasEnabled = enabled && source.isExploring;
      try {
        return this.draw(source);
      } finally {
        source.biasEnabled = prev;
      }
    });
  }

  /**
   * Records `name` as a label each time this generator is drawn, exactly as `collect(name)` in the
   * property would (§4.7 item 10). Adds no atoms or spans.
   */
  label(name: string): Gen<T> {
    return new Gen<T>((source) => {
      const value = this.draw(source);
      source.labels.push(name);
      return value;
    });
  }

  /**
   * Dependent monadic bind, wrapped in SpanKind.Alt (§4.7.7).
   */
  flatMap<U>(fn: (value: T) => Gen<U>): Gen<U> {
    return new Gen<U>((source) => {
      const sp = source.beginSpan(SpanKind.Alt);
      try {
        const head = this.draw(source);
        const nextGen = fn(head);
        return nextGen.draw(source);
      } finally {
        source.endSpan(sp);
      }
    });
  }

  /**
   * Alias for flatMap (§4.7.7).
   */
  bind<U>(fn: (value: T) => Gen<U>): Gen<U> {
    return this.flatMap(fn);
  }
}
