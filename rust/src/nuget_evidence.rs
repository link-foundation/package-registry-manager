//! Classify individual `NuGet` steps without treating a job title as evidence.
use serde_json::{json, Value};

/// Targeted review plan for an unproven verification gate.
pub const REMEDIATION: &str = "PackageVerify blocked the release. Push permission and the provider reason are unknown. Do not repeat the probe, rotate, widen or derive a key. Review prepare-release.yml and restrict scripts/check-nuget.sh to the static-key path. After OIDC login, skip verifykey against old versions. Keep fail-closed NuGet/login, exact publisher and package checks, validated artifact push, public version download and consumer tests. Update experiments/release-automation/test_workflow.py and changelog.d/README.md together. After review, check the new head for queued runs and the exact saved version. Only if both are absent, resume setup --execute --registry nuget --package ID --recover-release VERSION.";

/// Preserve exchange success even if a subsequent verification request failed.
#[must_use]
pub fn stages(jobs: &[Value], log: &str) -> Value {
    let mut result = json!({"exchange":"unknown","package_verify":"unknown","push":"unknown"});
    for job in jobs {
        let steps = job["steps"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|step| Some((step["name"].as_str()?, step["conclusion"].as_str()?)));
        let failed = job["failed_steps"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|name| Some((name.as_str()?, "failure")));
        for (name, status) in steps.chain(failed) {
            if !matches!(status, "success" | "failure") {
                continue;
            }
            let name = name.to_lowercase();
            if ["push scope", "verifykey", "packageverify", "check-nuget"]
                .iter()
                .any(|s| name.contains(s))
            {
                result["package_verify"] = json!(status);
            } else if [
                "nuget/login",
                "trusted publishing",
                "nuget token exchange",
                "log in to nuget",
            ]
            .iter()
            .any(|s| name.contains(s))
            {
                result["exchange"] = json!(status);
            } else if name.contains("check api key authentication") && status == "failure" {
                result["authentication"] = json!(status);
            }
        }
    }
    if regex::Regex::new(r"(?i)Token exchange failed \(HTTP (?:401|403)\)")
        .expect("exchange")
        .is_match(log)
    {
        result["exchange"] = json!("failure");
        if let Some(found) = regex::Regex::new(
            r#"(?i)Workflow mismatch for policy [^\n]*?actual ['"]([\w.-]+\.ya?ml)['"]"#,
        )
        .expect("workflow")
        .captures(log)
        {
            result["actual_workflow"] = json!(&found[1]);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_step_evidence() {
        let log="Token exchange failed (HTTP 401) at https://www.nuget.org/api/v2/token. Workflow mismatch for policy 'a': expected 'a.yml', actual 'prepare-release.yml'.";
        let pattern = regex::Regex::new(&format!(
            "(?i){}",
            crate::github::failure_patterns(Some(crate::Registry::NuGet)).join("|")
        ))
        .unwrap();
        assert!(pattern.is_match(log));
        assert!(!pattern.is_match("HTTP 401 Unauthorized"));
        assert_eq!(stages(&[], log)["actual_workflow"], "prepare-release.yml");
        let jobs = [
            json!({"name":"prepare-release / authenticate","conclusion":"failure","steps":[{"name":"Check Trusted Publishing before saving a release","conclusion":"success"},{"name":"Require a successful NuGet token exchange","conclusion":"success"},{"name":"Check package push scope before saving a release","conclusion":"failure"}]}),
        ];
        assert_eq!(
            stages(&jobs, ""),
            json!({"exchange":"success","package_verify":"failure","push":"unknown"})
        );
        assert_eq!(stages(&[], "")["exchange"], "unknown");
    }
}
