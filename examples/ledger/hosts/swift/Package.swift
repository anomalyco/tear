// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "LedgerHost",
    platforms: [
        .macOS(.v15),
    ],
    dependencies: [
        // Symlink to ../../../../hosts/swift: SwiftPM derives local package identity from
        // the directory basename, so both packages being named "swift" would collide directly.
        .package(path: "TearHost"),
    ],
    targets: [
        .target(
            name: "LedgerCore",
            dependencies: [
                .product(name: "TearHost", package: "TearHost"),
            ],
            path: "Sources/LedgerCore",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .executableTarget(
            name: "ledger-host",
            dependencies: [
                "LedgerCore",
                .product(name: "TearHost", package: "TearHost"),
            ],
            path: "Sources/ledger-host",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "LedgerHostTests",
            dependencies: [
                "LedgerCore",
                .product(name: "TearHost", package: "TearHost"),
            ],
            path: "Tests/LedgerHostTests",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
