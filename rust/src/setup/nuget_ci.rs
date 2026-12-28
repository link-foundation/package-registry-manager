//! Follow current main, causal authentication repairs and exact public consumers.
use super::{
    bail, json_list, json_text, Context, Instant, Regex, Registry, Result, Session, SetupStep,
    StepKind, Value,
};
use crate::github::{GhManager, GithubGateway};
use crate::repository_identity::repository_slug;

/// Job names (or reusable-call segments) whose skip would hide the release.
#[must_use]
pub fn required_jobs(package: &crate::model::Package) -> Vec<String> {
    package
        .workflow_jobs
        .iter()
        .cloned()
        .chain(
            package
                .workflow_callees
                .iter()
                .filter_map(|chain| chain.split(" -> ").last().map(str::to_owned)),
        )
        .filter(|name| !name.is_empty())
        .collect()
}

/// Failed or cancelled jobs always block.
///
/// A skipped job blocks only when it is a
/// required release job (or when the required set is unknown); PR-only reviews
/// and unchanged-component jobs legitimately skip on a push to main.
#[must_use]
pub fn unmet_jobs(jobs: &[Value], required: &[String]) -> Vec<Value> {
    let matches = matches_job;
    let mut unmet: Vec<_> = jobs
        .iter()
        .filter(|job| {
            job["conclusion"] != "success"
                && (job["conclusion"] != "skipped"
                    || required.is_empty()
                    || required.iter().any(|name| matches(job, name)))
        })
        .cloned()
        .collect();
    let mut seen = std::collections::BTreeSet::new();
    for name in required.iter().filter(|name| seen.insert(*name)) {
        if !jobs.iter().any(|job| matches(job, name)) {
            unmet.push(serde_json::json!({"name":name,"conclusion":"missing"}));
        }
    }
    unmet
}

fn relevant_job(job: &Value, auth: bool) -> bool {
    std::iter::once(job)
        .chain(job["steps"].as_array().into_iter().flatten())
        .any(|step| {
            let name = step["name"].as_str().unwrap_or_default().to_lowercase();
            name.split(" / ").any(|segment| {
                segment == "publish"
                    || segment.starts_with("publish (")
                    || segment.contains("publish") && segment.contains("nuget")
            }) || [
                "publish package",
                "pushnuget",
                "pushtonuget",
                "push package",
                "nuget push",
            ]
            .iter()
            .any(|s| name.contains(s))
                || auth
                    && ["authenticate", "api key authentication", "nuget/login"]
                        .iter()
                        .any(|s| name.contains(s))
        })
}

