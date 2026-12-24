plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val hasReleaseKey = System.getenv("ED22_KEYSTORE") != null
val modelFile = file("src/main/assets/nsfw_mobilenet_v2_224.tflite")

android {
    namespace = "org.ed22.web22"
    compileSdk = 35

    defaultConfig {
        applicationId = "org.ed22.web22"
        minSdk = 26
        targetSdk = 35
        // CI sets these (versionCode = workflow run number); local builds use 1 / "<base>.0-local".
        versionCode = System.getenv("WEB22_VERSION_CODE")?.toIntOrNull() ?: 1
        versionName = System.getenv("WEB22_VERSION_NAME") ?: "${project.property("web22.versionBase")}.0-local"
    }

    signingConfigs {
        create("release") {
            if (hasReleaseKey) {
                storeFile = file(System.getenv("ED22_KEYSTORE"))
                storePassword = System.getenv("ED22_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ED22_KEY_ALIAS")
                keyPassword = System.getenv("ED22_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Without a district keystore the release APK is signed with the debug key (fine for testing only).
            signingConfig = signingConfigs.getByName(if (hasReleaseKey) "release" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
    androidResources { noCompress += "tflite" } // the model is memory-mapped from the APK
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    implementation("androidx.webkit:webkit:1.12.1") // addDocumentStartJavaScript: window.ed22 before ed22.org page scripts
    implementation("org.tensorflow:tensorflow-lite:2.16.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
}

// Refuse to build a release without the NSFW model unless explicitly allowed.
tasks.configureEach {
    if (name == "preReleaseBuild") doFirst {
        if (!modelFile.exists() && !project.hasProperty("allowNoModel"))
            throw GradleException("Missing ${modelFile.name}. Run scripts/convert_model.py (see README) or pass -PallowNoModel.")
    }
}
