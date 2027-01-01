package dev.tear.host

import dev.tear.host.json.JsonNull
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonString
import dev.tear.host.json.JsonWriter
import dev.tear.host.json.jsonBool
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonLong
import dev.tear.host.json.jsonObj
import dev.tear.host.json.jsonStr
import dev.tear.host.schedule.MAX_PCT_DEPTH
import dev.tear.host.schedule.Schedule
import dev.tear.host.schedule.ScheduleDecision
import dev.tear.host.schedule.ScheduleLog
import dev.tear.host.schedule.StreamDecisions
import dev.tear.host.wire.ChoiceWire
import dev.tear.host.wire.CommandWire
import dev.tear.host.wire.CoverRequirement
import dev.tear.host.wire.DecodedRequest
import dev.tear.host.wire.FailureWire
import dev.tear.host.wire.HeaderValue
import dev.tear.host.wire.Hello
import dev.tear.host.wire.HostErrorKind
import dev.tear.host.wire.LabelWire
import dev.tear.host.wire.MAX_ID
import dev.tear.host.wire.OpenCall
import dev.tear.host.wire.PROTOCOL_VERSION
import dev.tear.host.wire.ReplyCodec
import dev.tear.host.wire.ReplyError
import dev.tear.host.wire.ReplyOutcome
import dev.tear.host.wire.ReplyPayload
import dev.tear.host.wire.TestInfo
import dev.tear.host.wire.RequestCodec
import dev.tear.host.wire.WireEvent
import dev.tear.host.wire.WireProtocolException
import dev.tear.host.wire.WireRequest
import dev.tear.host.wire.decodeHello
import dev.tear.host.wire.encodeHello
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The bytes `crates/tear-protocol/tests/v4.rs` and `crates/tear-protocol/src/wire.rs` pin, read by
 * the Kotlin host: every op decodes from the exact line tear writes, and every reply encodes to
 * the exact line tear expects. A field added, dropped, reordered or retyped here is a real
 * cross-language break, so these assertions compare whole lines rather than fragments.
 */
class WireConformanceTest {

    private fun line(text: String): String = text.trimEnd('\n')

    private fun decode(text: String): DecodedRequest = RequestCodec.decode(text.trimEnd('\n') + "\n")

    private fun refuses(text: String, why: String) {
        try {
            decode(text)
            fail(why + ": accepted " + text)
        } catch (expected: WireProtocolException) {
            // refused, as the Rust decoder refuses it
        }
    }

    // ---- hello -------------------------------------------------------------------------

    @Test
    fun helloIsTheExactHandshakeLine() {
        assertEquals("{\"v\":4,\"hello\":\"host\",\"name\":\"main\"}\n", encodeHello(Hello()))
        assertEquals("{\"v\":4,\"hello\":\"host\",\"name\":\"edge\"}\n", encodeHello(Hello(name = "edge")))
        assertEquals(
            "{\"v\":4,\"hello\":\"host\",\"name\":\"edge\",\"token\":\"0a1b\"}\n",
            encodeHello(Hello(name = "edge", token = "0a1b")),
        )

        val hello = decodeHello("{\"v\":4,\"hello\":\"host\",\"name\":\"main\"}\n")
        assertEquals(PROTOCOL_VERSION, hello.v)
        assertEquals("host", hello.hello)
        assertEquals("main", hello.name)
        assertEquals(null, hello.token)
        assertEquals(
            "0a1b",
            decodeHello("{\"v\":4,\"hello\":\"host\",\"name\":\"main\",\"token\":\"0a1b\"}\n").token,
        )

        for (bad in listOf(
            "{\"v\":3,\"hello\":\"host\",\"name\":\"main\"}",
            "{\"v\":4,\"hello\":\"driver\",\"name\":\"main\"}",
            "{\"v\":4,\"hello\":\"host\",\"name\":\"main\",\"token\":3}",
            "{\"v\":4,\"hello\":\"host\",\"name\":\"main\",\"token\":\"\"}",
        )) {
            try {
                decodeHello(bad)
                fail("accepted a hello it must refuse: " + bad)
            } catch (expected: WireProtocolException) {
            }
        }
    }

