import org.gradle.api.initialization.resolve.RepositoriesMode

pluginManagement {
    // Pins the Kotlin/JVM plugin for every module, so a module can apply `kotlin("jvm")` without
    // repeating the version. Kept in step with `gradle/libs.versions.toml`.
    plugins {
        id("org.jetbrains.kotlin.jvm") version "2.4.21"
    }
    repositories {
        gradlePluginPortal()
        mavenCentral()
        google()
    }
}

dependencyResolutionManagement {
    // Settings repositories win; a module that declares its own repository only produces a warning
    // instead of failing the whole build.
    repositoriesMode.set(RepositoriesMode.PREFER_SETTINGS)
    repositories {
        mavenCentral()
        google()
        gradlePluginPortal()
    }
}

rootProject.name = "tear-host-kotlin"
include(":tear-host")

// --- optional :tear-host-android -------------------------------------------------------------
// The Android adapter is configured only when a real Android SDK is present (a directory that
// actually holds platforms/), so a machine without one never resolves AGP and `./gradlew build`
// keeps working. -Ptear.android=false forces it off; -Ptear.android=true forces it on, and the
// adapter then reports the missing SDK itself.

fun usableSdk(path: String?): File? {
    if (path.isNullOrBlank()) return null
    val dir = file(path)
    return if (dir.isDirectory && dir.resolve("platforms").isDirectory) dir else null
}

fun localPropertiesSdk(): String? {
    val properties = file("local.properties")
    if (!properties.isFile) return null
    return try {
        java.util.Properties().apply { properties.inputStream().use { load(it) } }
            .getProperty("sdk.dir")
    } catch (_: java.io.IOException) {
        null
    }
}

val androidSdk: File? =
    usableSdk(providers.gradleProperty("tear.androidSdk").orNull)
        ?: usableSdk(localPropertiesSdk())
        ?: usableSdk(providers.environmentVariable("ANDROID_HOME").orNull)
        ?: usableSdk(providers.environmentVariable("ANDROID_SDK_ROOT").orNull)
        ?: usableSdk(File(System.getProperty("user.home"), "Android/Sdk").path)
        ?: usableSdk(File(System.getProperty("user.home"), "Library/Android/sdk").path)

val forceAndroid: Boolean? = providers.gradleProperty("tear.android").orNull?.let { raw ->
    when (raw.trim().lowercase()) {
        "true", "1", "yes", "on" -> true
        "false", "0", "no", "off" -> false
        else -> throw GradleException("-Ptear.android=$raw is not a boolean: use true or false")
    }
}

val androidModulePresent: Boolean = file("tear-host-android/build.gradle.kts").isFile

val androidEnabled: Boolean = (forceAndroid ?: (androidSdk != null)) && androidModulePresent

if (androidEnabled) {
    include(":tear-host-android")
} else {
    val reason = when {
        forceAndroid == false -> "disabled by -Ptear.android=false"
        !androidModulePresent -> "tear-host-android/build.gradle.kts is not present yet"
        else -> "no Android SDK found; set ANDROID_HOME, sdk.dir in local.properties or " +
            "-Ptear.androidSdk=<dir>, put it in ~/Android/Sdk or ~/Library/Android/sdk, or pass " +
            "-Ptear.android=true"
    }
    logger.lifecycle("tear-host-android skipped: $reason")
}