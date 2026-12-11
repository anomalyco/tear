package dev.tear.host.json

/**
 * A typed view of a JSON value: how a host action, reply, snapshot or state crosses the wire.
 *
 * There is no reflection and no serialization library: a codec is an explicit pair of functions,
 * which keeps `:tear-host` free of third-party runtime dependencies and makes the mapping obvious.
 */
interface JsonCodec<T> {
    fun encode(value: T): JsonValue

    fun decode(json: JsonValue): T
}

/** Builders for [JsonCodec] instances; every one of them is dependency free. */
object JsonCodecs {

    /** A codec from a pair of functions. */
    fun <T> of(encode: (T) -> JsonValue, decode: (JsonValue) -> T): JsonCodec<T> =
        object : JsonCodec<T> {
            override fun encode(value: T): JsonValue = encode.invoke(value)

            override fun decode(json: JsonValue): T = decode.invoke(json)
        }

    /** The identity codec for values that are already [JsonValue] (or a cast to `T`). */
    fun <T> any(): JsonCodec<T> = object : JsonCodec<T> {
        override fun encode(value: T): JsonValue =
            value as? JsonValue
                ?: throw JsonParseException(
                    "JsonCodecs.any().encode() needs a JsonValue, got ${value?.javaClass?.name}"
                )

        @Suppress("UNCHECKED_CAST")
        override fun decode(json: JsonValue): T = json as T
    }

    /** Encodes every element of a JSON array with [item]. */
    fun <T> list(item: JsonCodec<T>): JsonCodec<List<T>> = of(
        encode = { values -> JsonArray(values.map { item.encode(it) }) },
        decode = { json ->
            val array = json.asArray
                ?: throw JsonParseException("expected an array, got ${JsonWriter.write(json)}")
            array.items.map { item.decode(it) }
        }
    )

    /** Encodes a JSON object whose values all use [item]. */
    fun <T> map(item: JsonCodec<T>): JsonCodec<Map<String, T>> = of(
        encode = { values ->
            val entries = LinkedHashMap<String, JsonValue>(values.size)
            for ((key, value) in values) entries[key] = item.encode(value)
            JsonObject(entries)
        },
        decode = { json ->
            val objectValue = json.asObject
                ?: throw JsonParseException("expected an object, got ${JsonWriter.write(json)}")
            val values = LinkedHashMap<String, T>(objectValue.entries.size)
            for ((key, value) in objectValue.entries) values[key] = item.decode(value)
            values
        }
    )

    /** Wraps [item] so that JSON `null` maps to Kotlin `null`. */
    fun <T : Any> nullable(item: JsonCodec<T>): JsonCodec<T?> = of(
        encode = { value -> if (value == null) JsonNull else item.encode(value) },
        decode = { json -> if (json === JsonNull) null else item.decode(json) }
    )

    /**
     * A codec for an enum, written by its constant name. An unknown name is a protocol error, never
     * a silent default.
     */
    inline fun <reified E : Enum<E>> enum(): JsonCodec<E> = of(
        encode = { value -> JsonString(value.name) },
        decode = { json ->
            val name = json.asString
                ?: throw JsonParseException("expected an enum name string, got ${JsonWriter.write(json)}")
            enumValues<E>().firstOrNull { it.name == name }
                ?: throw JsonParseException("unknown enum value \"$name\"")
        }
    )
}

/** An object from [pairs], in argument order; a duplicate or `__proto__` key is refused. */
fun jsonObj(vararg pairs: Pair<String, JsonValue>): JsonObject {
    val entries = LinkedHashMap<String, JsonValue>(pairs.size)
    for ((key, value) in pairs) {
        if (key == JSON_FORBIDDEN_KEY) {
            throw JsonParseException("forbidden object key \"$key\"")
        }
        if (entries.put(key, value) != null) {
            throw JsonParseException("duplicate object key ${JsonWriter.escapeString(key)}")
        }
    }
    return JsonObject(entries)
}

/** An object from [entries], keeping the map's order; a `__proto__` key is refused. */
fun jsonObj(entries: Map<String, JsonValue>): JsonObject {
    val copy = LinkedHashMap<String, JsonValue>(entries.size)
    for ((key, value) in entries) {
        if (key == JSON_FORBIDDEN_KEY) {
            throw JsonParseException("forbidden object key \"$key\"")
        }
        copy[key] = value
    }
    return JsonObject(copy)
}

/** An array of [items], in argument order. */
fun jsonArr(vararg items: JsonValue): JsonArray = JsonArray(items.toList())

/** An array of [items], in iteration order. */
fun jsonArr(items: Iterable<JsonValue>): JsonArray = JsonArray(items.toList())

/** A JSON string. */
fun jsonStr(value: String): JsonString = JsonString(value)

/** A JSON whole number from an `Int`. */
fun jsonInt(value: Int): JsonLong = JsonLong(value.toLong())

/** A JSON whole number from a `Long`. */
fun jsonLong(value: Long): JsonLong = JsonLong(value)

/** A JSON whole number from a `ULong`, keeping every digit past `Long.MAX_VALUE`. */
fun jsonULong(value: ULong): JsonULong = JsonULong(value)

/** A JSON number from a finite `Double`. */
fun jsonDouble(value: Double): JsonDouble = JsonDouble(value)

/** A JSON boolean. */
fun jsonBool(value: Boolean): JsonBool = JsonBool(value)

/** The JSON `null`. */
fun jsonNull(): JsonNull = JsonNull

/** This value's compact JSON text. */
fun JsonValue.toJsonString(): String = JsonWriter.write(this)

/** This value's compact JSON text with every object's keys sorted by UTF-8 byte order. */
fun JsonValue.toJsonStringSorted(): String = JsonWriter.writeSorted(this)