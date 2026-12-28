//! Share the CLI checkpoint format and process-scoped gh authentication.
use anyhow::{bail, Result};
use std::process::Command;

pub fn github_actor() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if !args.iter().any(|arg| {
        matches!(
            arg.to_str().and_then(|value| value.split('=').next()),
            Some("--execute" | "--org" | "--user" | "--scan-checkpoint")
        )
    }) || args
        .iter()
        .any(|arg| arg == "--offline" || arg == "--dry-run")
        || (std::env::var_os("PRM_GITHUB_CHOICE").is_none()
            && ["GH_TOKEN", "GITHUB_TOKEN", "GH_MANAGER_TOKEN"]
                .iter()
                .any(|key| std::env::var_os(key).is_some_and(|value| !value.is_empty())))
    {
        return Ok(());
    }
    // Single-account commands need no JavaScript runtime. Recheck the
    // accounts in the chooser before using any selection.
    if std::env::var_os("PRM_GITHUB_CHOICE").is_none() {
        let accounts = Command::new("gh")
            .args([
                "auth",
                "status",
                "--json",
                "hosts",
                "--hostname",
                "github.com",
            ])
            .output()
            .ok()
            .and_then(|out| serde_json::from_slice::<serde_json::Value>(&out.stdout).ok())
            .unwrap_or_default();
        if accounts["hosts"]["github.com"]
            .as_array()
            .is_none_or(|users| users.len() < 2)
        {
            return Ok(());
        }
    }
    let script = concat!(
        include_str!("account-choice.mjs"),
        r"
const [binary,...args]=process.argv.slice(1);
try {
 const selected=githubActor(args);
 if(selected){
 const env={...process.env,...selected};
 delete env.PRM_GITHUB_CHOICE;
 const child=spawnSync(binary,args,{stdio:'inherit',env});
 process.exit(child.status??1);
 }
 process.exit(78);
} catch(error){
 if(error.selection){console.log(JSON.stringify(error.selection));process.exitCode=4;}
 else {console.error(error.message);process.exitCode=1;}
}
"
    );
    let status = Command::new("node")
        .args(["--input-type=module", "-e", script, "--"])
        .arg(std::env::current_exe()?)
        .args(args)
        .status()?;
    match status.code() {
        Some(78) => Ok(()),
        Some(code) => std::process::exit(code),
        None => bail!("GitHub account selection interrupted"),
    }
}
