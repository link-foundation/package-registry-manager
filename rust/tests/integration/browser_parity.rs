use browser_commander::browser::real_browser::launch_real_browser;
use browser_commander::{
    connect_browser, measure_session_parity, ConnectOptions, LaunchOptions, MeasureParityOptions,
    KEEP_SESSION_COOKIES_SWITCH,
};
use package_registry_manager::automation::{launch_options, Automation};
use package_registry_manager::browser_options::BrowserOptions;
use serde_json::Value;

/// Launches a real browser, so it runs only when `PRM_BROWSER_SMOKE=1` (CI
/// runs it under `xvfb-run` with Google Chrome installed).
#[tokio::test]
async fn launches_the_automated_profile_like_a_browser_started_by_hand() -> anyhow::Result<()> {
    if std::env::var("PRM_BROWSER_SMOKE").as_deref() != Ok("1") {
        eprintln!("skipped: set PRM_BROWSER_SMOKE=1 to launch Chrome");
        return Ok(());
    }
    let profile = tempfile::tempdir()?;
    let launched = Box::pin(launch_real_browser(launch_options(
        &BrowserOptions::default(),
        profile.path(),
        false,
        &[],
    )))
    .await?;
    let measured = tokio::time::timeout(
        std::time::Duration::from_secs(180),
        Box::pin(async {
            launched.page.goto("chrome://version/").await?;
            let webdriver = launched.page.evaluate("navigator.webdriver").await?;
            // The parity probe needs a `LaunchResult`, so it attaches to the very
            // browser the CLI launched rather than launching one of its own.
            let mut connection = ConnectOptions::chromiumoxide();
            connection.cdp_endpoint = Some(launched.cdp_endpoint.clone());
            let session = connect_browser(connection).await?;
            let report = Box::pin(measure_session_parity(
                &session,
                MeasureParityOptions {
                    attached: true,
                    // The hand-started reference must be the same binary. A
                    // launch that names neither a channel nor an executable
                    // means Chrome for Testing since browser-commander 0.21.
                    // browser-commander adds the one extra switch for a
                    // persistent profile so its session cookies, and with
                    // them sign-ins, survive a restart. PRM wants that, so it
                    // counts as requested.
                    launch: LaunchOptions::default()
                        .executable_path(&launched.executable_path)
                        .with_args(vec![KEEP_SESSION_COOKIES_SWITCH.to_owned()]),
                    ..MeasureParityOptions::default()
                },
            ))
            .await?;
            anyhow::Ok((webdriver, report))
        }),
    )
    .await;
    launched.close().await?;
    let (webdriver, report) = measured??;
    assert_eq!(webdriver, Value::Bool(false));
    assert_eq!(
        report.command_line.comparison.extra,
        [KEEP_SESSION_COOKIES_SWITCH],
        "extra switches in {}",
        report.command_line.launched
    );
    assert!(report.unlisted.is_empty(), "{:?}", report.unlisted);
    assert!(report.ok);
    Ok(())
}

#[tokio::test]
async fn browser_quiet_api_profile_launches_headlessly() -> anyhow::Result<()> {
    if std::env::var("PRM_BROWSER_SMOKE").as_deref() != Ok("1") {
        return Ok(());
    }
    let profile = tempfile::tempdir()?;
    let options = package_registry_manager::automation::quiet_launch_options(
        &BrowserOptions::default(),
        profile.path(),
        false,
        &[],
    );
    let launched = Box::pin(launch_real_browser(options)).await?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(60), async {
        launched.page.goto("chrome://version/").await?;
        anyhow::Ok(launched.page.evaluate("1 + 1").await?)
    })
    .await;
    launched.close().await?;
    assert_eq!(result??, serde_json::json!(2));
    Ok(())
}

#[tokio::test]
async fn browser_reuses_the_running_profile_and_detaches() -> anyhow::Result<()> {
    if std::env::var("PRM_BROWSER_SMOKE").as_deref() != Ok("1") {
        return Ok(());
    }
    let profile = tempfile::tempdir()?;
    let options = BrowserOptions::default();
    let mut first = Box::pin(Automation::connect(&options, profile.path(), false, &[])).await?;
    let Automation::Launched(_) = first else {
        anyhow::bail!("expected to launch a browser for the empty profile");
    };
    let result = Box::pin(async {
        first
            .goto("data:text/html,<main>approval smoke</main>")
            .await?;
        first.evaluate("globalThis.prmReuse = 42").await?;
        assert_eq!(first.evaluate("globalThis.prmReuse").await?, 42);
        let second = Box::pin(Automation::connect(&options, profile.path(), false, &[])).await?;
        let Automation::Attached(_) = second else {
            anyhow::bail!("expected to attach to the running browser");
        };
        assert_eq!(second.evaluate("globalThis.prmReuse").await?, 42);
        second.close().await;
        assert_eq!(first.evaluate("globalThis.prmReuse").await?, 42);
        std::fs::write(
            profile.path().join(".prm-cdp-endpoint"),
            "ws://127.0.0.1:1/devtools/browser/stale\n",
        )?;
        let recovered = Box::pin(Automation::connect(&options, profile.path(), false, &[])).await?;
        let Automation::Attached(_) = recovered else {
            anyhow::bail!("expected to recover the running browser from its launch arguments");
        };
        assert_eq!(recovered.evaluate("globalThis.prmReuse").await?, 42);
        recovered.close().await;
        anyhow::Ok(())
    })
    .await;
    first.close().await;
    result
}