impl Session<'_> {
    #[allow(clippy::future_not_send)] // Refresh activation through the session-local CDP transport.
    pub(super) async fn verify_nuget_release(&mut self) -> Result<()> {
        let slug =
            repository_slug(&self.plan.repository).context("GitHub repository is missing")?;
        let workflow = &self
            .plan
            .oidc_publisher
            .as_ref()
            .context("publisher is missing")?
            .workflow;
        let branch = self
            .release_query(&["api", &format!("repos/{slug}"), "--jq", ".default_branch"])
            .await?;
        let branch = branch.trim();
        let sha = self
            .release_query(&[
                "api",
                &format!("repos/{slug}/commits/{branch}"),
                "--jq",
                ".sha",
            ])
            .await?;
        let sha = sha.trim();
        let mut runs = Vec::new();
        for event in ["push", "workflow_dispatch"] {
            let output = self
                .release_query(&[
                    "run",
                    "list",
                    "--repo",
                    &slug,
                    "--workflow",
                    workflow,
                    "--branch",
                    branch,
                    "--event",
                    event,
                    "--limit",
                    "100",
                    "--json",
                    crate::release_runs::RELEASE_RUN_FIELDS,
                ])
                .await?;
            runs.extend(json_list(&output)?);
        }
        let runs = crate::release_runs::eligible_release_runs(runs, branch);
        let current = runs.iter().find(|run| run["headSha"] == sha);
        let failed = runs.iter().find(|run| run["conclusion"] == "failure");
        let id = if let Some(run) = self.values.get("run_id") {
            Some(run.clone())
        } else if let Some(failed) = failed.filter(|_| {
            self.values.contains_key("verified_recovery_change")
                && current.is_none_or(|run| run["conclusion"] != "success")
        }) {
            let run_id = json_text(&failed["databaseId"]);
            let output = self
                .release_query(&["run", "view", &run_id, "--repo", &slug, "--json", "jobs"])
                .await?;
            let document: Value = serde_json::from_str(&output)?;
            let auth = Regex::new(&format!(
                "(?i){}",
                crate::github::failure_patterns(Some(Registry::NuGet)).join("|")
            ))?;
            let mut causal = Vec::new();
            for job in document["jobs"]
                .as_array()
                .context("jobs are unavailable")?
                .iter()
                .filter(|job| job["conclusion"] == "failure" && relevant_job(job, true))
            {
                let source = self
                    .release_query(&[
                        "run",
                        "view",
                        &run_id,
                        "--repo",
                        &slug,
                        "--job",
                        &json_text(&job["databaseId"]),
                        "--log",
                    ])
                    .await?;
                if auth.is_match(&source) && source.to_lowercase().contains("nuget") {
                    causal.push(job["databaseId"].clone());
                }
            }
            if causal.is_empty() {
                bail!("NuGet settings are verified but no causal authentication failure was established; unrelated CI was not restarted");
            }
            let mut changes =
                vec![serde_json::json!({"kind":"setting","changed":true,"verified":true})];
            let mut request = serde_json::json!({"repo":slug,"workflow":workflow,"runId":failed["databaseId"],"jobIds":causal,"timeout":self.options.wait_timeout.as_millis()});
            if failed["headSha"] != sha {
                let current = current.context("No current run. Verify both saved-release policies and use setup --execute --recover-release VERSION for the selected workflow.")?;
                changes.push(serde_json::json!({"kind":"workflow","changed":true,"verified":true}));
                request["revision"] = serde_json::json!({"ref":branch,"sha":sha});
                request["newRunId"] = current["databaseId"].clone();
            }
            request["changes"] = serde_json::json!(changes);
            request["requiredPermissions"] = serde_json::json!(self
                .plan
                .package
                .workflow_jobs
                .iter()
                .map(|job| serde_json::json!({"job":job,"permission":"id-token","level":"write"}))
                .collect::<Vec<_>>());
            let directory = tempfile::tempdir()?;
            let file = directory.path().join("repair.json");
            std::fs::write(&file, serde_json::to_vec(&request)?)?;
            let result = GhManager
                .call(
                    &[
                        "repair".into(),
                        "verify".into(),
                        file.to_string_lossy().into_owned(),
                        "--timeout".into(),
                        self.options.wait_timeout.as_secs().to_string(),
                    ],
                    None,
                    self.options.repository,
                )
                .await?;
            println!("{}", serde_json::json!({"nuget_ci":result}));
            if result["status"] != "success" {
                bail!(
                    "NuGet repaired CI remains {}; {}",
                    result["status"],
                    result["runUrl"]
                );
            }
            Some(json_text(&result["runId"]))
        } else {
            current.map(|run| json_text(&run["databaseId"]))
        };
        let id = id.context("NuGet current-main release has not executed; PR checks and settings readback do not verify publication")?;
        let deadline = Instant::now() + self.options.wait_timeout;
        let run: Value = loop {
            let output = self
                .release_query(&[
                    "run",
                    "view",
                    &id,
                    "--repo",
                    &slug,
                    "--json",
                    "status,conclusion,headSha,url,attempt,jobs",
                ])
                .await?;
            let run: Value = serde_json::from_str(&output)?;
            if run["status"] == "completed" {
                break run;
            }
            if Instant::now() >= deadline {
                bail!(
                    "NuGet current-main pipeline remains pending: {}",
                    run["url"]
                );
            }
            tokio::time::sleep(self.options.poll_interval).await;
        };
        let jobs = run["jobs"].as_array().context("CI jobs are unavailable")?;
        let mut required = required_jobs(&self.plan.package);
        if !self.plan.package.workflow_jobs.is_empty() && !workflow.contains(['/', '\\']) {
            resolve_labels(
                &self.options.repository,
                workflow,
                &self.plan.package,
                &mut required,
            )?;
        }
        if run["headSha"] != sha
            || run["status"] != "completed"
            || run["conclusion"] != "success"
            || jobs.is_empty()
            || !unmet_jobs(jobs, &required).is_empty()
        {
            bail!(
                "NuGet current-main pipeline has incomplete gates: {}",
                run["url"]
            );
        }
        let mut methods = Vec::new();
        let pkg = &self.plan.package;
        let expected = pkg.version.as_deref();
        let publishing = if pkg.workflow_callees.is_empty() {
            &required[..]
        } else {
            required.get(pkg.workflow_jobs.len()..).unwrap_or_default()
        };
        for job in jobs.iter().filter(|job| {
            job["conclusion"] == "success"
                && if required.is_empty() {
                    relevant_job(job, false)
                } else {
                    let actual = job["name"].as_str().unwrap_or_default();
                    let leaf = actual.rsplit(" / ").next().unwrap_or_default();
                    publishing
                        .iter()
                        .any(|key| actual.eq_ignore_ascii_case(key) || matches_segment(leaf, key))
                        && (pkg.workflow_jobs.is_empty()
                            || required
                                .iter()
                                .take(pkg.workflow_jobs.len())
                                .any(|key| matches_job(job, key)))
                }
        }) {
            let source = self
                .release_query(&[
                    "run",
                    "view",
                    &id,
                    "--repo",
                    &slug,
                    "--job",
                    &json_text(&job["databaseId"]),
                    "--log",
                ])
                .await?;
            if let Some(version) = expected {
                let log = source.to_lowercase();
                let marker =
                    format!("pushing {}.{version}.nupkg to 'https://", pkg.name).to_lowercase();
                if log.contains("run nuget/login@")
                    && log.contains("dotnet nuget push")
                    && log
                        .lines()
                        .filter(|s| s.contains("pushing ") && s.contains(".nupkg"))
                        .count()
                        == 1
                    && log.lines().any(|s| {
                        ["api.nuget.org/", "www.nuget.org/"]
                            .iter()
                            .any(|host| s.contains(&format!("{marker}{host}")))
                    })
                    && log.contains("your package was pushed.")
                    && ![
                        "already exists",
                        "conflict",
                        "skipping duplicate",
                        "login failed",
                    ]
                    .iter()
                    .any(|s| log.contains(s))
                {
                    methods.push(serde_json::json!({"job":job["name"],"evidence":{"selected_method":"trusted-publishing","package_id":pkg.name,"version":version,"publication":"accepted"}}));
                }
            }
            for line in source.lines() {
                if let Some(start) = line.find('{') {
                    if let Ok(evidence) = serde_json::from_str::<Value>(&line[start..]) {
                        if evidence["publication"] == "accepted"
                            && evidence["package_id"].as_str().is_some_and(|name| {
                                name.eq_ignore_ascii_case(&self.plan.package.name)
                            })
                            && evidence["version"].as_str().is_some_and(|version| {
                                expected.is_none_or(|v| v == version)
                                    && version.as_bytes().first().is_some_and(u8::is_ascii_digit)
                                    && version
                                        .bytes()
                                        .all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c))
                            })
                            && matches!(
                                evidence["selected_method"].as_str(),
                                Some("trusted-publishing" | "token-fallback")
                            )
                        {
                            methods
                                .push(serde_json::json!({"job":job["name"],"evidence":{"selected_method":evidence["selected_method"],"package_id":pkg.name,"version":evidence["version"],"publication":"accepted"}}));
                        }
                    }
                }
            }
        }
        if methods.is_empty() {
            bail!("NuGet authentication method and actual upload are unverified; use the reviewed publication controller in current-main CI");
        }
        let fresh = self
            .release_query(&[
                "api",
                &format!("repos/{slug}/commits/{branch}"),
                "--jq",
                ".sha",
            ])
            .await?;
        if fresh.trim() != sha {
            bail!("main advanced during NuGet verification; follow its new run before claiming completion");
        }
        let versions: std::collections::BTreeSet<_> = methods
            .iter()
            .filter_map(|method| method["evidence"]["version"].as_str())
            .collect();
        if versions.len() != 1 {
            bail!("NuGet actual released version is ambiguous");
        }
        let version = *versions
            .first()
            .context("exact NuGet public version is unresolved")?;
        let directory = tempfile::tempdir()?;
        let file = directory.path().join("verify-nuget.py");
        std::fs::write(&file, include_str!("../nuget-publish.py"))?;
        let result = self
            .capture(
                &SetupStep::new(
                    "verify-public-nuget",
                    "Verify exact NuGet public consumer",
                    StepKind::Check,
                    "Download and restore/build the exact public package.",
                )
                .command(
                    "python3",
                    &[
                        &file.to_string_lossy(),
                        if pkg.manifest.to_lowercase().ends_with(".nuspec") {
                            "--verify-native"
                        } else {
                            "--verify-public"
                        },
                        &self.plan.package.name,
                        version,
                    ],
                )
                .cwd("."),
            )
            .await?;
        if result.code != 0 {
            bail!("exact NuGet public download and consumer restore/build remain unverified");
        }
        if let Some(policy) = self.values.get("temporary_nuget") {
            let expected: Value = serde_json::from_str(policy)?;
            let fresh = self.inspect_nuget(&expected, true).await?;
            let activation = crate::nuget_policy::state(
                fresh["policies"]
                    .as_array()
                    .context("missing policy readback")?,
                &expected,
                fresh["username"].as_str().unwrap_or_default(),
            )?;
            println!("{}", serde_json::json!({"nuget_policy":activation}));
            if activation["verified"] != true {
                bail!("NuGet permanent activation remains unverified after publication");
            }
        }
        println!(
            "{}",
            serde_json::json!({"status":"verified","url":run["url"],"ci":{"run_id":id,"attempt":run["attempt"],"sha":sha,"jobs":jobs,"authentication":methods},"public_version":version,"consumer":if self.plan.package.manifest.to_lowercase().ends_with(".nuspec"){"native-archive-verified"}else{"passed"}})
        );
        self.values
            .insert("nuget_release_verified".into(), "true".into());
        Ok(())
    }
}

