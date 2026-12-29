//! Registry-specific job commands and program/argument pairs.
use super::{regex, Registry};
use regex::Regex;
use std::sync::LazyLock;

static NPM_JOB: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"\b(?:npm|pnpm)\s+(?:-r\s+|--recursive\s+)?(?:stage\s+)?publish\b|\byarn\s+npm\s+publish\b|\bchangeset\s+publish\b|changesets/action/publish@|JS-DevTools/npm-publish",
    )
});
static CRATES_JOB: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"\bcargo\s+(?:\+\S+\s+)?(?:workspaces\s+|ws\s+)?publish\b|katyo/publish-crates")
});
static PYPI_JOB: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"pypa/gh-action-pypi-publish|\b(?:python(?:3(?:\.\d+)?)?\s+-m\s+)?twine\s+upload\b|\b(?:uv|poetry|hatch|flit|pdm)\s+publish\b",
    )
});
static NPM_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\b(?:npm|pnpm|yarn)\b"));
static CARGO_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\bcargo\b"));
static PYPI_PROGRAM: LazyLock<Regex> =
    LazyLock::new(|| regex(r"\b(?:twine|uv|poetry|hatch|flit|pdm)\b"));
static PUBLISH_ARGUMENT: LazyLock<Regex> = LazyLock::new(|| regex(r#"["'`]publish["'`]"#));
static UPLOAD_ARGUMENT: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"["'`](?:upload|publish)["'`]"#));

static RUBYGEMS_JOB: LazyLock<Regex> =
    LazyLock::new(|| regex(r"\bgem\s+push\b|rubygems/release-gem"));
static NUGET_JOB: LazyLock<Regex> =
    LazyLock::new(|| regex(r"\bdotnet\s+nuget\s+push\b|PRM_NUGET_OIDC|\bnuget\s+push\b"));
static JSR_JOB: LazyLock<Regex> = LazyLock::new(|| regex(r"\b(?:deno|jsr)\s+publish\b"));
static MAVEN_JOB: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?:\./|\b)mvnw?\s+(?:-\S+\s+)*deploy\b|(?:\./|\b)(?:gradlew?|(?:bash\s+)?[\w./-]*gradle[\w-]*\.sh)\s+(?:-\S+\s+)*publish(?:ToMavenCentral|AndReleaseToMavenCentral|AllPublicationsTo\w+|ToSonatype)?\b",
    )
});
static VSCE_JOB: LazyLock<Regex> = LazyLock::new(|| regex(r"\bvsce\s+publish\b"));
static OVSX_JOB: LazyLock<Regex> = LazyLock::new(|| regex(r"\bovsx\s+publish\b"));
static CHROME_JOB: LazyLock<Regex> =
    LazyLock::new(|| regex(r"chrome-webstore-upload|chrome-web-store|chromewebstore"));
static DOCKER_JOB: LazyLock<Regex> =
    LazyLock::new(|| regex(r"docker/login-action|\bdocker\s+(?:login|push)\b"));
static GEM_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\bgem\b"));
static NUGET_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\b(?:dotnet|nuget)\b"));
static JSR_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\b(?:deno|jsr)\b"));
static VSCE_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\bvsce\b"));
static OVSX_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\bovsx\b"));
static MAVEN_PROGRAM: LazyLock<Regex> = LazyLock::new(|| regex(r"\b(?:mvnw?|gradlew?)\b"));
static PUSH_ARGUMENT: LazyLock<Regex> = LazyLock::new(|| regex(r#"["'`]push["'`]"#));
static DEPLOY_ARGUMENT: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"["'`](?:deploy|publish\w*)["'`]"#));

pub(super) fn job_pattern(registry: Registry) -> Option<&'static Regex> {
    match registry {
        Registry::Npm => Some(&NPM_JOB),
        Registry::CratesIo => Some(&CRATES_JOB),
        Registry::PyPi => Some(&PYPI_JOB),
        Registry::RubyGems => Some(&RUBYGEMS_JOB),
        Registry::NuGet => Some(&NUGET_JOB),
        Registry::Jsr => Some(&JSR_JOB),
        Registry::MavenCentral => Some(&MAVEN_JOB),
        Registry::VsCodeMarketplace => Some(&VSCE_JOB),
        Registry::OpenVsx => Some(&OVSX_JOB),
        Registry::ChromeWebStore => Some(&CHROME_JOB),
        Registry::DockerHub => Some(&DOCKER_JOB),
        _ => None,
    }
}

pub(super) fn script_pattern(registry: Registry) -> Option<(&'static Regex, &'static Regex)> {
    match registry {
        Registry::Npm => Some((&NPM_PROGRAM, &PUBLISH_ARGUMENT)),
        Registry::CratesIo => Some((&CARGO_PROGRAM, &PUBLISH_ARGUMENT)),
        Registry::PyPi => Some((&PYPI_PROGRAM, &UPLOAD_ARGUMENT)),
        Registry::RubyGems => Some((&GEM_PROGRAM, &PUSH_ARGUMENT)),
        Registry::NuGet => Some((&NUGET_PROGRAM, &PUSH_ARGUMENT)),
        Registry::Jsr => Some((&JSR_PROGRAM, &PUBLISH_ARGUMENT)),
        Registry::MavenCentral => Some((&MAVEN_PROGRAM, &DEPLOY_ARGUMENT)),
        Registry::VsCodeMarketplace => Some((&VSCE_PROGRAM, &PUBLISH_ARGUMENT)),
        Registry::OpenVsx => Some((&OVSX_PROGRAM, &PUBLISH_ARGUMENT)),
        _ => None,
    }
}
