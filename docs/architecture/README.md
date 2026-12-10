# Architecture

Internal architecture notes: how tear works today, and the record of how it got here. User-facing detail lives in [the book](../../web/book/src/content/docs/); these pages link to it rather than repeating it.

## Current

- **[overview.md](overview.md):** tear's internal architecture as it is on `dev`: the crates and packages and how they depend on each other, the test engine and its single-host and system trials, the host and driver protocols (version 4), the runner, the CLI and the viewer, the property-testing libraries and their shared spec, the book, and where state and artifacts live. Start here before changing the code.
- **[pbt-bindings.md](pbt-bindings.md):** how the property-testing engine is compiled into `@tear/pbt`'s WebAssembly module and `TearPBT`'s static libraries.
- **The property-testing spec** (normative for all three languages): [pbt/spec/SPEC.md](../../pbt/spec/SPEC.md), with its decisions in [pbt/spec/DECISIONS.md](../../pbt/spec/DECISIONS.md).

