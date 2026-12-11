package dev.tear.examples.ledger

import dev.tear.host.serveTests

/**
 * The ledger host: serve the one ledger test on the channel tear gave this process
 * (`TEAR_CHANNEL_FDS=3,4`), or on stdio when it was started by hand.
 */
fun main() {
    serveTests(LedgerTest())
}
