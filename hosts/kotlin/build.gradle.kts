import org.gradle.api.tasks.Delete

// No plugins are applied here: each module resolves its own plugin (from the version catalog or
// from the default pinned in settings.gradle.kts), which keeps the Android adapter optional and a
// build without an Android SDK free of AGP.

tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}