fn resolve_labels(
    root: &std::path::Path,
    workflow: &str,
    pkg: &crate::model::Package,
    required: &mut [String],
) -> Result<()> {
    let mut docs = std::collections::BTreeMap::<&str, Value>::new();
    for (index, key) in required.iter_mut().enumerate() {
        let file = index
            .checked_sub(pkg.workflow_jobs.len())
            .and_then(|i| pkg.workflow_callees.get(i))
            .and_then(|chain| chain.rsplit(" -> ").nth(1))
            .unwrap_or(workflow);
        if file.contains(['/', '\\'])
            || !matches!(
                std::path::Path::new(file)
                    .extension()
                    .and_then(std::ffi::OsStr::to_str),
                Some("yml" | "yaml")
            )
        {
            bail!("Invalid publishing workflow");
        }
        let doc = match docs.entry(file) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let path = root.join(".github/workflows").join(file);
                entry.insert(serde_saphyr::from_str(&std::fs::read_to_string(path)?)?)
            }
        };
        if let Some(label) = doc["jobs"][key.as_str()]["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
        {
            label.clone_into(key);
        }
    }
    Ok(())
}

fn matches_segment(segment: &str, name: &str) -> bool {
    static MATRIX: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"\$\{\{\s*matrix\.[\w.-]+\s*\}\}").expect("matrix expression")
    });
    let segment = segment.trim();
    if segment.eq_ignore_ascii_case(name)
        || segment
            .split(" (")
            .next()
            .unwrap_or_default()
            .eq_ignore_ascii_case(name)
    {
        return true;
    }
    let parts: Vec<_> = MATRIX.split(name).map(regex::escape).collect();
    if parts.len() < 2 || parts.iter().all(|part| part.trim().is_empty()) {
        return false;
    }
    Regex::new(&format!("(?i)^{}$", parts.join(".+"))).is_ok_and(|re| re.is_match(segment))
}

fn matches_job(job: &Value, name: &str) -> bool {
    let actual = job["name"].as_str().unwrap_or_default();
    actual.eq_ignore_ascii_case(name)
        || actual
            .split(" / ")
            .any(|segment| matches_segment(segment, name))
}
