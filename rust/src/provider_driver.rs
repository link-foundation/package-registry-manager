//! Shared, packaged provider operations. No repository scripts are imported.
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

/// Run the same engine as the npm distribution with a pinned GitHub client.
pub async fn run(mut input: Value, online: bool) -> Result<Value> {
    let directory = tempfile::tempdir()?;
    let root = directory.path();
    macro_rules! ship {
        ($($file:literal),+) => {
            $(std::fs::write(root.join($file), include_str!($file))?;)+
        };
    }
    ship!(
        "provider-driver.mjs",
        "provider-setup.mjs",
        "provider-accounts.mjs",
        "provider-browser.mjs",
        "session-lock.mjs",
        "cleanup.mjs",
        "conan-evidence.mjs",
        "conan-integrations.mjs",
        "conan-remote.mjs",
        "conan-runtime.mjs",
        "branch-health.mjs",
        "nuget-proof.mjs",
        "nuget-publish.py"
    );
    // The offline driver has no node_modules. Parse workflow files with our
    // existing YAML reader, then use the same invocation tracing as Node.
    if let Some(root) = input["root"].as_str() {
        let mut docs = serde_json::Map::new();
        for workflow in crate::workflows::read_workflows(std::path::Path::new(root))? {
            if let Ok(doc) = serde_saphyr::from_str::<Value>(&workflow.contents) {
                docs.insert(workflow.name, doc);
            }
        }
        input["workflowDocuments"] = Value::Object(docs);
    }
    let package = crate::github::GH_MANAGER_PACKAGE;
    input["client"] = json!(package.rsplit('@').next());
    let mut cmd = if online {
        let mut npm = Command::new(if cfg!(windows) { "npx.cmd" } else { "npx" });
        npm.args(["--yes", "--package", package, "--", "node"]);
        npm
    } else {
        Command::new("node")
    };
    let mut child = cmd
        .current_dir(root)
        .arg("provider-driver.mjs")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Node.js 26.14 is required for provider operations")?;
    child
        .stdin
        .take()
        .context("missing stdin")?
        .write_all(&serde_json::to_vec(&input)?)
        .await?;
    let output = child.wait_with_output().await?;
    ensure!(
        output.status.success(),
        "Provider operation unavailable (output withheld)"
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn offline_consumer_and_capability_contract() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/conan-consumer");
        for operation in ["describe", "setup"] {
            let result = run(json!({"operation":operation,"registry":"conan","root":root,"packages":[],"capabilities":true}),false).await.unwrap();
            assert_eq!(result["integrations"][0]["channel"], "dependency-only");
            assert_eq!(result["integrations"][1]["provider"], "CONANCENTER");
            if operation == "describe" {
                let providers: Vec<crate::Registry> = result["provider_capabilities"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| serde_json::from_value(row["registry"].clone()).unwrap())
                    .collect();
                assert_eq!(providers, crate::Registry::ALL);
            } else {
                assert_eq!(result["packages"], 0);
            }
        }
    }
}
