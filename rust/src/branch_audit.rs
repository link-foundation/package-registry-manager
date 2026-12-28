//! Share the read-only audit with JS. The native gateway owns authentication.
use super::Inspection;
use anyhow::{Context, Result};
use package_registry_manager::{
    github::{GhManager, GithubGateway},
    repository_identity::repository_slug,
};
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

const ENGINE: &str = concat!(
    include_str!("github-pages.mjs"),
    include_str!("branch-audit.mjs"),
    r"
import {createInterface} from 'node:readline';
const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]();
const read=async()=>JSON.parse((await lines.next()).value);
const result=await branchAudit({pages:githubPages,...await read(),send:async(endpoint,query)=>{
 console.log(JSON.stringify({endpoint,query}));
 return read();
}});
console.log(JSON.stringify({result}));
"
);

pub async fn audit(
    inspection: &Inspection,
    branch: Option<&str>,
    selected: Vec<&str>,
    failed: Vec<u64>,
) -> Value {
    let Some(slug) = repository_slug(&inspection.repository) else {
        return Value::Null;
    };
    let options = json!({"slug":slug,"branch":branch,"root":inspection.repository.root,"selected":selected,"failed":failed});
    tokio::time::timeout(Duration::from_secs(60),run(options)).await.ok().and_then(Result::ok).unwrap_or_else(||json!({"state":"unknown","summary":format!("Branch protection unavailable. Check Node, gh and repository permissions at https://github.com/{slug}/settings/branches")}))
}

async fn run(mut response: Value) -> Result<Value> {
    let mut child = Command::new("node")
        .args(["--input-type=module", "--eval", ENGINE])
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut input = child.stdin.take().context("audit stdin")?;
    let mut lines = BufReader::new(child.stdout.take().context("audit stdout")?).lines();
    loop {
        input.write_all(format!("{response}\n").as_bytes()).await?;
        let request: Value =
            serde_json::from_str(&lines.next_line().await?.context("audit ended")?)?;
        if let Some(result) = request.get("result") {
            drop(input);
            child.wait().await?;
            return Ok(result.clone());
        }
        let endpoint = request["endpoint"].as_str().context("audit endpoint")?;
        let cwd = Path::new(".");
        let read = if endpoint == "/graphql" {
            GhManager
                .mutate("POST", "graphql", Some(&request["query"]), cwd)
                .await
                .map(Some)
        } else {
            GhManager.rest(endpoint, cwd).await
        };
        response = match read {
            Ok(Some(body)) => json!({"status":200,"body":body}),
            Ok(None) => json!({"status":404}),
            Err(_) => json!({"status":0}),
        };
    }
}
