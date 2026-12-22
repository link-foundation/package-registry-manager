plugins { kotlin("multiplatform") version "2.5.0" }
kotlin { jvm() }
plugins { id("com.vanniktech.maven.publish") version "0.37.0" }
mavenPublishing {
    coordinates("io.github.link-foundation.kotlin", "ui-kotlin", "0.1.0")
    publishToMavenCentral()
    signAllPublications()
}
