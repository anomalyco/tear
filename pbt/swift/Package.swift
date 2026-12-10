// swift-tools-version: 6.0
import PackageDescription

// The artifact-bundle binary target below (static libraries, SE-0482) needs Swift 6.2 on Linux;
// swift-tools-version stays at 6.0 for Xcode 16 on Apple platforms.
#if os(Linux) && compiler(<6.2)
#error("TearPBT requires Swift 6.2 or newer on Linux")
#endif

// tear-pbt-core (crates/tear-pbt-ffi) as a static library with a C header, built by
// pbt/swift/scripts/build-core.ts: an artifact bundle on Linux (needs a Swift 6.2 toolchain), an
// XCFramework on Apple platforms.
#if os(Linux)
let core: Target = .binaryTarget(name: "TearPBTCore", path: "Artifacts/TearPBTCore.artifactbundle")
#else
let core: Target = .binaryTarget(name: "TearPBTCore", path: "Artifacts/TearPBTCore.xcframework")
#endif

let package = Package(
    name: "TearPBT",
    platforms: [
        .macOS(.v15),
        .iOS(.v18),
    ],
    products: [
        .library(
            name: "TearPBT",
            targets: ["TearPBT"]
        ),
        .library(
            name: "TearPBTSwiftTesting",
            targets: ["TearPBTSwiftTesting"]
        ),
        .library(
            name: "TearPBTXCTest",
            targets: ["TearPBTXCTest"]
        ),
        .executable(
            name: "TearPBTConformance",
            targets: ["TearPBTConformance"]
        ),
    ],
    targets: [
        core,
        .target(
            name: "TearPBT",
            dependencies: ["TearPBTCore"],
            path: "Sources/TearPBT",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .target(
            name: "TearPBTSwiftTesting",
            dependencies: ["TearPBT"],
            path: "Sources/TearPBTSwiftTesting",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .target(
            name: "TearPBTXCTest",
            dependencies: ["TearPBT"],
            path: "Sources/TearPBTXCTest",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .executableTarget(
            name: "TearPBTConformance",
            dependencies: ["TearPBT"],
            path: "Sources/TearPBTConformance",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "TearPBTTests",
            dependencies: ["TearPBT", "TearPBTSwiftTesting"],
            path: "Tests/TearPBTTests",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "TearPBTXCTestTests",
            dependencies: ["TearPBT", "TearPBTXCTest"],
            path: "Tests/TearPBTXCTestTests",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
