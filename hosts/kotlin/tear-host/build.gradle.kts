import org.gradle.api.tasks.compile.JavaCompile
import org.gradle.api.tasks.testing.Test
import org.gradle.api.tasks.testing.logging.TestExceptionFormat
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    kotlin("jvm")
}

group = "dev.tear"
version = "0.1.0"

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
    withSourcesJar()
}

kotlin {
    // No toolchain on purpose: the Gradle JVM (21 here) compiles bytecode for JVM 17, so the build
    // never has to download a JDK 17 just to produce the artifact.
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

tasks.withType<JavaCompile>().configureEach {
    options.encoding = "UTF-8"
}

dependencies {
    // The only runtime dependency: the Kotlin standard library. No third-party code is allowed in
    // this module, so JSON, the wire codec and the transports are all hand-rolled.
    implementation("org.jetbrains.kotlin:kotlin-stdlib:${libs.versions.kotlin.get()}")
    testImplementation(libs.junit)
}

configurations.named("runtimeClasspath") {
    // kotlin-stdlib's only transitive dependency is the annotations jar, which nothing needs at
    // runtime; dropping it keeps the published runtime classpath exactly kotlin-stdlib.
    exclude(group = "org.jetbrains", module = "annotations")
}

tasks.withType<Test>().configureEach {
    useJUnit()
    maxParallelForks = 1
    jvmArgs("-Dfile.encoding=UTF-8")
    testLogging {
        events("failed", "skipped")
        exceptionFormat = TestExceptionFormat.FULL
    }
}

// Fails the build if anything but kotlin-stdlib lands on the runtime classpath.
val checkRuntimeDependencies by tasks.registering {
    val runtime = configurations.named("runtimeClasspath")
    doLast {
        val artifacts = runtime.get().resolvedConfiguration.resolvedArtifacts
            .map { "${it.moduleVersion.id.group}:${it.moduleVersion.id.name}" }
            .distinct()
            .sorted()
        check(artifacts == listOf("org.jetbrains.kotlin:kotlin-stdlib")) {
            "tear-host must depend on kotlin-stdlib alone at runtime, found $artifacts"
        }
    }
}

tasks.named("check") {
    dependsOn(checkRuntimeDependencies)
}