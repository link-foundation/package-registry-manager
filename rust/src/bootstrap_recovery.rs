//! Bootstrap owner-setup failures are prerequisites, separate from OIDC rejection.
use regex::Regex;
use std::collections::BTreeMap;

/// Successful npm CLI lines bind generated names to their actual release versions.
#[must_use]
pub fn published_versions(source: &str, names: &[String]) -> BTreeMap<String, String> {
    publication_lines(source, names).into_iter().collect()
}

/// Keep duplicate entries so run evidence can reject conflicting versions.
#[must_use]
pub fn publication_lines(source: &str, names: &[String]) -> Vec<(String, String)> {
    let pattern = Regex::new(
        r"(?:^|\s)(?:\+|Published)\s+((?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*)@([0-9][0-9A-Za-z.+-]*)(?:\s|$)",
    )
    .expect("regex");
    source
        .lines()
        .flat_map(|line| pattern.captures_iter(line))
        .filter(|capture| names.iter().any(|name| name == &capture[1]))
        .map(|capture| (capture[1].into(), capture[2].into()))
        .collect()
}

/// Extract all exact missing names from the npm owner-setup diagnostic.
#[must_use]
pub fn bootstrap_names(log: &str) -> Vec<String> {
    bootstrap_for(log, None)
}
static FIRST_PUBLICATION: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
    Regex::new(r"npm trusted publisher verification failed for ((?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*) \(HTTP 404\)\. The package is unavailable publicly\. A maintainer must publish the first\b").expect("diagnostic")
});
pub(crate) fn first_publication_failure(log: &str, name: &str) -> bool {
    FIRST_PUBLICATION.captures_iter(log).any(|m| &m[1] == name)
}
/// Bind first-publish diagnostics to the selected package and workflow.
#[must_use]
pub fn bootstrap_for(log: &str, expected: Option<(&str, &str)>) -> Vec<String> {
    let diagnostic =
        Regex::new(r"(?i)npm owner setup required for ([^:\n]+):|npm has no package (\S+) yet\b")
            .expect("regex");
    let valid = Regex::new(r"^(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*$").expect("regex");
    let mut names = Vec::new();
    for m in FIRST_PUBLICATION.captures_iter(log) {
        if expected.is_none_or(|(name, file)| name == &m[1] && !file.is_empty())
            && !names.iter().any(|n| n == &m[1])
        {
            names.push(m[1].to_owned());
        }
    }
    for m in Regex::new(r"Publish ((?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*) manually once, then configure npm trusted publishing for ([\w.-]+\.ya?ml)\b").expect("regex").captures_iter(log){
        if expected.is_none_or(|(name,file)|name==&m[1]&&file==&m[2])&&!names.iter().any(|n|n==&m[1]){names.push(m[1].to_owned());}
    }
    for capture in diagnostic.captures_iter(log) {
        for name in capture
            .get(1)
            .or_else(|| capture.get(2))
            .expect("matched diagnostic")
            .as_str()
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
        {
            if !valid.is_match(name) {
                return Vec::new();
            }
            if !names.iter().any(|s| s == name) {
                names.push(name.to_owned());
            }
        }
    }
    names
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separates_bootstrap_from_unrelated_build_failures() {
        assert_eq!(
            bootstrap_names("npm has no package @org/ui yet"),
            ["@org/ui"]
        );
        assert_eq!(
            bootstrap_names("npm owner setup required for root, @org/alias: first publish"),
            ["root", "@org/alias"]
        );
        assert_eq!(
            bootstrap_names("build failed"),
            [] as [std::string::String; 0]
        );
        assert_eq!(
            bootstrap_names("npm owner setup required for ../../bad: first publish"),
            [] as [std::string::String; 0]
        );
    }
    #[test]
    fn release_versions_are_bound_to_each_actual_name() {
        let versions = published_versions(
            "+ root@2.0.0\n✅ Published @org/alias@2.0.1 to npm\n",
            &["root".into(), "@org/alias".into()],
        );
        assert_eq!(versions["root"], "2.0.0");
        assert_eq!(versions["@org/alias"], "2.0.1");
    }
}

#[cfg(test)]
mod first_publication {
    #[test]
    fn first_version_requires_exact_package() {
        let message="npm trusted publisher verification failed for @org/server (HTTP 404). The package is unavailable publicly. A maintainer must publish the first public version";
        let names = |log| super::bootstrap_for(log, Some(("@org/server", "server.yml")));
        assert_eq!(names(message), ["@org/server"]);
        assert_eq!(names("HTTP 404"), Vec::<String>::new());
        assert_eq!(
            names(&message.replace("server", "other")),
            Vec::<String>::new()
        );
    }
    #[test]
    fn diagnostic_requires_both_identifiers() {
        let log = "Publish git-hosting-sync manually once, then configure npm trusted publishing for test.yml";
        let names = |name, workflow| super::bootstrap_for(log, Some((name, workflow)));
        assert_eq!(names("git-hosting-sync", "test.yml"), ["git-hosting-sync"]);
        assert_eq!(names("git-hosting-sync", "other.yml"), Vec::<String>::new());
        assert_eq!(names("other", "test.yml"), Vec::<String>::new());
    }
}
