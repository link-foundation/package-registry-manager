use super::mock_registry::MockRegistry;
use package_registry_manager::{
    model::Package,
    registry_state::{Endpoints, RegistryClient},
    Registry,
};

#[tokio::test]
async fn public_crate_scan_does_not_query_private_publisher_settings() {
    let server = MockRegistry::start(|_| {
        Some(r#"{"crate":{"name":"tool","max_version":"1.0.0"},"versions":[{"num":"1.0.0","trustpub_data":{"repository_owner":"team","repository_name":"project"}}]}"#.into())
    });
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_CRATES_IO_API", &server.base),
        false,
    );
    let state = client
        .probe_package(&Package::new(
            Registry::CratesIo,
            "tool".into(),
            None,
            "Cargo.toml".into(),
        ))
        .await;
    assert_eq!(state.exists, Some(true));
    assert_eq!(state.trusted, Some(true));
    assert_eq!(
        server.requests().len(),
        1,
        "owner-only settings must be checked in an authenticated setup session"
    );
}

#[tokio::test]
async fn retry_after_is_respected_and_authorization_failure_stays_unknown() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        for status in [
            "429 Too Many Requests",
            "403 Forbidden",
            "405 Method Not Allowed",
        ] {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let mut request = [0; 8192];
            let received = stream.read(&mut request).unwrap();
            assert!(received > 0);
            write!(stream, "HTTP/1.1 {status}\r\nRetry-After: 2\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}").unwrap();
        }
    });
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_CRATES_IO_API", &base),
        false,
    );
    let start = Instant::now();
    let state = client
        .probe_package(&Package::new(
            Registry::CratesIo,
            "tool".into(),
            None,
            "Cargo.toml".into(),
        ))
        .await;
    assert!(start.elapsed() >= Duration::from_secs(4));
    assert_eq!(state.exists, None);
    assert_eq!(state.registry_http_status, Some(405));
    server.join().unwrap();
}

#[tokio::test]
async fn concurrent_crates_clients_share_one_request_start_queue() {
    use package_registry_manager::request_policy::crates_permit;
    use std::time::{Duration, Instant};
    let start = Instant::now();
    tokio::join!(crates_permit(), crates_permit(), crates_permit());
    assert!(start.elapsed() >= Duration::from_secs(2));
}

async fn scripted_registry(
    responses: Vec<(&'static str, &'static str)>,
) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for (path, response) in responses {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(stream.read_u8().await.unwrap());
            }
            assert!(String::from_utf8_lossy(&request).starts_with(&format!("GET {path} ")));
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
        }
    });
    (base, server)
}

#[tokio::test]
async fn retries_incomplete_registry_body_and_preserves_exact_404() {
    use std::time::Duration;
    let (base, server) = scripted_registry(vec![
            ("/meta-language/latest", "HTTP/1.1 200 OK\r\nContent-Length: 99\r\nConnection: close\r\n\r\n{"),
            ("/meta-language/latest", "HTTP/1.1 200 OK\r\nContent-Length: 42\r\nConnection: close\r\n\r\n{\"name\":\"meta-language\",\"version\":\"1.0.0\"}"),
            ("/meta-language/2.0.0", "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
    ]).await;
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY", &base),
        false,
    );
    let package = Package::new(
        Registry::Npm,
        "meta-language".into(),
        Some("2.0.0".into()),
        "package.json".into(),
    );
    let state = tokio::time::timeout(Duration::from_secs(5), client.probe_package(&package))
        .await
        .expect("lookup recovers within its test budget");
    assert_eq!(state.exists, Some(true));
    assert_eq!(state.audit["latest_version"], "1.0.0");
    assert_eq!(state.audit["manifest_version_exists"], false);
    assert_eq!(state.audit["version_state"], "manifest-version-absent");
    tokio::time::timeout(Duration::from_secs(1), server)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn exact_version_404_is_absent_when_the_latest_tag_is_missing() {
    let server = MockRegistry::start(|_| None);
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY", &server.base),
        false,
    );
    let package = Package::new(
        Registry::Npm,
        "missing".into(),
        Some("2.0.0".into()),
        "package.json".into(),
    );
    let state = client.probe_package(&package).await;
    assert_eq!(server.requests(), ["/missing/latest", "/missing/2.0.0"]);
    assert_eq!(state.exists, Some(false));
    assert_eq!(state.audit["manifest_version_exists"], false);
    assert_eq!(state.audit["version_state"], "manifest-version-absent");
}

