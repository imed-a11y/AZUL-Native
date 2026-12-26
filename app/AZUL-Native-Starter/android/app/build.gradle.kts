plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.google.gms.google-services")
}

android {
    signingConfigs {
        create("azulPermanent") {
            val signingStorePath = System.getenv("AZUL_UPLOAD_KEYSTORE_FILE")
            if (!signingStorePath.isNullOrBlank()) {
                storeFile = file(signingStorePath)
                storePassword = System.getenv("AZUL_UPLOAD_STORE_PASSWORD")
                keyAlias = System.getenv("AZUL_UPLOAD_KEY_ALIAS")
                keyPassword = System.getenv("AZUL_UPLOAD_KEY_PASSWORD")
            }
        }
    }

    namespace = "com.azul.app"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.azul.app"
        minSdk = 26
        targetSdk = 35
        versionCode = 9
        versionName = "1.0.6"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    buildTypes {
        getByName("debug") {
            signingConfig = signingConfigs.getByName("azulPermanent")
        }
    }
}

dependencies {
    // The app is a native WebView shell; no unused Compose/network stacks are packaged.
    implementation("androidx.activity:activity-ktx:1.10.0")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.credentials:credentials:1.5.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.5.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging")
}
