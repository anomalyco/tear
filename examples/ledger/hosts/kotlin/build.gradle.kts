plugins {
    kotlin("jvm") version "2.4.21"
    application
}

repositories {
    mavenCentral()
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

dependencies {
    // The host protocol v4 helper: a plain Kotlin/JVM library with no third-party runtime deps.
    implementation("dev.tear:tear-host:0.1.0")

    // The example's own JUnit 4 suite drives the test through serveTestsOn.
    testImplementation("junit:junit:4.13.2")
}

application {
    applicationName = "ledger-kotlin"
    mainClass.set("dev.tear.examples.ledger.MainKt")
}

tasks.test {
    useJUnit()
    maxParallelForks = 1
    testLogging {
        events("failed", "skipped")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}
