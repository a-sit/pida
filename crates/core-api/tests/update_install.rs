//! Update in der App (ADR 0004 Nachtrag 34): Angebot nur mit Ziel der Shell und signiertem Paket beim Release,
//! geladen wird erst auf `install_update`, installiert nur mit gültiger Signatur; Fehlerarten mit Grund; Richtlinie.
//!
//! Alles offline: Ersatz-Transport mit Antworten je Adresse, Ersatz-Shell, Testschlüssel (`tauri signer`).

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use common::*;
use pida_backend_api::Platform;
use pida_config::Overlay;
use pida_core_api::update::{
    self, MSG_INSTALL_FAILED, MSG_INSTALL_SIGNATURE, NetConfig, NetError, RELEASES_API, Request, Response,
    SelfUpdateTarget, UpdateTransport,
};
use pida_core_api::{Core, CoreConfig, CoreOptions, ShellHooks, UiEvent, UpdateInstallState, ViewState};

/// Testschlüssel (öffentlich) und Signatur von [`PACKAGE`] als Datei [`MAC`] – erzeugt mit `tauri signer generate` /
/// `sign`; der mitsignierte Vermerk nennt den Dateinamen.
const TEST_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDY5MzFFREUwOTY4Q0YyMDQKUldRRThveVc0TzB4YVNqdlBvSXRlRHlRaWQwQzhXN0hLd1RZVHVic01WU0sva1RJRVpYeXNyMkoK";
const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRRThveVc0TzB4YVVzVldWSjVSSElNNTkveGdWWHA3QStaM0FTMVg5OWJRNUdvV2ZLbUhIMTNVbXRhMXF4VkRnR29zd3Bpbysyc2ppSGU4U3M2NXYwcjBuS1Q2MktEWXdnPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MTAzNjYxCWZpbGU6UElEQV8wLjMuMF9tYWNvc19hcm02NC5hcHAudGFyLmd6CkgzNTNvUUdJN3FWYnJjRHNTUHphZ2llSU9IRmtkWGtCcDN5ZHVzVGpEeTJ6SUtwenRod2ZTWi8vUmgvUzQzMnZMVkhCR252WnFpdmN1U0lSWVEvWUJRPT0K";
/// Dieselben Bytes mit demselben Schlüssel signiert, aber unter dem Namen `paket.bin`.
const SIGNATURE_OTHER_NAME: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRRThveVc0TzB4YVEyV0NxNmVvYUdwaFYyQ2tlRmI4NDJUZVZQeWJDekxWTTgrdjRvNjhEOGdPb1JIelYxNFZURXhuYys4b2RaT1FHM1Jja3o2VFN2b2Z0ZHFWNWxtL0FNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MDY3OTQ3CWZpbGU6cGFrZXQuYmluCmdKbWI2Ym1veVFTVjczSkFYdHhUUVJJK0c1cFkxZlNxMVBLYmowL0lQWDhFS2wyakdRT0VUdDRwcmxJeTI4MGNrNDErRjhjZWJaTHJxYWxKTjdvaUNnPT0K";
const PACKAGE: &[u8] = b"PIDA Update-Testpaket 0.3.0\n";

const MAC: &str = "PIDA_0.3.0_macos_arm64.app.tar.gz";
const WIN: &str = "PIDA_0.3.0_windows_x64-setup.exe";

fn releases(assets: &[&str]) -> String {
    let assets: Vec<serde_json::Value> = assets.iter().map(|n| serde_json::json!({ "name": n })).collect();
    serde_json::json!([
        { "tag_name": "v0.3.0", "draft": false, "prerelease": true, "assets": assets },
        { "tag_name": "v0.2.0", "draft": false, "prerelease": true, "assets": [] },
    ])
    .to_string()
}

fn download(name: &str) -> String {
    format!("https://github.com/a-sit/pida/releases/download/v0.3.0/{name}")
}

