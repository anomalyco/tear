# tear-host-kotlin

Kotlin/JVM helper for tear's JSON-lines **host protocol v4**, the Kotlin sibling of
`hosts/swift` and `crates/tear-host`. A Kotlin product (JVM, Robolectric or an Android
instrumentation test) implements `TearHostApp` / `TearTest`, and `tear test` drives it over the
channel it hands the process.

The module is deliberately small and strict: **the only runtime dependency is `kotlin-stdlib`**.
JSON, the wire codec, the scheduler and the transports are hand-rolled so the artifact is safe on
Android (no reflection, no `kotlin-reflect`, no serialization library) and byte-compatible with the
Rust and Swift implementations.

## Layout

```
hosts/kotlin/
  gradlew, gradlew.bat              Gradle 9.8.2 wrapper (bin distribution, cached)
  gradle/libs.versions.toml         Kotlin 2.4.21, AGP 9.4.1, JUnit 4.13.2, Compose BOM, AndroidX runner
  settings.gradle.kts               :tear-host, plus :tear-host-android when an Android SDK exists
  build.gradle.kts                  resolves the Kotlin plugin for the whole build
  gradle.properties                 caching, parallel builds, no JDK auto-download
  tear-host/                        the pure Kotlin/JVM 17 library
    src/main/kotlin/dev/tear/host/json/   strict JSON model, parser, writer, builders
    src/main/kotlin/dev/tear/host/record/ a host's recording: frames, frames.jsonl, artifacts.json
```

## Build

```sh
cd tear/hosts/kotlin
./gradlew :tear-host:build          # compile, test, jar + sources jar
./gradlew :tear-host:test           # JUnit 4 tests only
./gradlew :tear-host:check --offline
```

Java 17 or newer is enough; no toolchain is requested, so Gradle's own JDK compiles JVM 17
bytecode. The wrapper is generated from the distribution already cached on this machine:

```sh
~/.gradle/wrapper/dists/gradle-9.8.2-bin/*/gradle-9.8.2/bin/gradle \
  --project-dir tear/hosts/kotlin wrapper --gradle-version 9.8.2 --distribution-type bin \
  --gradle-distribution-sha256-sum 21bd5da2de49b642904077f38c0efdc7778e92b3ed0889392dca61b97e389607
```

Passing `--gradle-distribution-sha256-sum` keeps the published checksum in `distributionSha256Sum`.
`gradle wrapper` does not emit the custom retry keys, so restore `retries=3` and
`retryBackOffMs=500` in `gradle-wrapper.properties` (matching the exact keys pinned there) after
regenerating, then verify the wrapper jar:

```sh
curl -fsSL https://services.gradle.org/distributions/gradle-9.8.2-bin.zip.sha256
# 21bd5da2de49b642904077f38c0efdc7778e92b3ed0889392dca61b97e389607
shasum -a 256 hosts/kotlin/gradle/wrapper/gradle-wrapper.jar
# 3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98
```

`gradle-wrapper.properties` pins `distributionSha256Sum` and `retries=3` (with `retryBackOffMs=500`)
so a flaky download is retried with backoff. `examples/ledger/hosts/kotlin` carries the same
wrapper files.

## Android module gating

`settings.gradle.kts` includes `:tear-host-android` only when it finds a real Android SDK — a
directory that actually contains `platforms/` — from `-Ptear.androidSdk=<dir>`, `sdk.dir` in
`local.properties`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `~/Android/Sdk` or
`~/Library/Android/sdk`. The adapter module also has to exist on disk, so this repository builds
before and after the adapter lands.

* `-Ptear.android=false` — force the adapter off (CI for the JVM artifact).
* `-Ptear.android=true` — force it on; a missing SDK is then reported by the adapter itself.

Without an SDK, `./gradlew build` never resolves AGP and always works.

## JSON (`dev.tear.host.json`)

Protocol v4 is strict on purpose: a host that writes an ambiguous frame would make a trial
irreproducible, so the JSON layer refuses ambiguity instead of guessing.

