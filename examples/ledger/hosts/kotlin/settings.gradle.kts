// The Kotlin host helper (dev.tear:tear-host:0.1.0) is built from its own sources in the
// repository's hosts/kotlin, four levels above this example, so the launcher always matches the
// protocol this checkout speaks. A composite build keeps that helper out of any registry.
pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositories {
        mavenCentral()
    }
}

rootProject.name = "ledger-kotlin"

includeBuild("../../../../hosts/kotlin")
