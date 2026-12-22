plugins {
    kotlin("multiplatform") version "2.5.0"
    id("com.android.kotlin.multiplatform.library") version "9.5.3"
    id("com.vanniktech.maven.publish") version "0.37.0"
}

kotlin {
    jvm("desktop")
    android {
        namespace = "io.github.linkfoundation.ui"
        compileSdk = 36
        minSdk = 21
    }
    js() {
        browser()
    }
}

mavenPublishing {
    coordinates("foundation.link.ui", "ui-kotlin", "0.1.0")
}