    // ---- requests ----------------------------------------------------------------------

    @Test
    fun describeAndCloseCarryNothingElse() {
        val described = decode("""{"v":4,"id":1,"op":"describe"}""")
        assertEquals(1L, described.id)
        assertEquals(WireRequest.Describe, described.request)

        val closed = decode("""{"v":4,"id":2,"op":"close"}""")
        assertEquals(2L, closed.id)
        assertEquals(WireRequest.Close, closed.request)

        refuses("""{"v":3,"id":1,"op":"describe"}""", "protocol v3")
        refuses("""{"v":4,"id":1,"op":"describe","seed":"1"}""", "describe with a seed")
        refuses("""{"v":4,"id":1,"op":"close","world":null}""", "close with a world")
        refuses("""{"v":4,"id":1,"op":"wat"}""", "an unknown op")
    }

    @Test
    fun openDecodesEveryFieldInWireOrder() {
        val text = """{"v":4,"id":2,"op":"open","seed":"18446744073709551615","nowNs":"0","nodes":["app","edge"],"urls":{"llm":"http://127.0.0.1:9"},"dataDir":"/tmp/trial","sharedDir":"/tmp/shared","recordDir":"/tmp/record","test":"counter","bug":null,"restart":true}"""
        val open = decode(text).request as WireRequest.Open
        assertEquals(ULong.MAX_VALUE, open.seed)
        assertEquals(0UL, open.nowNs)
        assertEquals(listOf("app", "edge"), open.nodes)
        assertEquals(mapOf("llm" to "http://127.0.0.1:9"), open.urls)
        assertEquals("/tmp/trial", open.dataDir)
        assertEquals("/tmp/shared", open.sharedDir)
        assertEquals("/tmp/record", open.recordDir)
        assertEquals("counter", open.test)
        assertNull(open.bug)
        assertTrue(open.restart)

        // The optional fields are omitted on a plain single-node open.
        val plain = decode("""{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":["app"],"urls":{},"dataDir":"","bug":"abort_drops_commit","restart":false}""")
            .request as WireRequest.Open
        assertEquals(0UL, plain.seed)
        assertNull(plain.sharedDir)
        assertNull(plain.recordDir)
        assertNull(plain.test)
        assertEquals("abort_drops_commit", plain.bug)
        assertEquals(false, plain.restart)

        refuses("""{"v":4,"id":2,"op":"open","seed":1,"bug":null}""", "a numeric seed")
        refuses("""{"v":4,"id":2,"op":"open","seed":"1"}""", "an open without bug")
        refuses("""{"v":4,"id":2,"op":"open","seed":"1","bug":""}""", "an empty bug")
        refuses("""{"v":4,"id":2,"op":"open","seed":"01","nowNs":"0","nodes":[],"urls":{},"dataDir":"","bug":null,"restart":false}""", "a leading-zero seed")
        refuses("""{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":["app","app"],"urls":{},"dataDir":"","bug":null,"restart":false}""", "duplicate nodes")
        refuses("""{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":[],"urls":{},"dataDir":"","test":"","bug":null,"restart":false}""", "an empty test")
        refuses("""{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":[],"urls":{},"dataDir":"","bug":null,"restart":false,"sharedDir":null}""", "a null sharedDir")
    }

