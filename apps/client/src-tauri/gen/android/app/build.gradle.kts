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
        System.getenv("PANE_KEYSTORE_PROPERTIES")?.takeIf { it.isNotBlank() }?.let { file(it) },
        file("${System.getProperty("user.home")}/.pane-keys/keystore.properties"),
        file("keystore.properties"),
    )
    val existing = candidatePaths.firstOrNull { it.exists() && it.isFile }
    if (existing != null) {
        existing.inputStream().use { load(it) }
    }
}

val releaseStoreFilePath = System.getenv("PANE_RELEASE_STORE_FILE")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("storeFile")?.takeIf { it.isNotBlank() }
val releaseStorePassword = System.getenv("PANE_RELEASE_STORE_PASSWORD")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("storePassword")?.takeIf { it.isNotBlank() }
val releaseKeyAlias = System.getenv("PANE_RELEASE_KEY_ALIAS")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("keyAlias")?.takeIf { it.isNotBlank() }
val releaseKeyPassword = System.getenv("PANE_RELEASE_KEY_PASSWORD")?.takeIf { it.isNotBlank() }
    ?: releaseKeystoreProperties.getProperty("keyPassword")?.takeIf { it.isNotBlank() }

val hasReleaseSigningConfig = releaseStoreFilePath != null &&
    file(releaseStoreFilePath).exists() &&
    releaseStorePassword != null &&
    releaseKeyAlias != null &&
    releaseKeyPassword != null

val requireReleaseSigning = (project.findProperty("paneRequireReleaseSigning") as? String)
    ?.equals("true", ignoreCase = true) == true ||
    System.getenv("PANE_REQUIRE_RELEASE_SIGNING")?.equals("true", ignoreCase = true) == true
if (requireReleaseSigning && !hasReleaseSigningConfig) {
    throw GradleException(
        "Google Play release signing keystore is not configured. " +
            "Run scripts/generate-android-release-keystore.ps1 first or set PANE_KEYSTORE_PROPERTIES."
    )
}

android {
    compileSdk = 37
    namespace = "com.pane.app"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.pane.app"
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

// Automatically activate Firebase google-services resource generation when google-services.json is placed in app/
// Debug test builds (`com.pane.app.test`) deliberately disable google-services so production Firebase config is NEVER bundled in test APKs.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}
tasks.configureEach {
    if (name.contains("DebugGoogleServices", ignoreCase = true)) {
        enabled = false
    }
}
