//! Minimal W3C transport until browser-commander's optional `WebDriver`
//! feature resolves cookie >= 0.18.3. Keep its capabilities and `BiDi` client.
use anyhow::{ensure, Context, Result};
use browser_commander::{
    browser::webdriver::{bidi::BidiClient, build_capabilities},
    WebDriverOptions,
};
use reqwest::Client;
use serde_json::{json, Value};
use std::process::Stdio;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
};

pub struct ManagedWebDriver {
    client: Client,
    session: String,
    pub bidi: BidiClient,
    process: Child,
}

async fn post(client: &Client, url: &str, body: Value) -> Result<Value> {
    let response = client
        .post(url)
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .await?
        .error_for_status()?;
    let mut result: Value = serde_json::from_slice(&response.bytes().await?)?;
    Ok(result["value"].take())
}

pub async fn launch_webdriver(options: WebDriverOptions) -> Result<ManagedWebDriver> {
    let profile = options
        .user_data_dir
        .as_deref()
        .context("Firefox needs a dedicated profile")?;
    browser_commander::browser::system_browser::assert_dedicated_user_data_dir(profile)?;
    std::fs::create_dir_all(profile)?;
    let capabilities = build_capabilities(&options, &profile.canonicalize()?, None)?;
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(90))
        .build()?;
    let mut process = Command::new("geckodriver")
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--websocket-port",
            "0",
        ])
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("start geckodriver")?;
    let stdout = process.stdout.take().context("geckodriver stdout")?;
    let mut lines = BufReader::new(stdout).lines();
    let port = tokio::time::timeout(options.launch_timeout, async {
        loop {
            let line = lines
                .next_line()
                .await?
                .context("geckodriver exited before listening")?;
            if let Some((_, port)) = line.split_once("Listening on 127.0.0.1:") {
                return anyhow::Ok(port.trim().parse::<u16>()?);
            }
        }
    })
    .await??;
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    let url = format!("http://127.0.0.1:{port}/session");
    let value = post(
        &client,
        &url,
        json!({"capabilities":{"alwaysMatch":capabilities}}),
    )
    .await?;
    let session = format!(
        "{url}/{}",
        value["sessionId"]
            .as_str()
            .context("missing Firefox session")?
    );
    let connected = async {
        let socket = value["capabilities"]["webSocketUrl"]
            .as_str()
            .context("update Firefox and geckodriver for BiDi")?;
        ensure!(
            socket.starts_with("ws://127.0.0.1:") || socket.starts_with("ws://localhost:"),
            "unexpected Firefox socket"
        );
        BidiClient::connect(socket).await
    }
    .await;
    if connected.is_err() {
        let _ = client.delete(&session).send().await;
    }
    Ok(ManagedWebDriver {
        client,
        session,
        bidi: connected?,
        process,
    })
}

impl ManagedWebDriver {
    async fn command(&self, path: &str, data: Value) -> Result<Value> {
        post(&self.client, &format!("{}/{path}", self.session), data).await
    }

    pub async fn goto(&self, url: &str) -> Result<()> {
        self.command("url", json!({"url":url})).await?;
        Ok(())
    }

    pub async fn evaluate(&self, script: &str) -> Result<Value> {
        self.command(
            "execute/sync",
            json!({"script":"return (0,eval)(arguments[0])","args":[script]}),
        )
        .await
    }

    pub async fn click(&self, selector: &str) -> Result<()> {
        let element = self
            .command("element", json!({"using":"css selector","value":selector}))
            .await?;
        let id = element["element-6066-11e4-a52e-4f735466cecf"]
            .as_str()
            .context("missing element")?;
        self.command(&format!("element/{id}/click"), json!({}))
            .await?;
        Ok(())
    }

    pub async fn restore_cookie(&self, value: &Value) -> Result<()> {
        let mut cookie = json!({"name":value["name"],"value":{"type":"string","value":value["value"]},"domain":value["domain"],
            "path":value["path"].as_str().unwrap_or("/"),"httpOnly":value["httpOnly"].as_bool().unwrap_or(false),
            "secure":value["secure"].as_bool().unwrap_or(false),
            "sameSite":value["sameSite"].as_str().unwrap_or("Lax").to_ascii_lowercase()});
        if let Some(expiry) = value["expires"].as_f64().filter(|v| *v > 0.0) {
            cookie["expiry"] = json!(expiry);
        }
        self.bidi
            .send("storage.setCookie", json!({"cookie":cookie}))
            .await?;
        Ok(())
    }

    pub async fn close(mut self) -> Result<()> {
        self.bidi.close().await;
        let result = self.client.delete(&self.session).send().await;
        let _ = self.process.kill().await;
        result?.error_for_status()?;
        Ok(())
    }
}
