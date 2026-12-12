package dev.tear.host

import dev.tear.host.json.JsonArray
import dev.tear.host.json.JsonBool
import dev.tear.host.json.JsonDouble
import dev.tear.host.json.JsonLong
import dev.tear.host.json.JsonNull
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonParseException
import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonString
import dev.tear.host.json.JsonULong
import dev.tear.host.json.JsonValue
import dev.tear.host.json.JsonWriter
import dev.tear.host.json.jsonArr
import dev.tear.host.json.jsonBool
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonObj
import dev.tear.host.json.jsonStr
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The strictness the Rust codec (crates/tear-protocol/src/wire.rs) enforces on raw JSON, pinned
 * one rule at a time: what the parser refuses, what it keeps exactly, and what the writer writes
 * back. A host that let any of these through would disagree with tear about the same bytes.
 */
class JsonStrictnessTest {

    private fun rejects(text: String, why: String) {
        try {
            JsonParser.parse(text)
            fail(why + ": accepted " + text)
        } catch (expected: JsonParseException) {
            // the parse refuses it
        }
    }

    @Test
    fun duplicateKeysAreRefusedAtEveryLevel() {
        rejects("""{"a":1,"a":2}""", "a duplicate top-level key")
        rejects("""{"outer":{"a":1,"a":2}}""", "a duplicate nested key")
        rejects("""{"a":[{"b":1,"b":1}]}""", "a duplicate key inside an array element")
        rejects("""{"a":1,"b":{"c":2,"c":2},"d":3}""", "a duplicate deeper key")
        // The same key in different objects is fine.
        assertEquals(
            JsonParser.parse("""{"a":{"x":1},"b":{"x":2}}"""),
            JsonParser.parse("""{"a":{"x":1},"b":{"x":2}}"""),
        )
    }

    @Test
    fun negativeZeroIsRefusedInEverySpelling() {
        rejects("""{"a":-0}""", "an integer negative zero")
        rejects("""{"a":-0.0}""", "a decimal negative zero")
        rejects("""{"a":-0e0}""", "an exponent negative zero")
        rejects("""{"a":[-0.0]}""", "a negative zero in an array")
        rejects("""{"a":-0.000}""", "a padded negative zero")
        // A positive zero is a different value and is kept.
        assertEquals(JsonLong(0), JsonParser.parse("0"))
        assertEquals(JsonDouble(0.0), JsonParser.parse("0.0"))
    }

    @Test
    fun protoKeyIsRefused() {
        rejects("""{"__proto__":{"polluted":true}}""", "a __proto__ key")
        rejects("""{"a":{"__proto__":1}}""", "a nested __proto__ key")
        rejects("""[{"__proto__":null}]""", "a __proto__ key in an array element")
    }

    @Test
    fun nonFiniteNumbersAreRefused() {
        rejects("NaN", "NaN")
        rejects("""{"a":Infinity}""", "Infinity")
        rejects("""{"a":-Infinity}""", "-Infinity")
        rejects("""{"a":undefined}""", "undefined")
    }

    @Test
    fun depthSixtyFourParsesAndSixtyFiveIsRefused() {
        val ok = "[".repeat(64) + "]".repeat(64)
        assertTrue(JsonParser.parse(ok) is JsonArray)

        val tooDeep = "[".repeat(65) + "]".repeat(65)
        rejects(tooDeep, "65 levels of nesting")

        // Braces and brackets inside strings do not count towards the depth.
        val bracesInStrings = "{\"a\":\"" + "{".repeat(200) + "\"}"
        assertTrue(JsonParser.parse(bracesInStrings) is JsonObject)

        // The depth limit is also a parameter.
        assertTrue(JsonParser.parse("[[]]", maxDepth = 2) is JsonArray)
        try {
            JsonParser.parse("[[[]]]", maxDepth = 2)
            fail("maxDepth 2 accepted three levels")
        } catch (expected: JsonParseException) {
        }
    }

    @Test
    fun integersKeepEveryDigitPastTwoToTheFiftyThird() {
        val parsed = JsonParser.parse("9007199254740993")
        assertEquals(JsonLong(9007199254740993L), parsed)
        assertEquals("9007199254740993", JsonWriter.write(parsed))

        val max = JsonParser.parse("18446744073709551615")
        assertTrue("u64::MAX is a JsonULong, not a double", max is JsonULong)
        assertEquals(ULong.MAX_VALUE, (max as JsonULong).value)
        assertEquals("18446744073709551615", JsonWriter.write(max))

        assertEquals(JsonLong(Long.MIN_VALUE), JsonParser.parse("-9223372036854775808"))
        assertEquals("-9223372036854775808", JsonWriter.write(JsonParser.parse("-9223372036854775808")))
    }

