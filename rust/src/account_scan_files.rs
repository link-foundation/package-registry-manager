//! One bounded tree reader process per repository, reused for all file reads.
use crate::github::GithubGateway;
use anyhow::{anyhow, bail, Context, Result};
use serde::Deserialize;
use serde_json::Value;
use std::{path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

pub struct AccountFiles<'a, G> {
    github: &'a G,
    slug: &'a str,
    reference: Option<&'a str>,
    cwd: &'a Path,
    process: Option<Reader>,
}

#[derive(Deserialize)]
pub struct ReadResult {
    pub files: Vec<Value>,
    pub errors: Vec<Value>,
}

struct Reader {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

#[allow(clippy::future_not_send)] // Gateways and their futures are local to the scan task.
impl<'a, G: GithubGateway> AccountFiles<'a, G> {
    pub fn new(
        github: &'a G,
        slug: &'a str,
        reference: Option<&'a str>,
        cwd: &'a Path,
    ) -> Result<Self> {
        let process = github
            .scan_file_command(slug, reference)
            .map(|mut command| {
                let mut child = command
                    .current_dir(cwd)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::inherit())
                    .kill_on_drop(true)
                    .spawn()
                    .context("cannot start GitHub tree reader")?;
                Ok::<_, anyhow::Error>(Reader {
                    input: child.stdin.take().context("missing tree reader input")?,
                    output: BufReader::new(
                        child.stdout.take().context("missing tree reader output")?,
                    ),
                    child,
                })
            })
            .transpose()?;
        Ok(Self {
            github,
            slug,
            reference,
            cwd,
            process,
        })
    }

    pub async fn read(
        &mut self,
        patterns: Vec<String>,
        exclude_unpublished_directories: bool,
    ) -> Result<ReadResult> {
        if let Some(reader) = &mut self.process {
            let mut query = serde_json::to_vec(&serde_json::json!({
                "patterns": patterns,
                "excludeUnpublishedDirectories": exclude_unpublished_directories,
            }))?;
            query.push(b'\n');
            reader.input.write_all(&query).await?;
            let mut line = Vec::new();
            reader.output.read_until(b'\n', &mut line).await?;
            if line.is_empty() {
                bail!("GitHub tree reader stopped before returning a result");
            }
            let value: Value = serde_json::from_slice(&line)?;
            if let Some(error) = value.get("error").and_then(Value::as_str) {
                bail!("{error}");
            }
            return Ok(serde_json::from_value(value)?);
        }
        Ok(ReadResult {
            files: legacy_files(self.github, self.slug, self.reference, self.cwd, patterns).await?,
            errors: Vec::new(),
        })
    }

    pub async fn finish(self) -> Result<()> {
        if let Some(Reader {
            mut child, input, ..
        }) = self.process
        {
            drop(input);
            if !child.wait().await?.success() {
                bail!("GitHub tree reader exited unsuccessfully");
            }
        }
        Ok(())
    }
}

pub fn scan_file_command(slug: &str, reference: Option<&str>) -> Command {
    const SCRIPT: &str = concat!(
        include_str!("account-tree.mjs"),
        "\nawait serveScanFiles(process.argv[1], process.argv[2]);\n"
    );
    let mut command = Command::new("node");
    command.args([
        "--input-type=module",
        "-e",
        SCRIPT,
        "--",
        slug,
        reference.unwrap_or(""),
    ]);
    command
}

#[allow(clippy::future_not_send)] // Legacy fixture gateways need not be Sync.
pub async fn legacy_files(
    github: &impl GithubGateway,
    slug: &str,
    reference: Option<&str>,
    cwd: &Path,
    patterns: Vec<String>,
) -> Result<Vec<Value>> {
    let mut args = vec![
        "repo".into(),
        "files".into(),
        slug.into(),
        "--content".into(),
    ];
    if let Some(reference) = reference {
        args.extend(["--branch".into(), reference.into()]);
    }
    for pattern in patterns {
        args.extend(["--match".into(), pattern]);
    }
    match github.call(&args, None, cwd).await? {
        Value::Array(files) => Ok(files),
        _ => Err(anyhow!("gh-manager returned an invalid file list")),
    }
}