#[tokio::test]
async fn maven_retries_metadata_and_pom_before_bootstrap() {
    use package_registry_manager::{build_plans, Inspection, PlanMode};
    use std::time::Duration;

    const XML: &str = "/org/example/library/maven-metadata.xml";
    const POM: &str = "/org/example/library/1.0.0/library-1.0.0.pom";
    const MISSING: &str =
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let (base, server) =
        scripted_registry(vec![
        (XML, "HTTP/1.1 200 OK\r\nContent-Length: 99\r\nConnection: close\r\n\r\n<"),
        (XML, MISSING),
        (POM, "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
        (POM, MISSING),
        (XML, MISSING),
        (POM, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
    ])
        .await;
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_MAVEN_API", &base),
        false,
    );
    let mut package = Package::new(
        Registry::MavenCentral,
        "org.example:library".into(),
        Some("1.0.0".into()),
        "pom.xml".into(),
    );
    package.workflow = Some("publish.yml".into());
    let state = tokio::time::timeout(Duration::from_secs(8), client.probe_package(&package))
        .await
        .unwrap();
    assert_eq!(state.exists, Some(false));
    assert_eq!(state.audit["manifest_version_exists"], false);
    assert_eq!(state.audit["version_state"], "manifest-version-absent");
    assert!(!state.audit.contains_key("registry_state_reason"));
    package.exists_on_registry = state.exists;
    package.audit = state.audit;
    let inspection: Inspection = serde_json::from_value(serde_json::json!({
        "schema_version": 1, "repository": { "root": "." }, "packages": [package], "skipped": []
    }))
    .unwrap();
    let plan = build_plans(&inspection).remove(0);
    assert_eq!(plan.mode, Some(PlanMode::Bootstrap));
    assert_eq!(plan.steps[0].id, "validate-package");

    let failed = client.probe_package(&package).await;
    assert_eq!(failed.exists, Some(false));
    assert_eq!(failed.registry_http_status, Some(403));
    assert_eq!(failed.audit["version_state"], "manifest-version-unknown");
    assert!(failed.audit["registry_state_reason"]
        .as_str()
        .unwrap()
        .contains("403"));
    tokio::time::timeout(Duration::from_secs(1), server)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn simultaneous_json_readers_share_denial_then_can_recover() {
    use package_registry_manager::registry_state::Lookup;
    let (base, server) = scripted_registry(vec![
        (
            "/doc",
            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ),
        (
            "/doc",
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
        ),
    ])
    .await;
    let client = RegistryClient::new(Endpoints::default(), false);
    let url = format!("{base}/doc");
    let (first, second) = tokio::join!(client.get_json(&url), client.get_json(&url));
    assert_eq!((first, second), (Lookup::Unknown, Lookup::Unknown));
    assert_eq!(
        client.get_json(&url).await,
        Lookup::Found(serde_json::json!({}))
    );
    server.await.unwrap();
}

#[tokio::test]
async fn pypi_checks_later_files_without_inferring_live_permissions() {
    let server = MockRegistry::start(|path| {
        let doc = match path {
            "/pypi/demo/json" => serde_json::json!({
                "info":{"name":"demo","version":"1.0.0"},
                "releases":{"1.0.0":[]},
                "urls":[{"filename":"a"},{"filename":"a"},{"filename":"b"},{"filename":"c"}]
            }),
            "/integrity/demo/1.0.0/a/provenance" => serde_json::json!({"attestation_bundles":[]}),
            "/integrity/demo/1.0.0/b/provenance" => {
                serde_json::json!({"attestation_bundles":[{"publisher":{"kind":"GitLab"}}]})
            }
            "/integrity/demo/1.0.0/c/provenance" => {
                serde_json::json!({"attestation_bundles":[{"publisher":{"kind":"GitHub","repository":"acme/demo","workflow":"release.yml"}}]})
            }
            _ => return None,
        };
        Some(doc.to_string())
    });
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_PYPI_API", &server.base),
        false,
    );
    let pkg = Package::new(
        Registry::PyPi,
        "demo".into(),
        Some("1.0.0".into()),
        "pyproject.toml".into(),
    );
    let state = client.probe_package(&pkg).await;
    assert_eq!(state.trusted, Some(true));
    assert_eq!(state.configured_publishers, None);
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test]
async fn invalid_npm_identity_never_becomes_a_missing_release() {
    let server = MockRegistry::start(|_| Some(r#"{"name":"other","version":"1.0.0"}"#.into()));
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY", &server.base),
        false,
    );
    let pkg = Package::new(
        Registry::Npm,
        "demo".into(),
        Some("1.0.0".into()),
        "package.json".into(),
    );
    let state = client.probe_package(&pkg).await;
    assert_eq!((state.exists, state.trusted), (None, None));
    assert!(!state.audit.contains_key("manifest_version_exists"));
    assert_eq!(server.requests().len(), 1);
}

#[tokio::test]
async fn exact_version_must_belong_to_the_requested_package() {
    let server = MockRegistry::start(|path| {
        let name = if path.ends_with("/latest") {
            "demo"
        } else {
            "other"
        };
        Some(serde_json::json!({"name":name,"version":"1.0.0"}).to_string())
    });
    let client = RegistryClient::new(
        Endpoints::default().with("PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY", &server.base),
        false,
    );
    let pkg = Package::new(
        Registry::Npm,
        "demo".into(),
        Some("1.0.0".into()),
        "package.json".into(),
    );
    let state = client.probe_package(&pkg).await;
    assert_eq!(state.exists, Some(true));
    assert!(!state.audit.contains_key("manifest_version_exists"));
    assert_eq!(server.requests().len(), 2);
}

#[tokio::test]
async fn anonymous_metadata_does_not_establish_identity_or_authorization() {
    for (registry, variable, body) in [
        (
            Registry::Npm,
            "PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY",
            r#"{"version":"1.0.0"}"#,
        ),
        (
            Registry::RubyGems,
            "PACKAGE_REGISTRY_MANAGER_RUBYGEMS_API",
            r#"{"version":"1.0.0"}"#,
        ),
        (
            Registry::CratesIo,
            "PACKAGE_REGISTRY_MANAGER_CRATES_IO_API",
            r#"{"versions":[]}"#,
        ),
        (
            Registry::Jsr,
            "PACKAGE_REGISTRY_MANAGER_JSR_API",
            r#"{"versions":{}}"#,
        ),
    ] {
        let server = MockRegistry::start(move |_| Some(body.into()));
        let client = RegistryClient::new(Endpoints::default().with(variable, &server.base), false);
        let item = Package::new(
            registry,
            "demo".into(),
            Some("1.0.0".into()),
            "manifest".into(),
        );
        let state = client.probe_package(&item).await;
        assert_eq!((state.exists, state.trusted), (None, None), "{registry:?}");
        assert_eq!(server.requests().len(), 1);
    }
}
