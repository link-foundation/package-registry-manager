# Gradle publication regression fixtures

Downloaded read-only from Maven Central (`repo.maven.apache.org`) on 2026-11-06.
The links use the Cloud Storage mirror to avoid shared CI rate limits. Both
files match the original downloads byte for byte.

- [links-notation-kotlin 0.31.0 root metadata](https://maven-central.storage-download.googleapis.com/maven2/io/github/link-foundation/links-notation-kotlin/0.31.0/links-notation-kotlin-0.31.0.module)
- [links-notation-kotlin-jvm 0.31.0 platform metadata](https://maven-central.storage-download.googleapis.com/maven2/io/github/link-foundation/links-notation-kotlin-jvm/0.31.0/links-notation-kotlin-jvm-0.31.0.module)

The root has inline files and repeated `available-at` references with string
`module` values. The JVM component identifies the owning root and links back via
`component.url`. Tests select its JVM variants, then independently remove a
required platform/binary or corrupt exact coordinates. The unmodified root is
also used by the read-only live verification experiment. No artifact is uploaded.

`missing-platform.json` defines the second scenario: the root remains present
and still requires JVM, but the exact referenced platform module returns 404.
The verifier must report `partial` without dropping that configured platform.
