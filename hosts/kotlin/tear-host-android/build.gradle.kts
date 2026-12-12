buildscript {
    // A module's buildscript classpath resolves from its own repositories; the settings' plugin
    // management only covers the plugins DSL, so AGP's built-in Kotlin needs these here.
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    dependencies {
        // AGP 9.4.1's built-in Kotlin compiles .kt sources with whatever Kotlin Gradle plugin the
        // build puts on its classpath. The host library is built by Kotlin 2.4.21, whose metadata a
        // 2.2 compiler cannot read, so pin the adapter's compiler to the same version.
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:${libs.versions.kotlin.get()}")
    }
}

plugins {
    // A plain Android library: AGP 9 compiles Kotlin itself (built-in Kotlin), and the external
    // Kotlin Android plugin is not compatible with AGP 9, so it is not applied here. No Compose
    // compiler either: this module reads Compose's test clock, it never draws.
    alias(libs.plugins.android.library)
}

android {
    namespace = "dev.tear.host.android"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        // No composables live here: this module reads Compose's test clock, it does not draw.
        compose = false
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
        }
    }
}

dependencies {
    api(project(":tear-host"))

    // Compose's MainTestClock, and the instrumentation runner, are compile-time only: an app
    // that uses this adapter already has a matching Compose test stack and runner on its own
    // classpath, and a plain JVM consumer must not inherit either.
    compileOnly(platform(libs.compose.bom))
    // Only MainTestClock is read from Compose; its own test dependencies (Espresso and the
    // AndroidX test stack) are the app's business, not this adapter's.
    compileOnly("androidx.compose.ui:ui-test") { isTransitive = false }
    compileOnly(libs.androidx.test.runner)

    testImplementation(libs.junit)
}