    @Test
    fun choicesCarryOpenCallsWithOneAndManyHeaders() {
        val text = """{"v":4,"id":3,"op":"choices","nowNs":"9","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{"content-type":"application/json","x-tags":["a","b"]},"body":{"text":"hi"},"started":true}]}"""
        val choices = decode(text).request as WireRequest.Choices
        assertEquals(9UL, choices.nowNs)
        assertEquals(1, choices.calls.size)
        val call = choices.calls[0]
        assertEquals("llm#1", call.id)
        assertEquals("llm", call.service)
        assertEquals("POST", call.method)
        assertEquals("/v1/chat", call.path)
        assertEquals(HeaderValue.One("application/json"), call.headers["content-type"])
        assertEquals(HeaderValue.Many(listOf("a", "b")), call.headers["x-tags"])
        assertEquals(jsonObj("text" to jsonStr("hi")), call.body)
        assertTrue(call.started)

        // An empty call list is a real choice point.
        val empty = decode("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""").request as WireRequest.Choices
        assertEquals(0, empty.calls.size)

        refuses("""{"v":4,"id":3,"op":"choices","nowNs":"0"}""", "choices without calls")
        refuses("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":null}""", "null calls")
        refuses("""{"v":4,"id":3,"op":"choices","nowNs":"01","calls":[]}""", "a leading-zero nowNs")
        refuses(
            """{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[{"id":"","service":"llm","method":"POST","path":"/","headers":{},"body":null,"started":false}]}""",
            "an empty call id",
        )
        refuses(
            """{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/","headers":{"x":["a"]},"body":null,"started":false}]}""",
            "a one-element header array",
        )
        refuses(
            """{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/","headers":{},"body":{"a":-0.0},"started":false}]}""",
            "a negative zero in a call body",
        )
    }

    @Test
    fun actPinsTheDatabaseScheduleBytes() {
        // The exact line from crates/tear-protocol/tests/v4.rs: db_schedules_and_decisions_pin_the_wire_bytes.
        val text = """{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"pct","seed":"9","points":8}}}"""
        val act = decode(text).request as WireRequest.Act
        assertEquals("app", act.node)
        assertEquals(5UL, act.nowNs)
        assertEquals(JsonNull, act.action)
        assertNull(act.schedules.platform)
        assertNull(act.schedules.runtime)
        val db = act.schedules.db
        assertTrue("the db stream is a pct strategy", db is Schedule.Strategy)
        db as Schedule.Strategy
        assertEquals(9UL, db.seed)
        assertEquals(8L, db.points)
        val capped = decode(
            """{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"pct","seed":"9","depth":$MAX_PCT_DEPTH}}}""",
        ).request as WireRequest.Act
        assertEquals(MAX_PCT_DEPTH, (capped.schedules.db as Schedule.Strategy).depth)
        refuses(
            """{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"pct","seed":"9","depth":${MAX_PCT_DEPTH + 1}}}}""",
            "a schedule depth above the maximum",
        )
        refuses(
            """{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"pct","seed":"9","depth":4294967295}}}""",
            "a schedule depth at u32 max",
        )
        refuses(
            """{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"pct","seed":"9","depth":2147483648}}}""",
            "a schedule depth that would wrap a signed Int",
        )

        refuses("""{"v":4,"id":3,"op":"act","node":"app","nowNs":"5"}""", "an act without action")
        refuses("""{"v":4,"id":3,"op":"act","node":"","nowNs":"5","action":null,"schedules":{}}""", "an empty node")
        refuses("""{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null}""", "an act without schedules")
        refuses("""{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"chaos","seed":"9"}}}""", "an unknown strategy")
        refuses("""{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"pct","seed":"9","points":0}}}""", "a schedule point count of 0")
        refuses("""{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"io":{}}}""", "an unknown schedule stream")
    }