/// Antworten je Adresse (sonst 404); merkt sich die Requests.
#[derive(Default)]
struct FakeGitHub {
    files: Mutex<HashMap<String, Vec<u8>>>,
    requests: Mutex<Vec<(NetConfig, Request)>>,
}

impl FakeGitHub {
    fn new(files: &[(&str, &[u8])]) -> Arc<FakeGitHub> {
        let gh = FakeGitHub::default();
        for (url, body) in files {
            gh.files.lock().unwrap().insert((*url).to_owned(), body.to_vec());
        }
        Arc::new(gh)
    }

    fn urls(&self) -> Vec<String> {
        self.requests.lock().unwrap().iter().map(|(_, r)| r.url.to_string()).collect()
    }
}

#[async_trait::async_trait]
impl UpdateTransport for FakeGitHub {
    async fn fetch(&self, config: &NetConfig, request: Request) -> Result<Response, NetError> {
        self.requests.lock().unwrap().push((config.clone(), request.clone()));
        let body = self.files.lock().unwrap().get(request.url.as_str()).cloned();
        Ok(Response {
            status: if body.is_some() { 200 } else { 404 },
            reason: String::new(),
            url: request.url.clone(),
            headers: Vec::new(),
            body: body.unwrap_or_default(),
        })
    }
}

/// Shell: Ziel der Installation, merkt sich das übergebene Paket samt Inhalt.
#[derive(Debug, Default)]
struct FakeShell {
    target: Option<SelfUpdateTarget>,
    fail: bool,
    installed: Mutex<Vec<(PathBuf, String, Vec<u8>)>>,
}

