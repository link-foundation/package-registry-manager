//! Default-branch release filtering and failed publishing-job recognition.

use regex::Regex;
use serde_json::Value;

/// Fields needed to select, report and safely retry a release run.
pub const RELEASE_RUN_FIELDS: &str =
    "databaseId,attempt,conclusion,status,url,headSha,headBranch,event,createdAt";

/// Filter out PRs and other branches, deduplicate events, and sort newest first.
#[must_use]
pub fn eligible_release_runs(runs: Vec<Value>, branch: &str) -> Vec<Value> {
    let mut unique = std::collections::BTreeMap::new();
    for run in runs {
        if run["headBranch"] == branch
            && matches!(run["event"].as_str(), Some("push" | "workflow_dispatch"))
        {
            unique.insert(run["databaseId"].to_string(), run);
        }
    }
    let mut runs: Vec<_> = unique.into_values().collect();
    runs.sort_by(|left, right| {
        right["createdAt"]
            .as_str()
            .cmp(&left["createdAt"].as_str())
            .then_with(|| {
                right["databaseId"]
                    .as_u64()
                    .cmp(&left["databaseId"].as_u64())
            })
    });
    runs
}

pub(crate) fn npm_preflight(job: &Value) -> bool {
    job["conclusion"] == "failure"
        && job["name"] == "Verify npm trusted publisher"
        && job["steps"].as_array().is_some_and(|steps| {
            steps.iter().any(|step| {
                step["conclusion"] == "failure" && step["name"] == "Run node scripts/setup-npm.mjs"
            })
        })
}

/// Only failed publish/preflight jobs or failed publishing steps qualify.
#[must_use]
pub fn failed_publishing_job(jobs: &Value) -> bool {
    let name = Regex::new(r"(?i)(?:^|[^a-z])(?:publish(?:ing)?|preflight|check API key authentication|prepare-release / authenticate)(?:[^a-z]|$)")
        .expect("valid publishing job pattern");
    jobs.as_array().is_some_and(|jobs| {
        jobs.iter().any(|job| {
            job["conclusion"] == "failure"
                && (npm_preflight(job)
                    || name.is_match(job["name"].as_str().unwrap_or_default())
                    || job["steps"].as_array().is_some_and(|steps| {
                        steps.iter().any(|step| {
                            step["conclusion"] == "failure"
                                && name.is_match(step["name"].as_str().unwrap_or_default())
                        })
                    }))
        })
    })
}

/// Bound job reads independently of history length or server-side filtering.
pub const MAX_JOB_READS: usize = 4;

/// A completed publication supersedes failures, even if a later smoke test failed.
#[must_use]
pub fn published(jobs: &[Value]) -> bool {
    let publish = Regex::new(r"(?i)\b(?:publish(?:ing)?|release)\b").expect("publish job");
    let checks = Regex::new(r"(?i)preflight|check|preview|dry.run").expect("check job");
    let upload = Regex::new(r"(?i)\b(?:publish(?:ing)?|deploy|upload|push)\b").expect("upload");
    let setup = Regex::new(r"(?i)artifact|setup|install|cache|smoke").expect("setup");
    let completed = |job: &Value| {
        job["conclusion"] == "success"
            && job["name"]
                .as_str()
                .is_some_and(|name| publish.is_match(name) && !checks.is_match(name))
    };
    jobs.iter().any(|job| {
        let Some(steps) = job["steps"].as_array().filter(|s| !s.is_empty()) else {
            return completed(job);
        };
        let mut uploads = steps
            .iter()
            .filter(|s| {
                s["name"].as_str().is_some_and(|name| {
                    upload.is_match(name) && !checks.is_match(name) && !setup.is_match(name)
                })
            })
            .peekable();
        if uploads.peek().is_some() {
            uploads.any(|s| s["conclusion"] == "success")
        } else {
            steps.iter().any(completed)
        }
    })
}

/// Cap job discovery even if a server ignores pagination parameters.
pub fn job_candidates(runs: &[Value]) -> impl Iterator<Item = &Value> {
    runs.iter().take(MAX_JOB_READS)
}