    @Test
    fun scheduleFieldsKeepTheFullU32Range() {
        for (value in listOf(1L, 2_147_483_647L, 2_147_483_648L, 4_294_967_295L)) {
            val strategy = decodeRuntimeSchedule(
                """{"strategy":"pct","seed":"9","points":$value,"calls":$value}""",
            ) as Schedule.Strategy
            val replay = decodeRuntimeSchedule(
                """{"replay":[{"at":$value,"pick":$value,"nth":$value}],"calls":$value}""",
            ) as Schedule.Replay
            val decision = replay.replay.single()

            assertEquals("points=$value", value, strategy.points)
            assertEquals("strategy calls=$value", value, strategy.calls)
            assertEquals("replay calls=$value", value, replay.calls)
            assertEquals("at=$value", value, decision.at)
            assertEquals("pick=$value", value, decision.pick)
            assertEquals("nth=$value", value, decision.nth)
        }

        val replay = decodeRuntimeSchedule("""{"replay":[{"at":0,"pick":0}]}""") as Schedule.Replay
        assertEquals(0L, replay.replay.single().at)
        assertEquals(0L, replay.replay.single().pick)
    }

    @Test
    fun scheduleFieldsRejectNumbersOutsideTheirWireRange() {
        val invalidU32 = listOf("-1", "1.0", "4294967296", "9223372036854775807", "18446744073709551615")
        for (value in invalidU32 + "0") {
            for (field in listOf("points", "calls")) {
                assertThrows("strategy $field=$value", WireProtocolException::class.java) {
                    decodeRuntimeSchedule("""{"strategy":"pct","seed":"9","$field":$value}""")
                }
            }
            assertThrows("replay calls=$value", WireProtocolException::class.java) {
                decodeRuntimeSchedule("""{"replay":[],"calls":$value}""")
            }
            assertThrows("nth=$value", WireProtocolException::class.java) {
                decodeRuntimeSchedule("""{"replay":[{"at":0,"pick":1,"nth":$value}]}""")
            }
        }
        for (value in invalidU32) {
            assertThrows("at=$value", WireProtocolException::class.java) {
                decodeRuntimeSchedule("""{"replay":[{"at":$value,"pick":1}]}""")
            }
            assertThrows("pick=$value", WireProtocolException::class.java) {
                decodeRuntimeSchedule("""{"replay":[{"at":0,"pick":$value}]}""")
            }
        }
    }

    private fun decodeRuntimeSchedule(schedule: String): Schedule {
        val act = decode(
            """{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"runtime":$schedule}}""",
        ).request as WireRequest.Act
        return checkNotNull(act.schedules.runtime)
    }

    @Test
    fun unsupportedRequestVersionIsReportedAsU32() {
        val error = assertThrows(WireProtocolException::class.java) {
            decode("""{"v":4294967295,"id":3,"op":"describe"}""")
        }
        assertEquals("unsupported protocol version: 4294967295 (expected 4)", error.message)
    }

    @Test
    fun unsupportedHelloVersionIsReportedAsU32() {
        val error = assertThrows(WireProtocolException::class.java) {
            decodeHello("""{"v":4294967295,"hello":"host","name":"main"}""" + "\n")
        }
        assertEquals("hello for protocol version 4294967295, expected 4", error.message)
    }

    @Test
    fun turnDeliversOneItemOrTheTimers() {
        val delivered = decode("""{"v":4,"id":4,"op":"turn","node":"app","nowNs":"5","deliver":{"seq":1},"schedules":{}}""")
            .request as WireRequest.Turn
        assertEquals("app", delivered.node)
        assertEquals(jsonObj("seq" to jsonInt(1)), delivered.deliver)

        val timers = decode("""{"v":4,"id":4,"op":"turn","node":"app","nowNs":"5","timers":true,"schedules":{}}""")
            .request as WireRequest.Turn
        assertEquals(true, timers.timers)

        refuses("""{"v":4,"id":4,"op":"turn","node":"app","nowNs":"5","timers":false,"schedules":{}}""", "timers false")
        refuses("""{"v":4,"id":4,"op":"turn","node":"app","nowNs":"5","deliver":null,"schedules":{}}""", "a null deliver")
        refuses("""{"v":4,"id":4,"op":"turn","node":"app","nowNs":"5","schedules":{}}""", "a turn with neither")
        refuses("""{"v":4,"id":4,"op":"turn","node":"app","nowNs":"5","deliver":{},"timers":true,"schedules":{}}""", "a turn with both")
    }

