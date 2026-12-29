import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// External release signing configuration (NEVER stored in Git; NEVER silently falls back to debug signing)
val releaseKeystoreProperties = Properties().apply {
    val candidatePaths = listOfNotNull(
        System.getenv("DELA_KEYSTORE_PROPERTIES")?.takeIf { it.isNotBlank() }?.let { file(it) },
        file("${System.getProperty("user.home")}/.dela-keys/keystore.properties"),
        file("keystore.properties"),
    )
    val existing = candidatePaths.firstOrNull { it.exists() && it.isFile }
    if (existing != null) {
        existing.inputStream().use { load(it) }
    }
}

val releaseStoreFilePath = System.getenv("DELA_RELEASE_STORE_FILE")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("storeFile")?.takeIf { it.isNotBlank() }
val releaseStorePassword = System.getenv("DELA_RELEASE_STORE_PASSWORD")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("storePassword")?.takeIf { it.isNotBlank() }
val releaseKeyAlias = System.getenv("DELA_RELEASE_KEY_ALIAS")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("keyAlias")?.takeIf { it.isNotBlank() }
val releaseKeyPassword = System.getenv("DELA_RELEASE_KEY_PASSWORD")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("keyPassword")?.takeIf { it.isNotBlank() }

val hasReleaseSigningConfig = releaseStoreFilePath != null &&
    file(releaseStoreFilePath).exists() &&
    releaseStorePassword != null &&
    releaseKeyAlias != null &&
    releaseKeyPassword != null

val requireReleaseSigning = (project.findProperty("delaRequireReleaseSigning") as? String)
    ?.equals("true", ignoreCase = true) == true ||
    System.getenv("DELA_REQUIRE_RELEASE_SIGNING")?.equals("true", ignoreCase = true) == true
if (requireReleaseSigning && !hasReleaseSigningConfig) {
    throw GradleException(
        "Google Play release signing keystore is not configured. " +
            "Run scripts/generate-android-release-keystore.ps1 first or set DELA_KEYSTORE_PROPERTIES."
    )
}

android {
    compileSdk = 37
    namespace = "com.dela.app"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.dela.app"
        minSdk = 24
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        if (hasReleaseSigningConfig) {
            create("release") {
                storeFile = file(releaseStoreFilePath!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
                enableV4Signing = true
            }
        }
    }
    packaging {
        jniLibs {
            // Required for 16 KB page-size uncompressed native library alignment in AAB/APK
            useLegacyPackaging = false
        }
    }
    buildTypes {
        getByName("debug") {
            applicationIdSuffix = ".test"
            versionNameSuffix = "-test"
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        create("minifiedTest") {
            initWith(getByName("debug"))
            applicationIdSuffix = ".test"
            versionNameSuffix = "-test-r8"
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            // Must be non-debuggable so AGP runs full R8 shrinking, optimization, and obfuscation
            // while remaining debug-signed under `com.dela.app.test` with private LAN cleartext allowed.
            isDebuggable = false
            isJniDebuggable = false
            isMinifyEnabled = true
            matchingFallbacks += listOf("debug", "release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                *fileTree(".") {
                    include("**/*.pro")
                    exclude("build/**")
                }.files.toTypedArray(),
            )
        }
        getByName("release") {
            manifestPlaceholders["usesCleartextTraffic"] = "false"
            isDebuggable = false
            isJniDebuggable = false
            // Strictly use dedicated release upload keystore when configured; NEVER fall back to debug signing
            if (hasReleaseSigningConfig) {
                signingConfig = signingConfigs.getByName("release")
            }
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    sourceSets {
        getByName("minifiedTest") {
            java.srcDir("src/debug/java")
            res.srcDir("src/debug/res")
            manifest.srcFile("src/debug/AndroidManifest.xml")
        }
    }
    buildFeatures {
        buildConfig = true
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_11
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    implementation("androidx.work:work-runtime-ktx:2.12.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.1")
    implementation("com.google.firebase:firebase-messaging:24.1.1")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))

// Automatically activate Firebase google-services resource generation when google-services.json is placed in app/.
// Fail-closed test Firebase guardrails:
// - Production Firebase (`dela-3e545`) is NEVER permitted in `debug` or `testMinified` (`com.dela.app.test`) APKs.
// - A dedicated test Firebase project may optionally be placed in `src/debug/google-services.json`
//   (and/or `src/testMinified/google-services.json`) ONLY if its package is `com.dela.app.test` and its
//   project_id is NOT `dela-3e545`.
val prodFirebaseProjectId = "dela-3e545"
fun validateDedicatedTestGoogleServices(gsFile: java.io.File): Boolean {
    if (!gsFile.exists() || !gsFile.isFile) return false
    val raw = gsFile.readText(Charsets.UTF_8)
    if (raw.contains(prodFirebaseProjectId, ignoreCase = true)) {
        throw GradleException(
            "SAFETY GUARD: ${gsFile.path} references production Firebase project '$prodFirebaseProjectId'. " +
                "Use a dedicated test Firebase project for com.dela.app.test."
        )
    }
    if (!raw.contains("\"com.dela.app.test\"")) {
        throw GradleException(
            "SAFETY GUARD: ${gsFile.path} does not target test package 'com.dela.app.test'."
        )
    }
    return true
}
val hasDedicatedDebugTestGs = validateDedicatedTestGoogleServices(file("src/debug/google-services.json"))
val hasDedicatedMinifiedTestGs = validateDedicatedTestGoogleServices(file("src/minifiedTest/google-services.json"))

if (file("google-services.json").exists() || hasDedicatedDebugTestGs || hasDedicatedMinifiedTestGs) {
    apply(plugin = "com.google.gms.google-services")
}
tasks.configureEach {
    val lower = name.lowercase()
    if (lower.contains("googleservices")) {
        if (lower.contains("debug") && !hasDedicatedDebugTestGs) {
            enabled = false
        }
        if (lower.contains("minifiedtest") && !hasDedicatedMinifiedTestGs) {
            enabled = false
        }
    }
}
