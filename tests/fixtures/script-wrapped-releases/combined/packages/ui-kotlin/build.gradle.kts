plugins { kotlin("multiplatform") version "1.9.25" }
kotlin { jvm() }
plugins { id("com.vanniktech.maven.publish") version "0.29.0" }
mavenPublishing {
    coordinates("io.github.link-foundation.kotlin", "ui-kotlin", "0.1.0")
    publishToMavenCentral()
    signAllPublications()
}