    @Test
    fun settleEvictCheckAndReplyAddressOneNode() {
        val settle = decode("""{"v":4,"id":5,"op":"settle","node":"app","nowNs":"5"}""").request as WireRequest.Settle
        assertEquals("app", settle.node)
        assertEquals(5UL, settle.nowNs)

        val evict = decode("""{"v":4,"id":6,"op":"evict","node":"app","nowNs":"5"}""").request as WireRequest.Evict
        assertEquals("app", evict.node)

        val check = decode("""{"v":4,"id":7,"op":"check","nowNs":"5","calls":[]}""").request as WireRequest.Check
        assertEquals(5UL, check.nowNs)
        assertEquals(0, check.calls.size)

        val reply = decode("""{"v":4,"id":8,"op":"reply","node":"app","nowNs":"5","calls":[]}""").request as WireRequest.Reply
        assertEquals("app", reply.node)
        assertEquals(0, reply.calls.size)

        refuses("""{"v":4,"id":5,"op":"settle","nowNs":"5"}""", "a settle without node")
        refuses("""{"v":4,"id":5,"op":"settle","node":"app"}""", "a settle without nowNs")
        refuses("""{"v":4,"id":8,"op":"reply","node":"app","nowNs":"5"}""", "a reply without calls")
        refuses("""{"v":4,"id":7,"op":"check","nowNs":"5"}""", "a check without calls")
    }

    @Test
    fun idsPastTheJavaScriptLimitAreRefused() {
        val max = decode("""{"v":4,"id":9007199254740991,"op":"describe"}""")
        assertEquals(MAX_ID, max.id)
        refuses("""{"v":4,"id":9007199254740992,"op":"describe"}""", "an id past 2^53 - 1")
        refuses("""{"v":4,"id":1,"op":"describe","id":2}""", "a duplicate id")
    }

    // ---- replies -----------------------------------------------------------------------

    /** The two empty schedule logs every reply carries. */
    private fun quietDecisions(): String =
        """"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}}"""