    @Test
    fun integersBeyondSixtyFourBitsBecomeDoubles() {
        // tear's Rust codec (serde_json) and JSON.parse read a whole number past u64 and i64 as
        // f64, so the host must too: a raw app value may carry an id wider than 64 bits.
        val pastU64 = JsonParser.parse("18446744073709551616")
        assertEquals(JsonDouble(1.8446744073709552e19), pastU64)
        assertEquals("1.8446744073709552e19", JsonWriter.write(pastU64))

        val id = JsonParser.parse("123456789012345678901234567890")
        assertEquals(JsonDouble(1.2345678901234568e29), id)
        assertEquals("1.2345678901234568e29", JsonWriter.write(id))

        val pastI64 = JsonParser.parse("-9223372036854775809")
        assertEquals(JsonDouble(-9.223372036854776e18), pastI64)
        assertEquals("-9.223372036854776e18", JsonWriter.write(pastI64))

        // A whole number no double can hold is still refused, as serde_json refuses it.
        rejects("9".repeat(400), "a whole number past the largest finite double")
    }

    @Test
    fun strictDecimalU64Parsing() {
        assertEquals(0UL, JsonParser.parseDecimalU64("0", "seed"))
        assertEquals(9UL, JsonParser.parseDecimalU64("9", "seed"))
        assertEquals(ULong.MAX_VALUE, JsonParser.parseDecimalU64("18446744073709551615", "seed"))

        for (bad in listOf("", "05", "00", "-1", "+1", "1.0", "0x10", " 1", "1 ", "18446744073709551616", "1e3")) {
            try {
                JsonParser.parseDecimalU64(bad, "seed")
                fail("parseDecimalU64 accepted '" + bad + "'")
            } catch (expected: IllegalArgumentException) {
                assertTrue(
                    "the decimal error names the field: " + expected.message,
                    expected.message!!.contains("seed"),
                )
            }
        }
    }

    @Test
    fun writerWritesCanonicalBytes() {
        // A \u00e9 escape and a literal é are the same string, and the writer emits the literal.
        val text = """{"b":[1,2.5,true,null,"x\né"],"a":{"n":-1}}"""
        assertEquals(text, JsonWriter.write(JsonParser.parse("""{"b":[1,2.5,true,null,"x\n\u00e9"],"a":{"n":-1}}""")))
        assertEquals(text, JsonWriter.write(JsonParser.parse(text)))
        // Object order is the insertion order, not sorted.
        assertEquals("""{"z":1,"a":2}""", JsonWriter.write(JsonParser.parse("""{"z":1,"a":2}""")))
        assertEquals("""{"a":2,"z":1}""", JsonWriter.writeSorted(JsonParser.parse("""{"z":1,"a":2}""")))

        val sample: JsonValue = jsonObj(
            "a" to jsonArr(jsonInt(1), jsonStr("two"), jsonBool(false), JsonObject(linkedMapOf())),
            "b" to jsonObj("c" to JsonULong(ULong.MAX_VALUE)),
        )
        val round = JsonParser.parse(JsonWriter.write(sample))
        assertEquals(sample, round)
    }

    @Test
    fun escapeStringIsTheJsonMinimum() {
        assertEquals("\"plain\"", JsonWriter.escapeString("plain"))
        assertEquals("\"a\\nb\"", JsonWriter.escapeString("a\nb"))
        assertEquals("\"a\\\"b\"", JsonWriter.escapeString("a\"b"))
        assertEquals("\"a\\\\b\"", JsonWriter.escapeString("a\\b"))
        assertEquals("\"\\u0001\"", JsonWriter.escapeString("\u0001"))
        // A slash is not escaped, and non-ASCII stays as itself.
        assertEquals("\"a/b\"", JsonWriter.escapeString("a/b"))
        assertEquals("\"\u00e9\"", JsonWriter.escapeString("\u00e9"))
    }

    @Test
    fun validateRawJsonChecksWhatTheParserChecked() {
        JsonParser.validateRawJson(JsonParser.parse("""{"a":[1,2,{"b":null}]}"""))
        val ok = JsonParser.parse("[".repeat(64) + "]".repeat(64))
        JsonParser.validateRawJson(ok)
        try {
            JsonParser.validateRawJson(JsonParser.parse("[".repeat(65) + "]".repeat(65)))
            fail("validateRawJson accepted 65 levels")
        } catch (expected: IllegalArgumentException) {
        }
    }

    @Test
    fun structuralGarbageIsRefused() {
        for (bad in listOf("", "{", "}", "[]]", "{\"a\":1} trailing", "{\"a\":}", "{a:1}", "{'a':1}", "01", "1.")) {
            rejects(bad, "malformed JSON")
        }
        // Valid scalars parse on their own.
        assertTrue(JsonParser.parse("true") is JsonBool)
        assertTrue(JsonParser.parse("null") is JsonNull)
        assertTrue(JsonParser.parse("\"x\"") is JsonString)
    }
}