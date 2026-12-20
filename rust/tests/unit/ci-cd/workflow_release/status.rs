use super::{job_block, release_workflow, workflow_job_names};

/// Regression test for issue #100 (1):
/// <https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/100>
/// `always()` runs a job even when the workflow run is cancelled, which is the exact
/// opposite of what `!cancelled()` expresses. Combining them makes `!cancelled()` dead
/// weight while reading as if cancellation still stopped the job. The terminal status
/// observer also uses `!cancelled()`: it sees individual cancelled dependencies, but
/// does not repaint a whole workflow run that a user or concurrency policy cancelled.
#[test]
fn release_workflow_never_combines_always_with_not_cancelled() {
    let workflow = release_workflow();

    assert_eq!(
        workflow.matches("always() && !cancelled()").count(),
        0,
        "always() && !cancelled() is self-contradictory; use !cancelled() alone"
    );
    assert_eq!(
        workflow.matches("always()").count(),
        0,
        "the terminal observer must not run after a whole-run cancellation"
    );
    assert!(job_block(&workflow, "pipeline-status").contains("if: ${{ !cancelled() }}"));
    assert!(
        workflow.contains("!cancelled()"),
        "conditional jobs should still be guarded by !cancelled()"
    );
    // A bare leading `!` is a YAML tag indicator, so single-line guards must be wrapped
    // in `${{ }}` (block scalars `if: |` are fine).
    assert!(
        !workflow.contains("if: !cancelled()"),
        "single-line !cancelled() guards must be wrapped in ${{ }} to stay valid YAML"
    );
}

/// Regression test for issue #118: every job must feed the terminal observer, or a
/// timeout in an omitted job can still leave the workflow with a grey cancelled result.
#[test]
fn pipeline_status_gate_covers_every_other_job() {
    let workflow = release_workflow();
    let job_names = workflow_job_names(&workflow);
    let gate = job_block(&workflow, "pipeline-status");

    assert_eq!(job_names.last(), Some(&"pipeline-status"));
    assert!(gate.contains("bash scripts/check-pipeline-status.sh"));
    assert!(gate.contains("NEEDS_JSON: ${{ toJSON(needs) }}"));
    assert!(gate.contains("github.ref == 'refs/heads/main' && github.event_name == 'push'"));

    let needs = gate
        .split("needs:")
        .nth(1)
        .expect("pipeline-status should declare needs")
        .split("steps:")
        .next()
        .expect("pipeline-status needs block");
    for job_name in job_names {
        if job_name != "pipeline-status" {
            assert!(
                needs
                    .lines()
                    .any(|line| line.trim() == format!("- {job_name}")),
                "pipeline-status does not need {job_name}"
            );
        }
    }
}

/// Exercise the policy over every relevant upstream conclusion instead of only
/// asserting on workflow text.
#[cfg(unix)]
#[test]
fn pipeline_status_script_handles_all_conclusions() {
    /// (case name, `NEEDS_JSON`, `IS_MAIN`, extra env, expected success)
    type StatusCase<'a> = (&'a str, &'a str, &'a str, &'a [(&'a str, &'a str)], bool);
    // Main jobs never cancel each other. Only PR synchronize jobs may be
    // superseded, so do not inherit the event that invoked this test.
    let cases: [StatusCase; 6] = [
        (
            "success",
            r#"{"test":{"result":"success"},"docs":{"result":"skipped"}}"#,
            "true",
            &[],
            true,
        ),
        (
            "failure",
            r#"{"test":{"result":"failure"}}"#,
            "false",
            &[],
            false,
        ),
        (
            "cancelled on main",
            r#"{"test":{"result":"cancelled"}}"#,
            "true",
            &[],
            false,
        ),
        (
            "cancelled off main without a proven supersede",
            r#"{"test":{"result":"cancelled"}}"#,
            "false",
            &[],
            false,
        ),
        (
            "cancelled on main but superseded by a newer commit",
            r#"{"test":{"result":"cancelled"}}"#,
            "true",
            &[
                ("RUN_SHA", "0000000000000000000000000000000000000000"),
                ("BRANCH_REF", "main"),
                (
                    "BRANCH_HEAD_SHA",
                    "1111111111111111111111111111111111111111",
                ),
            ],
            false,
        ),
        (
            "cancelled on main while still the branch head",
            r#"{"test":{"result":"cancelled"}}"#,
            "true",
            &[
                ("RUN_SHA", "1111111111111111111111111111111111111111"),
                ("BRANCH_REF", "main"),
                (
                    "BRANCH_HEAD_SHA",
                    "1111111111111111111111111111111111111111",
                ),
            ],
            false,
        ),
    ];

    for (name, needs_json, is_main, extra_env, should_succeed) in cases {
        let mut command = std::process::Command::new("bash");
        command
            .arg("scripts/check-pipeline-status.sh")
            .current_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(".."))
            .env("NEEDS_JSON", needs_json)
            .env("IS_MAIN", is_main)
            .env(
                "GITHUB_EVENT_NAME",
                if is_main == "true" {
                    "push"
                } else {
                    "pull_request"
                },
            )
            .env_remove("GITHUB_EVENT_PATH")
            .env(
                "GITHUB_REF",
                if is_main == "true" {
                    "refs/heads/main"
                } else {
                    "refs/pull/7/merge"
                },
            )
            .env("WORKFLOW_FILE", ".github/workflows/release.yml")
            .env_remove("RUN_SHA")
            .env_remove("BRANCH_HEAD_SHA")
            .env_remove("HEAD_REF")
            .env_remove("REQUIRE_REGISTRIES");
        for (key, value) in extra_env {
            command.env(key, value);
        }
        let output = command.output().expect("run pipeline status script");

        assert_eq!(
            output.status.success(),
            should_succeed,
            "{name}: stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