`JsonValue` has eight variants: `JsonNull`, `JsonBool`, `JsonLong`, `JsonULong`, `JsonDouble`,
`JsonString`, `JsonArray`, `JsonObject` (insertion-ordered keys, unique, never `__proto__`). Whole
numbers keep every digit: integers that fit `Long` are `JsonLong`, larger non-negative ones
`JsonULong`, and anything written with a fraction or an exponent is a finite `JsonDouble`. A
whole-number literal outside both 64-bit ranges is refused instead of being silently rounded. Accessor properties (`asObject`, `asArray`, `asString`, `asLong`, `asULong`,
`asDouble`, `asBool`, `asInt`) return `null` rather than throwing, and `equalTo` / `numericEquals`
compare by protocol semantics: `5`, `5u` and `5.0` are the same number.

`JsonParser.parse(text, maxDepth = 64)` is a hand-written recursive-descent parser. It rejects:

* nesting deeper than `maxDepth` (counted on both `{` and `[`);
* duplicate object keys, naming the key and the path (`$.a.b`);
* the `__proto__` key;
* negative zero (`-0`, `-0.0`, `-0e0`, and a value that underflows to `-0.0`);
* `NaN`, `Infinity`, `1e400` and other non-finite numbers;
* leading zeros (`01`), `.5`, `5.`, `1e`, `+1`;
* trailing commas, trailing content after the top-level value, comments, single quotes;
* raw control characters in strings and unpaired `\uD800`/`\uDC00` surrogates.

Errors are `JsonParseException` (an `IllegalArgumentException`) with the path and byte offset.
`parseDecimalU64(text, field)` reads a `seed`, `nowNs`, `tNs`, timer value or chunk id: ASCII
digits only, `"0"` or no leading zero, at most `18446744073709551615`. `validateRawJson(value)`
checks a value the host built (state, snapshot, action, event data) for depth, `__proto__`,
unpaired surrogates, non-finite numbers and negative zero before it reaches the wire.

`JsonWriter.write(value)` is compact and keeps insertion order. `escapeString` returns a quoted
literal, escaping `"`, `\`, the short control escapes and `\u00xx`, and never escapes `/`;
non-ASCII stays as raw UTF-8, matching serde. The writer refuses non-finite numbers, negative zero
and `__proto__` instead of emitting a frame tear would reject.

`jsonObj`, `jsonArr`, `jsonStr`, `jsonInt`, `jsonLong` and `jsonBool` build values concisely; the
model types (`JsonNull`, `JsonULong`, `JsonDouble`) are constructed directly.

## Reply subset

The Kotlin helper implements the synchronous single-node local-host subset of host protocol v4.
`act` performs the test's sends locally and returns at once, so replies have a `Plain`, `Result` or
`Failed` outcome (never `pending`), `idle` is always `true`, and the protocol's `out`, `done` and
`nodes` fields are always written as empty arrays. `commands` carries host sends, service replies
and `env` changes.

Tests move time with `w.env.advance(ms)`, recording the command the way the Rust and Swift helpers
do; the trial advances the host's clock to each request's `nowNs`.

## Status

The JSON layer (`dev.tear.host.json`), the wire codec (`dev.tear.host.wire`), the scheduler
(`dev.tear.host.schedule`) and the host runtime (`dev.tear.host`: `Serve.kt`, `Test.kt`,
`Transport.kt`, `Clock.kt`, `Failure.kt`) are all present. `tear-host-android` adds the Android
adapter (Compose clock, instrumentation runner, screenshot hook) and is built only when an
Android SDK is present. Run the checks with:

```sh
cd hosts/kotlin && ./gradlew -Ptear.android=false check
```

`examples/ledger/hosts/kotlin` is a working host; `tear init --kind host --lang kotlin`
scaffolds one, and `tear test --listen 127.0.0.1:9000` runs it from an app.
See the book's [mobile page](../../../web/book/src/content/docs/mbt/mobile.mdx).

Known gaps: a recording's files reach `tear view` only when the host writes tear's own
`recordDir`. A device dialing in over `--listen` can't: `adb reverse` forwards the socket, not
files. A recorded device trial therefore has no frames, and `AndroidScreenshotHook.unavailable`
names the directory it couldn't create. Copying a device's recording to tear is still open.
