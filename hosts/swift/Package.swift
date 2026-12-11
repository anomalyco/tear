// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "TearHost",
    platforms: [
        .macOS(.v15),
        .iOS(.v18),
    ],
    products: [
        .library(
            name: "TearHost",
            targets: ["TearHost"]
        ),
    ],
    targets: [
        // C stdio set-up that Swift 6 can't express: its mutable C globals (stdout) are refused.
        .target(
            name: "CTearHostStdio",
            path: "Sources/CTearHostStdio"
        ),
        .target(
            name: "TearHost",
            dependencies: ["CTearHostStdio"],
            path: "Sources/TearHost",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "TearHostTests",
            dependencies: ["TearHost"],
            path: "Tests/TearHostTests",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
