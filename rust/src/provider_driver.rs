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
        "branch-health.mjs",
        "nuget-proof.mjs",
        "nuget-publish.py"
    );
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
