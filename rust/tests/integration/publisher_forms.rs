//! Verify the Rust-generated scripts against the current Warehouse-shaped DOM.
use anyhow::Result;
use package_registry_manager::automation::Automation;
use package_registry_manager::browser_options::BrowserOptions;
use package_registry_manager::model::TrustedPublisherPrefill;
use package_registry_manager::publisher_form::PublisherPage;
use package_registry_manager::publisher_form::{confirmation_script, submit_form, wait_for_form};
use package_registry_manager::registry_state::encode_uri_component;
use std::time::Duration;

struct Fixture<'a>(&'a Automation, &'static str);
impl PublisherPage for Fixture<'_> {
    async fn evaluate(&self, script: &str) -> Result<serde_json::Value> {
        if !script.contains("DOMParser") {
            return self.0.evaluate(script).await;
        }
        self.0.evaluate(&format!(r"((location,fetch)=>({script}))({{origin:'https://pypi.org',pathname:'{}'}},async url=>({{ok:true,url,text:()=>document.documentElement.outerHTML}}))",self.1)).await
    }
}

#[tokio::test]
async fn browser_publisher_forms_fill_submit_and_verify_github_identity() -> Result<()> {
    if std::env::var("PRM_BROWSER_SMOKE").as_deref() != Ok("1") {
        return Ok(());
    }
    let profile = tempfile::tempdir()?;
    let mut page =
        Automation::connect(&BrowserOptions::default(), profile.path(), true, &[]).await?;
    let result = async {
        let html = include_str!("../../../experiments/issue-54/publisher.html");
        page.goto(&format!("data:text/html,{}", encode_uri_component(html)))
            .await?;
        let mut config = TrustedPublisherPrefill {
            provider: "github".into(),
            organization: "acme".into(),
            repository: "example".into(),
            workflow: "release.yml".into(),
            environment: None,
            project: Some("prm-example".into()),
        };
        wait_for_form(
            &page,
            &config,
            true,
            Duration::from_millis(10),
            Duration::from_secs(5),
        )
        .await?;
        submit_form(
            &Fixture(&page,"/manage/account/publishing/"),
            &config,
            true,
            true,
            Duration::from_millis(10),
            Duration::from_secs(5),
        )
        .await?;
        assert_eq!(
            page.evaluate("document.querySelector('#google_project').value")
                .await?,
            ""
        );
        page.evaluate("document.querySelector('#publishers small b:last-of-type').nextSibling.textContent='production'").await?;
        let pending=Fixture(&page,"/manage/account/publishing/");
        assert_eq!(pending.evaluate(&confirmation_script(&config,true)?).await?["confirmed"],false);
        config.environment=Some("production".into());
        assert_eq!(pending.evaluate(&confirmation_script(&config,true)?).await?["confirmed"],true);
        config.environment=None;
        config.organization = "wrong-owner".into();
        assert_eq!(
            Fixture(&page,"/manage/account/publishing/").evaluate(&confirmation_script(&config, true)?).await?["confirmed"],
            false
        );
        // Existing projects have no project_name field and no project column.
        let existing = html
            .replace("pending-github-publisher-form", "github-publisher-form")
            .replace("<label for=\"project_name\">PyPI Project Name</label><input id=\"project_name\" name=\"project_name\" required>", "");
        page.goto(&format!("data:text/html,{}", encode_uri_component(&existing)))
            .await?;
        config.organization = "acme".into();
        wait_for_form(&page, &config, false, Duration::from_millis(10), Duration::from_secs(5)).await?;
        submit_form(&Fixture(&page,"/manage/project/prm-example/settings/publishing/"), &config, true, false, Duration::from_millis(10), Duration::from_secs(5)).await?;
        assert_eq!(page.evaluate("document.querySelector('#publishers td').textContent").await?, "GitHub");
        config.environment=Some("production".into());
        assert_eq!(Fixture(&page,"/manage/project/prm-example/settings/publishing/").evaluate(&confirmation_script(&config,false)?).await?["confirmed"],false);
        anyhow::Ok(())
    }
    .await;
    page.close().await;
    result
}
