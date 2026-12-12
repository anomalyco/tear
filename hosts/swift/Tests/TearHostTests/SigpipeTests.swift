import Foundation
import XCTest
@testable import TearHost

#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// `SOCK_STREAM` as `socketpair` takes it: a C enum on Linux, an `Int32` on Darwin.
private let streamType: Int32 = {
    #if os(Linux)
    return Int32(SOCK_STREAM.rawValue)
    #else
    return SOCK_STREAM
    #endif
}()

/// Set by `trapSigpipe`, which only writes this flag: a signal handler may do nothing else.
nonisolated(unsafe) private var sigpipeRaised: Int32 = 0
private func trapSigpipe(_ number: Int32) {
    sigpipeRaised = 1
}

final class SigpipeTests: XCTestCase {
    override func setUp() {
        super.setUp()
        sigpipeRaised = 0
    }

    /// The hello is the first thing a dialing host writes, before any `ProtocolFileWriter` exists:
    /// a peer that has already hung up must fail the write, not raise `SIGPIPE` and kill the app
    /// with the default disposition.
    func testHelloToAClosedPeerDoesNotRaiseSigpipe() throws {
        let hello = Array(helloLine(name: "phone").utf8)
        let previous = signal(SIGPIPE, trapSigpipe)
        defer { _ = signal(SIGPIPE, previous) }

        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, streamType, 0, &fds), 0)
        // The peer goes away before the first byte, the way a host that stopped listening does.
        close(fds[1])
        let wrote = writeAll(fds[0], hello)
        close(fds[0])
        // `write` reports EPIPE and the signal is delivered before it returns, to this thread.
        usleep(10_000)

        XCTAssertFalse(wrote, "the write to a closed peer must report its failure")
        XCTAssertEqual(
            sigpipeRaised, 0,
            "the hello to a closed peer raised SIGPIPE: with the default disposition that kills the app"
        )
    }
}