impl ShellHooks for FakeShell {
    fn open_path(&self, _: &std::path::Path) -> Result<(), String> {
        Ok(())
    }
    fn open_url(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn self_update_target(&self) -> Option<SelfUpdateTarget> {
        self.target
    }
    fn install_update(&self, package: &std::path::Path, version: &str) -> Result<(), String> {
        let data = std::fs::read(package).map_err(|e| format!("{:?}", e.kind()))?;
        self.installed.lock().unwrap().push((package.to_owned(), version.to_owned(), data));
        if self.fail { Err("test".into()) } else { Ok(()) }
    }
}

fn start(fx: &Fixture, gh: &Arc<FakeGitHub>, shell: &Arc<FakeShell>, platform: Platform) -> Core {
    let config = CoreConfig { platform, app_version: "0.2.0".into(), ..fx.config(Overlay::default(), false) };
    let options = CoreOptions {
        update_transport: Some(gh.clone() as Arc<dyn UpdateTransport>),
        update_public_key: Some(TEST_KEY.to_owned()),
        shell: Some(shell.clone() as Arc<dyn ShellHooks>),
        ..CoreOptions::isolated()
    };
    Core::new_with(config, options).expect("Kern startet")
}

fn fixture() -> Fixture {
    let fx = Fixture::new();
    fx.write_settings("[general]\n");
    fx
}

fn install_state(v: &ViewState) -> Option<UpdateInstallState> {
    v.update_install.as_ref().map(|i| i.state)
}

async fn wait_install(core: &Core, state: UpdateInstallState) -> ViewState {
    wait_for(core, &format!("Update-Installation {state:?}"), |v| install_state(v) == Some(state)).await
}

async fn wait_hint(core: &Core) -> ViewState {
    wait_for(core, "Hinweis auf 0.3.0", |v| v.update_hint.as_ref().is_some_and(|h| h.version == "0.3.0")).await
}

fn mac_shell() -> Arc<FakeShell> {
    Arc::new(FakeShell { target: Some(SelfUpdateTarget::MacArm64), ..FakeShell::default() })
}

#[test]
fn signature_of_the_test_package_verifies_only_unchanged_with_its_key_and_under_its_name() {
    assert!(update::verify_package(PACKAGE, SIGNATURE, TEST_KEY, MAC));
    assert!(!update::verify_package(b"PIDA Update-Testpaket 0.3.1\n", SIGNATURE, TEST_KEY, MAC), "veränderter Inhalt");
    assert!(!update::verify_package(PACKAGE, SIGNATURE, update::UPDATE_PUBLIC_KEY, MAC), "anderer Schlüssel");
    assert!(!update::verify_package(PACKAGE, "", TEST_KEY, MAC));
    assert!(!update::verify_package(PACKAGE, "kein base64 !", TEST_KEY, MAC));
    assert!(!update::verify_package(PACKAGE, SIGNATURE, "", MAC));
    // kein Zurückstufen: dieselbe, gültig signierte Datei unter dem Namen einer anderen Version bzw. Plattform
    assert!(!update::verify_package(PACKAGE, SIGNATURE, TEST_KEY, "PIDA_0.4.0_macos_arm64.app.tar.gz"));
    assert!(!update::verify_package(PACKAGE, SIGNATURE, TEST_KEY, WIN));
    assert!(!update::verify_package(PACKAGE, SIGNATURE, TEST_KEY, ""));
    // gültig signiert, aber für einen anderen Namen
    assert!(update::verify_package(PACKAGE, SIGNATURE_OTHER_NAME, TEST_KEY, "paket.bin"));
    assert!(!update::verify_package(PACKAGE, SIGNATURE_OTHER_NAME, TEST_KEY, MAC));
}

#[test]
fn built_in_key_is_a_minisign_public_key() {
    use base64::Engine as _;
    let text = base64::engine::general_purpose::STANDARD.decode(update::UPDATE_PUBLIC_KEY).expect("Base64");
    let text = String::from_utf8(text).expect("Text");
    assert!(text.starts_with("untrusted comment: minisign public key"), "{text}");
}

/// Release-Workflow (Job `update-signatures`): Paket und Signatur aus `PIDA_VERIFY_PACKAGE` / `PIDA_VERIFY_SIGNATURE`
/// müssen zum eingebauten Schlüssel passen. Ohne die Variablen prüft der Test nichts.
#[test]
fn release_package_signature() {
    let (Some(package), Some(signature)) =
        (std::env::var_os("PIDA_VERIFY_PACKAGE"), std::env::var_os("PIDA_VERIFY_SIGNATURE"))
    else {
        return;
    };
    let name = std::path::Path::new(&package).file_name().and_then(|n| n.to_str()).expect("Dateiname").to_owned();
    let data = std::fs::read(&package).expect("Paket lesen");
    let signature = std::fs::read_to_string(signature).expect("Signatur lesen");
    assert!(
        update::verify_package(&data, &signature, update::UPDATE_PUBLIC_KEY, &name),
        "Signatur passt nicht zum öffentlichen Schlüssel in update.rs bzw. nicht zum Dateinamen {name}"
    );
    println!("Signatur gültig ({} Bytes)", data.len());
}

#[test]
fn package_names_and_urls() {
    assert_eq!(SelfUpdateTarget::MacArm64.package_name("0.3.0"), MAC);
    assert_eq!(SelfUpdateTarget::WindowsX64.package_name("0.3.0"), WIN);
    assert_eq!(update::package_url("0.3.0", MAC).expect("Adresse").as_str(), download(MAC));
    assert!(update::package_url("0.3.0/..", MAC).is_none());
    assert!(update::package_url("0.3.0", "../x").is_none());
    assert!(update::package_url("0.3.0", "").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn offer_needs_a_target_and_a_signed_package_for_it() {
    // Paket und Signatur für macOS, nur das Paket (ohne Signatur) für Windows
    let body = releases(&[MAC, &format!("{MAC}.sig"), WIN]);
    for (target, platform, offered) in [
        (Some(SelfUpdateTarget::MacArm64), Platform::MacOs, true),
        (Some(SelfUpdateTarget::WindowsX64), Platform::Windows, false),
        (None, Platform::Linux, false),
    ] {
        let fx = fixture();
        let gh = FakeGitHub::new(&[(RELEASES_API, body.as_bytes())]);
        let shell = Arc::new(FakeShell { target, ..FakeShell::default() });
        let core = start(&fx, &gh, &shell, platform);
        let v = wait_hint(&core).await;
        assert_eq!(install_state(&v), offered.then_some(UpdateInstallState::Available), "{target:?}");
        // ohne Angebot bleibt `install_update` ohne Wirkung; geladen wird nie von selbst
        if !offered {
            core.dispatch(UiEvent::InstallUpdate);
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        assert_eq!(gh.urls(), [RELEASES_API], "{target:?}: nur die Prüfung");
        assert!(shell.installed.lock().unwrap().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn install_downloads_signature_and_package_verifies_and_hands_over() {
    let fx = fixture();
    let body = releases(&[MAC, &format!("{MAC}.sig")]);
    let gh = FakeGitHub::new(&[
        (RELEASES_API, body.as_bytes()),
        (&download(MAC), PACKAGE),
        (&download(&format!("{MAC}.sig")), SIGNATURE.as_bytes()),
    ]);
    let shell = mac_shell();
    let core = start(&fx, &gh, &shell, Platform::MacOs);
    wait_install(&core, UpdateInstallState::Available).await;
    core.dispatch(UiEvent::InstallUpdate);
    let v = wait_install(&core, UpdateInstallState::Installing).await;
    assert_eq!(v.update_install.as_ref().map(|i| i.version.as_str()), Some("0.3.0"));
    assert_eq!(gh.urls(), [RELEASES_API.to_owned(), download(&format!("{MAC}.sig")), download(MAC)]);
    let (path, version, data) = shell.installed.lock().unwrap().first().cloned().expect("übergeben");
    assert_eq!(version, "0.3.0");
    assert_eq!(data, PACKAGE);
    assert_eq!(path, fx.paths.cache_dir.join(update::PACKAGE_DIR).join(MAC));
    // keine Kennungen: nur `Accept`, kein Cookie, keine Abfrage
    for (_, request) in gh.requests.lock().unwrap().iter().skip(1) {
        assert!(request.url.query().is_none());
        assert!(request.headers.iter().all(|(k, _)| k.eq_ignore_ascii_case("accept")), "{:?}", request.headers);
    }
    // ein zweiter Klick während der Installation lädt nicht noch einmal
    core.dispatch(UiEvent::InstallUpdate);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(gh.urls().len(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tampered_package_is_rejected_and_never_reaches_the_shell() {
    let fx = fixture();
    let body = releases(&[MAC, &format!("{MAC}.sig")]);
    let gh = FakeGitHub::new(&[
        (RELEASES_API, body.as_bytes()),
        (&download(MAC), b"manipuliert"),
        (&download(&format!("{MAC}.sig")), SIGNATURE.as_bytes()),
    ]);
    let shell = mac_shell();
    let core = start(&fx, &gh, &shell, Platform::MacOs);
    wait_install(&core, UpdateInstallState::Available).await;
    core.dispatch(UiEvent::InstallUpdate);
    let v = wait_install(&core, UpdateInstallState::Failed).await;
    assert_eq!(v.update_install.as_ref().and_then(|i| i.reason.as_deref()), Some(MSG_INSTALL_SIGNATURE));
    assert!(shell.installed.lock().unwrap().is_empty());
    assert!(!fx.paths.cache_dir.join(update::PACKAGE_DIR).join(MAC).exists(), "nichts gespeichert");
    // der Hinweis mit dem Link bleibt
    assert!(v.update_hint.is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn missing_file_and_failed_installation_report_a_reason_and_allow_a_retry() {
    // Paket fehlt auf dem Server (404)
    let fx = fixture();
    let body = releases(&[MAC, &format!("{MAC}.sig")]);
    let gh =
        FakeGitHub::new(&[(RELEASES_API, body.as_bytes()), (&download(&format!("{MAC}.sig")), SIGNATURE.as_bytes())]);
    let shell = mac_shell();
    let core = start(&fx, &gh, &shell, Platform::MacOs);
    wait_install(&core, UpdateInstallState::Available).await;
    core.dispatch(UiEvent::InstallUpdate);
    let v = wait_install(&core, UpdateInstallState::Failed).await;
    assert_eq!(v.update_install.as_ref().and_then(|i| i.reason.as_deref()), Some(update::MSG_FAILED_SERVER));
    // nach dem Fehler ein neuer Versuch – jetzt liegt das Paket da
    gh.files.lock().unwrap().insert(download(MAC), PACKAGE.to_vec());
    core.dispatch(UiEvent::InstallUpdate);
    wait_install(&core, UpdateInstallState::Installing).await;
    drop(core);

    // die Shell kann nicht installieren: Grund, Paket wieder entfernt
    let fx = fixture();
    let gh = FakeGitHub::new(&[
        (RELEASES_API, body.as_bytes()),
        (&download(MAC), PACKAGE),
        (&download(&format!("{MAC}.sig")), SIGNATURE.as_bytes()),
    ]);
    let shell = Arc::new(FakeShell { target: Some(SelfUpdateTarget::MacArm64), fail: true, ..FakeShell::default() });
    let core = start(&fx, &gh, &shell, Platform::MacOs);
    wait_install(&core, UpdateInstallState::Available).await;
    core.dispatch(UiEvent::InstallUpdate);
    let v = wait_install(&core, UpdateInstallState::Failed).await;
    assert_eq!(v.update_install.as_ref().and_then(|i| i.reason.as_deref()), Some(MSG_INSTALL_FAILED));
    assert_eq!(shell.installed.lock().unwrap().len(), 1);
    assert!(!fx.paths.cache_dir.join(update::PACKAGE_DIR).exists());
}

/// Zwischenspeicher wie nach einer früheren Prüfung: 0.3.0 mit Paket für macOS.
fn seed_cache(fx: &Fixture) {
    use time::format_description::well_known::Rfc3339;
    let now = time::OffsetDateTime::now_utc().format(&Rfc3339).unwrap();
    std::fs::create_dir_all(&fx.paths.cache_dir).unwrap();
    let json = serde_json::json!({
        "checked_at": now,
        "attempted_at": now,
        "releases": [{ "tag": "v0.3.0", "prerelease": true, "packages": { "mac_arm64": true } }],
    });
    std::fs::write(fx.paths.cache_dir.join(update::CACHE_FILE), json.to_string()).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn policy_without_update_check_offers_nothing_even_with_a_known_package() {
    let options = |gh: &Arc<FakeGitHub>, shell: &Arc<FakeShell>, policy_off: bool| CoreOptions {
        update_transport: Some(gh.clone() as Arc<dyn UpdateTransport>),
        update_public_key: Some(TEST_KEY.to_owned()),
        shell: Some(shell.clone() as Arc<dyn ShellHooks>),
        policy: policy_off.then(|| pida_config::Policy { update_check: Some(false), ..pida_config::Policy::default() }),
        ..CoreOptions::isolated()
    };
    let config = |fx: &Fixture| CoreConfig {
        platform: Platform::MacOs,
        app_version: "0.2.0".into(),
        ..fx.config(Overlay::default(), false)
    };

    // Gegenprobe: derselbe Zwischenspeicher ohne Richtlinie bietet das Update an (ohne neue Prüfung)
    let fx = fixture();
    seed_cache(&fx);
    let gh = FakeGitHub::new(&[]);
    let shell = mac_shell();
    let core = Core::new_with(config(&fx), options(&gh, &shell, false)).expect("Kern startet");
    wait_install(&core, UpdateInstallState::Available).await;
    drop(core);

    let fx = fixture();
    seed_cache(&fx);
    let gh = FakeGitHub::new(&[]);
    let shell = mac_shell();
    let core = Core::new_with(config(&fx), options(&gh, &shell, true)).expect("Kern startet");
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    core.dispatch(UiEvent::InstallUpdate);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(core.view().update_install.is_none());
    assert!(gh.urls().is_empty(), "mit Richtlinie keine Anfrage");
    assert!(shell.installed.lock().unwrap().is_empty());
}