    @Test
    fun quietReplyIsTheExactEnvelope() {
        val expected = """{"v":4,"id":1,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
            quietDecisions() + ""","nodes":[]}"""
        assertEquals(expected + "\n", ReplyCodec.encode(1, ReplyPayload()))
        assertEquals(expected, line(ReplyCodec.encode(1, ReplyPayload())))
    }

    @Test
    fun replyCarriesStateAfterNodes() {
        val wired = line(
            ReplyCodec.encode(
                2,
                ReplyPayload(state = jsonObj("committed" to jsonInt(0))),
            ),
        )
        assertEquals(
            """{"v":4,"id":2,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
                quietDecisions() + ""","nodes":[],"state":{"committed":0}}""",
            wired,
        )
    }

    @Test
    fun failureWireIsNestedInsideTheAssertError() {
        val payload = ReplyPayload(
            outcome = ReplyOutcome.Failed(
                ReplyError(
                    kind = HostErrorKind.ASSERT,
                    message = "committed-agrees: 1 != 2",
                    stack = "at check (test.ts:9:3)",
                    failure = FailureWire(
                        name = "committed-agrees",
                        message = "1 != 2",
                        expected = jsonInt(2),
                        observed = jsonInt(1),
                        pattern = jsonObj("committed" to jsonInt(2)),
                        knownBug = true,
                        issue = "TICKET-1",
                    ),
                ),
            ),
            state = jsonObj("committed" to jsonInt(1)),
        )
        val expected = """{"v":4,"id":4,"ok":false,"error":{"kind":"assert","message":"committed-agrees: 1 != 2","stack":"at check (test.ts:9:3)","failure":{"name":"committed-agrees","message":"1 != 2","expected":2,"observed":1,"pattern":{"committed":2},"knownBug":true,"issue":"TICKET-1"}},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
            quietDecisions() + ""","nodes":[],"state":{"committed":1}}"""
        assertEquals(expected, line(ReplyCodec.encode(4, payload)))

        // A plain assertion failure omits knownBug and issue.
        val plain = line(
            ReplyCodec.encode(
                2,
                ReplyPayload(
                    outcome = ReplyOutcome.Failed(
                        ReplyError(
                            kind = HostErrorKind.ASSERT,
                            message = "busy-agrees: true != false",
                            failure = FailureWire(
                                name = "busy-agrees",
                                message = "true != false",
                                expected = jsonBool(false),
                                observed = jsonBool(true),
                            ),
                        ),
                    ),
                    state = jsonObj("committed" to jsonInt(0)),
                ),
            ),
        )
        assertEquals(
            """{"v":4,"id":2,"ok":false,"error":{"kind":"assert","message":"busy-agrees: true != false","failure":{"name":"busy-agrees","message":"true != false","expected":false,"observed":true}},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
                quietDecisions() + ""","nodes":[],"state":{"committed":0}}""",
            plain,
        )
    }

    @Test
    fun commandsSitAfterNodesAndBeforeState() {
        val payload = ReplyPayload(
            commands = listOf(
                CommandWire.ServiceReply("llm", "llm#1", jsonObj("kind" to jsonStr("end"))),
                CommandWire.Env(jsonObj("kind" to jsonStr("advance"), "by" to jsonObj("ms" to jsonInt(10)))),
            ),
            state = jsonObj("n" to jsonInt(1)),
        )
        val expected = """{"v":4,"id":5,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
            quietDecisions() +
            ""","nodes":[],"commands":[{"serviceReply":{"service":"llm","call":"llm#1","part":{"kind":"end"}}},{"env":{"kind":"advance","by":{"ms":10}}}],"state":{"n":1}}"""
        assertEquals(expected, line(ReplyCodec.encode(5, payload)))
    }

    @Test
    fun sendCommandKeepsItsThreeFields() {
        val payload = ReplyPayload(
            commands = listOf(CommandWire.Send("edge", jsonObj("kind" to jsonStr("ping")), "edge#1")),
        )
        val wired = line(ReplyCodec.encode(6, payload))
        assertTrue(
            "a send command is {send:{host,action,id}} after nodes: " + wired,
            wired.contains(
                """"nodes":[],"commands":[{"send":{"host":"edge","action":{"kind":"ping"},"id":"edge#1"}}]}""",
            ),
        )
    }

    @Test
    fun labelsSitAfterStateAndOmitTheDefaultCategory() {
        val payload = ReplyPayload(
            commands = listOf(CommandWire.Send("edge", jsonObj("kind" to jsonStr("ping")), "edge#1")),
            labels = listOf(LabelWire("rewrite-interrupted"), LabelWire("phase-b", "phase")),
            nowNs = 9UL,
        )
        val expected = """{"v":4,"id":7,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
            quietDecisions() +
            ""","nodes":[],"commands":[{"send":{"host":"edge","action":{"kind":"ping"},"id":"edge#1"}}],"nowNs":"9","labels":[{"tag":"rewrite-interrupted"},{"tag":"phase-b","category":"phase"}]}"""
        assertEquals(expected, line(ReplyCodec.encode(7, payload)))
    }

    @Test
    fun labelsComeAfterNodesWithoutCommandsAndAreOmittedWhenEmpty() {
        val labelled = ReplyPayload(
            labels = listOf(LabelWire("boot")),
            state = jsonObj("n" to jsonInt(0)),
        )
        val expected = """{"v":4,"id":8,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
            quietDecisions() + ""","nodes":[],"state":{"n":0},"labels":[{"tag":"boot"}]}"""
        assertEquals(expected, line(ReplyCodec.encode(8, labelled)))
        assertEquals(
            line(ReplyCodec.encode(9, ReplyPayload())),
            line(ReplyCodec.encode(9, ReplyPayload(labels = emptyList()))),
        )
    }

    @Test
    fun labelsAreValidatedByTheEncoder() {
        val bad = listOf(
            List(65) { LabelWire("tag-" + it) },
            listOf(LabelWire("")),
            listOf(LabelWire("a".repeat(1025))),
            listOf(LabelWire("x", "")),
            listOf(LabelWire("x", "c".repeat(257))),
            listOf(LabelWire("same"), LabelWire("same")),
            listOf(LabelWire("same"), LabelWire("same", "events")),
        )
        for (labels in bad) {
            try {
                ReplyCodec.encode(1, ReplyPayload(labels = labels))
                fail("accepted invalid labels: " + labels)
            } catch (expected: WireProtocolException) {
            }
        }
        val ok = ReplyCodec.encode(
            1,
            ReplyPayload(labels = listOf(LabelWire("x"), LabelWire("x", "phase"), LabelWire("y", "events"))),
        )
        assertTrue(
            ok,
            ok.contains("""labels":[{"tag":"x"},{"tag":"x","category":"phase"},{"tag":"y"}]"""),
        )
    }

    @Test
    fun testInfoCoverIsEncodedInOrderAndOmittedWhenEmpty() {
        val info = TestInfo(
            id = "t",
            hosts = listOf("client"),
            cover = listOf(
                CoverRequirement("rewrite-interrupted", 5.0),
                CoverRequirement("always", 100.0),
                CoverRequirement("boot", 0.0),
            ),
        )
        assertEquals(
            """{"id":"t","hosts":["client"],"cover":[{"label":"rewrite-interrupted","minPercent":5.0},{"label":"always","minPercent":100.0},{"label":"boot","minPercent":0.0}]}""",
            JsonWriter.write(ReplyCodec.encodeTestInfo(info)),
        )
        val plain = TestInfo(id = "t", hosts = listOf("client"))
        assertEquals(
            """{"id":"t","hosts":["client"]}""",
            JsonWriter.write(ReplyCodec.encodeTestInfo(plain)),
        )
        assertEquals(
            JsonWriter.write(ReplyCodec.encodeTestInfo(plain)),
            JsonWriter.write(ReplyCodec.encodeTestInfo(plain.copy(cover = emptyList()))),
        )
    }

    @Test
    fun testInfoCoverRejectsInvalidDeclarations() {
        val bad = listOf(
            listOf(CoverRequirement("", 5.0)),
            listOf(CoverRequirement("a".repeat(1025), 5.0)),
            listOf(CoverRequirement("same", 5.0), CoverRequirement("same", 10.0)),
            listOf(CoverRequirement("negative", -0.1)),
            listOf(CoverRequirement("high", 100.1)),
            listOf(CoverRequirement("nan", Double.NaN)),
            listOf(CoverRequirement("inf", Double.POSITIVE_INFINITY)),
        )
        for (cover in bad) {
            try {
                ReplyCodec.encodeTestInfo(TestInfo(id = "t", hosts = listOf("client"), cover = cover))
                fail("accepted invalid cover: " + cover)
            } catch (expected: WireProtocolException) {
            }
        }
        ReplyCodec.encodeTestInfo(
            TestInfo(
                id = "t",
                hosts = listOf("client"),
                cover = listOf(CoverRequirement("a".repeat(1024), 0.0), CoverRequirement("full", 100.0)),
            ),
        )
    }

    @Test
    fun eventsTimersAndNowNsAreOrderedAndDecimal() {
        val payload = ReplyPayload(
            nextTimerNs = 7UL,
            timers = linkedMapOf("client" to 7UL, "server" to null),
            events = listOf(WireEvent("client", "sent", 7UL, jsonObj("n" to jsonInt(1)))),
            nowNs = 9UL,
        )
        val expected = """{"v":4,"id":6,"ok":true,"idle":true,"out":[],"nextTimerNs":"7","timers":{"client":"7","server":null},"events":[{"node":"client","name":"sent","tNs":"7","data":{"n":1}}],"done":[],""" +
            quietDecisions() + ""","nodes":[],"nowNs":"9"}"""
        assertEquals(expected, line(ReplyCodec.encode(6, payload)))
    }

    @Test
    fun dbStreamDecisionsKeepTheirBytesAndAreOmittedWhenEmpty() {
        val decisions = StreamDecisions(
            platform = ScheduleLog(),
            runtime = ScheduleLog(),
            db = ScheduleLog(
                decisions = listOf(ScheduleDecision(1, listOf("1000001", "2000001"))),
                labels = linkedMapOf(
                    "1000001" to "c1: UPDATE accounts",
                    "2000001" to "c2: UPDATE accounts",
                ),
                forced = 0UL,
            ),
        )
        val expected = """{"v":4,"id":3,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],""" +
            """"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0},"db":{"decisions":[{"pick":1,"runnable":["1000001","2000001"]}],"labels":{"1000001":"c1: UPDATE accounts","2000001":"c2: UPDATE accounts"},"forced":0}},"nodes":[]}"""
        assertEquals(expected, line(ReplyCodec.encode(3, ReplyPayload(decisions = decisions))))

        // An empty db stream is left out entirely, so a host without database gates is unchanged.
        val noDb = StreamDecisions(platform = ScheduleLog(), runtime = ScheduleLog())
        assertEquals(line(ReplyCodec.encode(3, ReplyPayload())), line(ReplyCodec.encode(3, ReplyPayload(decisions = noDb))))
    }

    @Test
    fun scheduleLogLabelsUseUtf8ByteOrder() {
        val bmp = "\uE000"
        val astral = String(Character.toChars(0x1F600))
        val decisions = StreamDecisions(
            db = ScheduleLog(labels = linkedMapOf(astral to "astral", bmp to "bmp")),
        )
        val encoded = line(ReplyCodec.encode(3, ReplyPayload(decisions = decisions)))
        val expectedLabels = "{\"decisions\":[],\"labels\":{" +
            JsonWriter.escapeString(bmp) + ":\"bmp\"," +
            JsonWriter.escapeString(astral) + ":\"astral\"},\"forced\":0}"
        assertTrue(
            "schedule labels sort by UTF-8 bytes, not UTF-16 units: " + encoded,
            encoded.contains(expectedLabels),
        )
    }

    @Test
    fun replyNumbersAreDecimalStrings() {
        val payload = ReplyPayload(
            nextTimerNs = ULong.MAX_VALUE,
            timers = linkedMapOf("app" to ULong.MAX_VALUE),
        )
        val wired = line(ReplyCodec.encode(1, payload))
        assertTrue(wired, wired.contains(""""nextTimerNs":"18446744073709551615""""))
        assertTrue(wired, wired.contains(""""timers":{"app":"18446744073709551615"}"""))
    }

    @Test
    fun choicesWireIsEitherAnActionOrAGenerator() {
        // The result shape a choices reply carries, as fields of ChoiceWire.
        val exact = ChoiceWire.Exact(jsonObj("inc" to jsonInt(1)), weight = 3)
        val generated = ChoiceWire.Generated("note", jsonObj("kind" to jsonStr("string")))
        assertTrue(exact.action is JsonObject)
        assertEquals(3, exact.weight)
        assertEquals("note", generated.name)
    }

    @Test
    fun openCallBodyKeepsRawJson() {
        val call = OpenCall(
            id = "llm#1",
            service = "llm",
            method = "POST",
            path = "/v1/chat",
            headers = linkedMapOf("content-type" to HeaderValue.One("application/json")),
            body = jsonObj("text" to jsonStr("hi")),
            started = true,
        )
        assertEquals(jsonStr("hi"), (call.body as JsonObject).entries["text"])
        // A JSON null body is not the same as no body.
        val empty = call.copy(body = JsonNull)
        assertEquals(JsonNull, empty.body)
    }
}