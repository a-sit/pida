//! „Über PIDA“ und Update-Prüfung im Kern (ADR 0004 Nachtrag 21).
//!
//! - **Quelle:** die öffentlichen GitHub-Releases ([`RELEASES_API`], ohne Anmeldung) über `pida-net`
//!   (`Purpose::UpdateCheck`: Proxy der Einstellungen, Redirects, nur `https`), mit Zeitlimit und Größenlimit.
//!   Der Request trägt nur `Accept`, `X-GitHub-Api-Version` und den üblichen User-Agent (`PIDA v<Version>`) –
//!   **keine** Kennungen, Installations-IDs, Cookies oder Abfrageparameter. Heruntergeladen oder installiert wird
//!   nichts; bei einer neuen Version zeigt die Oberfläche einen Link auf die Release-Seite.
//! - **Regel:** Entwürfe zählen nie; Pre-Releases zählen, solange die laufende Version selbst `0.x` oder eine
//!   Pre-Release-Version ist (heute sind alle Releases Pre-Releases), sonst nur stabile. Verglichen wird nach
//!   SemVer 2.0 (mit Pre-Release-Kennungen, ohne Build-Metadaten); Tags heißen `v<semver>`, andere zählen nicht.
//! - **Wann:** beim Start höchstens einmal je [`STARTUP_INTERVAL`] im Hintergrund (nie blockierend; Ergebnis in
//!   [`CACHE_FILE`] im Cache-Ordner zwischengespeichert) und beim Öffnen von „Über PIDA“, wenn das letzte Ergebnis
//!   älter als [`ABOUT_RECHECK_AFTER`] ist – nach einem Fehler automatisch erst wieder nach
//!   [`ABOUT_RETRY_AFTER_FAILURE`] (Rate-Limit: [`ABOUT_RECHECK_AFTER`]), damit nicht jedes Öffnen eine Anfrage an ein
//!   begrenzendes bzw. nicht erreichbares GitHub schickt –, jeweils nur mit `general.update_check` und wenn die
//!   Richtlinie es nicht verbietet. Ausgeschaltet prüft „Jetzt prüfen“ einmalig auf ausdrücklichen Klick, mit
//!   Richtlinie „aus“ nie.
//!   Ist eine neue Version bekannt (auch aus dem Zwischenspeicher), zeigt die Startseite den Hinweis
//!   [`crate::view::ViewState::update_hint`] (kein Dialog, keine Meldung) – nur mit eingeschalteter automatischer
//!   Prüfung und bis er für diese Version ausgeblendet ist (`dismiss_update_hint`, im Zwischenspeicher gemerkt).
//!   Ohne Oberfläche (CLI) prüft der Kern nie.
//! - **iOS/Android** (Nachtrag 31): dieselbe Abfrage, aber es zählen nur Releases, die für den Store der Plattform
//!   **freigegeben** sind – erkennbar an einer Markierungsdatei unter den Dateien des Release
//!   ([`STORE_MARK_ANDROID`], [`STORE_MARK_IOS`]; gesetzt mit `tools/store-freigabe.sh`, sobald die Version im
//!   Store wirklich zu haben ist). Ohne Markierung gibt es keinen Hinweis: Niemand wird in einen Store geschickt,
//!   der die Version noch nicht führt. Der Link des Hinweises führt in den Store ([`PLAY_STORE_URL`],
//!   [`TESTFLIGHT_URL`]) statt auf die Release-Seite; aktualisiert wird dort, nicht in der App.
//! - **Fehler** (offline, Zeitüberschreitung, Proxy, TLS, Rate-Limit – 429 bzw. 403 mit `x-ratelimit-remaining: 0`
//!   oder `retry-after` –, sonstiges 403 als Sperre, Serverfehler, ungültige Antwort) →
//!   Zustand `failed` mit Grund `ng-update-failed-*`; „auf dem neuesten Stand“ nur nach einer erfolgreichen Prüfung.
//! - **Logs** nennen nur Zustand, Version und Grund (keine Adressen, keine Personendaten).
//! - **Update in der App** (Nachtrag 34, Windows mit Setup-Programm und macOS): Liegt beim Release ein Update-Paket
//!   samt Signatur ([`SelfUpdateTarget::package_name`], `…​.sig`), bietet die Oberfläche „Jetzt aktualisieren“ an.
//!   Erst auf diesen Klick lädt der Kern Paket und Signatur von der Release-Seite (wie die Prüfung über `pida-net`:
//!   Proxy der Einstellungen, nur `https`, keine Kennungen), prüft die Signatur gegen [`UPDATE_PUBLIC_KEY`]
//!   (Minisign/Ed25519; ohne gültige Signatur wird nichts gespeichert oder ausgeführt) und übergibt das Paket der
//!   Shell ([`crate::ShellHooks::install_update`]). Ob sich eine Installation selbst aktualisieren kann, sagt die
//!   Shell ([`crate::ShellHooks::self_update_target`]); sonst bleibt es beim Hinweis mit Link.

use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use pida_net::{HttpClient, Purpose};
pub use pida_net::{NetConfig, NetError, ProxyConfig, Request, Response, Url};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

use pida_backend_api::Platform;

use crate::runtime::{CoreTask, Msg};
use crate::view::{
    AboutView, UpdateCheckState, UpdateCheckView, UpdateHintView, UpdateInstallState, UpdateInstallView,
};

/// Repository (Quellcode, Release-Seiten).
pub const REPOSITORY_URL: &str = "https://github.com/a-sit/pida";
/// Liste der Releases (GitHub REST API, öffentlich).
pub const RELEASES_API: &str = "https://api.github.com/repos/a-sit/pida/releases";
/// Android: Seite der App im Play Store (das System öffnet sie in der Play-Store-App).
pub const PLAY_STORE_URL: &str = "https://play.google.com/store/apps/details?id=at.asit.pida.app";
/// iOS: Seite der App in TestFlight (App 6828122194). Mit der Veröffentlichung im App Store kommt hier die
/// App-Store-Seite dazu.
pub const TESTFLIGHT_URL: &str = "https://testflight.apple.com/v1/app/6828122194";
/// Markierungsdatei eines Release: „im Play Store verfügbar“ – eine Datei, deren Name so endet
/// (`PIDA_<Version>_store-android.txt`).
pub const STORE_MARK_ANDROID: &str = "_store-android.txt";
/// Markierungsdatei eines Release: „in TestFlight bzw. im App Store verfügbar“ (`PIDA_<Version>_store-ios.txt`).
pub const STORE_MARK_IOS: &str = "_store-ios.txt";
/// Versionsdatum des gebauten Stands (`JJJJ-MM-TT`, `build.rs`: `SOURCE_DATE_EPOCH`, sonst Commit-Datum, sonst
/// Datum des Bauens).
pub const RELEASE_DATE: &str = env!("PIDA_RELEASE_DATE");
/// Höchstens eine automatische Prüfung je Zeitraum beim Start.
pub const STARTUP_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// „Über PIDA“ prüft beim Öffnen erneut, wenn das letzte Ergebnis älter ist (sonst zeigt es das letzte).
pub const ABOUT_RECHECK_AFTER: Duration = Duration::from_secs(60 * 60);
/// Nach einer erfolglosen Prüfung prüft das Öffnen von „Über PIDA“ frühestens nach dieser Zeit erneut (das Rate-Limit
/// von GitHub gilt je Stunde: dann erst nach [`ABOUT_RECHECK_AFTER`]); „Erneut prüfen“ geht jederzeit.
pub const ABOUT_RETRY_AFTER_FAILURE: Duration = Duration::from_secs(15 * 60);
/// Zwischenspeicher im Cache-Ordner (`Paths::cache_dir`): Zeitpunkte und gefundene Versionen, sonst nichts.
pub const CACHE_FILE: &str = "update-check.json";
/// Verbindungsaufbau.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Gesamtdauer eines Requests.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Höchstgröße der Antwort (die Liste der Releases ist wenige KiB bis einige 100 KiB groß).
pub const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
/// Sicherheitsnetz, falls ein Transport nicht von selbst abbricht.
const OVERALL_TIMEOUT: Duration = Duration::from_secs(60);
/// Zeitstempel bis so weit in der Zukunft gelten als „jetzt“ (Uhren mehrerer Geräte bzw. Zeitzonen).
const CLOCK_SLACK: Duration = Duration::from_secs(5 * 60);
/// Höchstzahl der zwischengespeicherten Versionen.
const MAX_CACHED_RELEASES: usize = 100;

/// Grund: keine Verbindung (DNS, TCP, Verbindung ohne Antwort).
pub const MSG_FAILED_OFFLINE: &str = "ng-update-failed-offline";
/// Grund: Zeitüberschreitung.
pub const MSG_FAILED_TIMEOUT: &str = "ng-update-failed-timeout";
/// Grund: Proxy (auch eine Anmeldung, die der Proxy verlangt).
pub const MSG_FAILED_PROXY: &str = "ng-update-failed-proxy";
/// Grund: sichere Verbindung nicht möglich (TLS, Zertifikat).
pub const MSG_FAILED_TLS: &str = "ng-update-failed-tls";
/// Grund: GitHub begrenzt die Anfragen (HTTP 429 bzw. 403 mit Rate-Limit-Angaben, [`reason_for_response`]).
pub const MSG_FAILED_RATE_LIMITED: &str = "ng-update-failed-rate-limited";
/// Grund: Zugriff verweigert (HTTP 403 ohne Rate-Limit-Angaben – meist eine Sperre im Netz bzw. am Proxy).
pub const MSG_FAILED_FORBIDDEN: &str = "ng-update-failed-forbidden";
/// Grund: GitHub antwortet mit einem anderen Fehler (HTTP-Status ≠ 200).
pub const MSG_FAILED_SERVER: &str = "ng-update-failed-server";
/// Grund: Antwort nicht lesbar (kein JSON, zu groß, unerwartetes Format).
pub const MSG_FAILED_INVALID: &str = "ng-update-failed-invalid";
/// Grund: Die Signatur des Update-Pakets ist ungültig bzw. fehlt – das Paket wird verworfen.
pub const MSG_INSTALL_SIGNATURE: &str = "ng-update-install-signature";
/// Grund: Gerade wird signiert – ein Neustart würde die Signatur abbrechen.
pub const MSG_INSTALL_BUSY: &str = "ng-update-install-busy";
/// Grund: Das geprüfte Paket ließ sich nicht installieren (Rechte, Speicherplatz, Installationsart).
pub const MSG_INSTALL_FAILED: &str = "ng-update-install-failed";

/// Öffentlicher Schlüssel der Update-Pakete (Minisign/Ed25519, Base64 der Schlüsseldatei wie bei `tauri signer`).
/// Der private Schlüssel liegt nur als Secret der GitHub-Umgebung „release“ und signiert die Pakete im
/// Release-Workflow; ohne gültige Signatur installiert PIDA nichts.
pub const UPDATE_PUBLIC_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDM1NTI0NEFEMkY2MkU4M0QKUldROTZHSXZyVVJTTlkrVWZKLzNWZTNPajE4eXgzMHVRMks4OWJLVW1nTE13RUx6TEhGZXdYcisK";
/// Gesamtdauer des Ladens eines Update-Pakets.
pub const PACKAGE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Höchstgröße eines Update-Pakets (heute 11–15 MiB).
pub const MAX_PACKAGE_BYTES: usize = 300 * 1024 * 1024;
/// Höchstgröße einer Signaturdatei.
const MAX_SIGNATURE_BYTES: usize = 16 * 1024;
/// Unterordner des Cache-Ordners für das geladene Paket.
pub const PACKAGE_DIR: &str = "update";

// ================================================================================================
// SemVer 2.0
// ================================================================================================

/// Kennung eines Pre-Release-Teils.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Ident {
    Num(u64),
    Alpha(String),
}

/// Version nach SemVer 2.0.0 (`1.2.3-rc.1+build`); verglichen wird mit [`Version::cmp_precedence`] (ohne
/// Build-Metadaten).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<Ident>,
    build: String,
}

/// Zahl ohne führende Null (außer `0`).
fn numeric(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) || (s.len() > 1 && s.starts_with('0')) {
        return None;
    }
    s.parse().ok()
}

/// Kennung aus `[0-9A-Za-z-]`, nicht leer.
fn ident_chars(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

impl Version {
    /// Liest `MAJOR.MINOR.PATCH[-PRE][+BUILD]` (ohne `v`); `None`, wenn es keine SemVer-Version ist.
    pub fn parse(s: &str) -> Option<Version> {
        let (rest, build) = match s.split_once('+') {
            Some((r, b)) => {
                if !b.split('.').all(ident_chars) {
                    return None;
                }
                (r, b.to_owned())
            }
            None => (s, String::new()),
        };
        let (core, pre) = match rest.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (rest, None),
        };
        let mut parts = core.split('.');
        let major = numeric(parts.next()?)?;
        let minor = numeric(parts.next()?)?;
        let patch = numeric(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }
        let pre = match pre {
            None => Vec::new(),
            Some(p) => {
                let mut out = Vec::new();
                for id in p.split('.') {
                    if !ident_chars(id) {
                        return None;
                    }
                    if id.bytes().all(|b| b.is_ascii_digit()) {
                        out.push(Ident::Num(numeric(id)?));
                    } else {
                        out.push(Ident::Alpha(id.to_owned()));
                    }
                }
                out
            }
        };
        Some(Version { major, minor, patch, pre, build })
    }

    /// Pre-Release-Version (`1.0.0-rc.1`)?
    pub fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }

    /// `0.x` (Entwicklungsphase nach SemVer)?
    pub fn is_initial_development(&self) -> bool {
        self.major == 0
    }

    /// Rangfolge nach SemVer 2.0.0 §11 (Build-Metadaten zählen nicht).
    pub fn cmp_precedence(&self, other: &Version) -> Ordering {
        (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch)).then_with(|| {
            match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(&other.pre) {
                        let o = match (a, b) {
                            (Ident::Num(x), Ident::Num(y)) => x.cmp(y),
                            (Ident::Num(_), Ident::Alpha(_)) => Ordering::Less,
                            (Ident::Alpha(_), Ident::Num(_)) => Ordering::Greater,
                            (Ident::Alpha(x), Ident::Alpha(y)) => x.as_bytes().cmp(y.as_bytes()),
                        };
                        if o != Ordering::Equal {
                            return o;
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            }
        })
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        for (i, id) in self.pre.iter().enumerate() {
            f.write_str(if i == 0 { "-" } else { "." })?;
            match id {
                Ident::Num(n) => write!(f, "{n}")?,
                Ident::Alpha(s) => f.write_str(s)?,
            }
        }
        if !self.build.is_empty() {
            write!(f, "+{}", self.build)?;
        }
        Ok(())
    }
}

// ================================================================================================
// Releases
// ================================================================================================

/// Ein veröffentlichtes Release (kein Entwurf) mit Tag `v<semver>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    /// Version aus dem Tag
    pub version: Version,
    /// als Pre-Release veröffentlicht (Kennzeichen auf GitHub)
    pub prerelease: bool,
    /// für die Stores freigegeben (Markierungsdateien des Release)
    pub stores: Stores,
    /// signierte Update-Pakete für das Update in der App (Nachtrag 34)
    pub packages: Packages,
}

/// Womit sich eine Installation selbst aktualisiert ([`crate::ShellHooks::self_update_target`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SelfUpdateTarget {
    /// macOS auf Apple Silicon: `PIDA.app` als `.tar.gz`
    MacArm64,
    /// Windows x64, mit dem Setup-Programm (NSIS) installiert: das Setup-Programm selbst
    WindowsX64,
}

impl SelfUpdateTarget {
    /// Dateiname des Pakets beim Release (`PIDA_0.9.6_macos_arm64.app.tar.gz`, `PIDA_0.9.6_windows_x64-setup.exe`);
    /// die Signatur heißt genauso mit `.sig`.
    pub fn package_name(self, version: &str) -> String {
        match self {
            SelfUpdateTarget::MacArm64 => format!("PIDA_{version}_macos_arm64.app.tar.gz"),
            SelfUpdateTarget::WindowsX64 => format!("PIDA_{version}_windows_x64-setup.exe"),
        }
    }
}

/// Update-Pakete eines Release: je Ziel Paket **und** Signatur vorhanden.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Packages {
    /// macOS (Apple Silicon)
    #[serde(default)]
    pub mac_arm64: bool,
    /// Windows x64 (Setup-Programm)
    #[serde(default)]
    pub windows_x64: bool,
}

impl Packages {
    fn is_empty(&self) -> bool {
        !self.mac_arm64 && !self.windows_x64
    }

    /// Paket für dieses Ziel vorhanden?
    pub fn has(&self, target: SelfUpdateTarget) -> bool {
        match target {
            SelfUpdateTarget::MacArm64 => self.mac_arm64,
            SelfUpdateTarget::WindowsX64 => self.windows_x64,
        }
    }

    /// Aus den Dateinamen eines Release (`assets[].name`).
    fn from_asset_names(version: &str, names: &[&str]) -> Packages {
        let complete = |target: SelfUpdateTarget| {
            let package = target.package_name(version);
            let signature = format!("{package}.sig");
            names.contains(&package.as_str()) && names.contains(&signature.as_str())
        };
        Packages {
            mac_arm64: complete(SelfUpdateTarget::MacArm64),
            windows_x64: complete(SelfUpdateTarget::WindowsX64),
        }
    }
}

/// Freigaben eines Release für die Stores ([`STORE_MARK_ANDROID`], [`STORE_MARK_IOS`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Stores {
    /// im Play Store verfügbar
    #[serde(default)]
    pub android: bool,
    /// in TestFlight bzw. im App Store verfügbar
    #[serde(default)]
    pub ios: bool,
}

impl Stores {
    fn is_empty(&self) -> bool {
        !self.android && !self.ios
    }

    /// Aus den Dateinamen eines Release (`assets[].name`).
    fn from_asset_names<'a>(names: impl Iterator<Item = &'a str>) -> Stores {
        let mut stores = Stores::default();
        for name in names {
            stores.android |= name.ends_with(STORE_MARK_ANDROID);
            stores.ios |= name.ends_with(STORE_MARK_IOS);
        }
        stores
    }
}

impl Release {
    /// Zählt als Pre-Release: auf GitHub so gekennzeichnet **oder** eine SemVer-Pre-Release-Version.
    pub fn is_prerelease(&self) -> bool {
        self.prerelease || self.version.is_prerelease()
    }

    /// Tag auf GitHub.
    pub fn tag(&self) -> String {
        format!("v{}", self.version)
    }
}

/// Version aus einem Tag `v<semver>`.
pub fn version_from_tag(tag: &str) -> Option<Version> {
    Version::parse(tag.strip_prefix('v')?)
}

/// Antwort der GitHub-API (`GET /repos/{owner}/{repo}/releases`): Entwürfe und Tags ohne `v<semver>` fallen weg,
/// unbekannte Felder werden ignoriert; aus den Dateinamen (`assets[].name`) kommen die Store-Freigaben
/// ([`Stores`]) und die Update-Pakete ([`Packages`]). Keine Liste → [`MSG_FAILED_INVALID`].
pub fn parse_releases(body: &[u8]) -> Result<Vec<Release>, &'static str> {
    let list: Vec<serde_json::Value> = serde_json::from_slice(body).map_err(|_| MSG_FAILED_INVALID)?;
    Ok(list
        .iter()
        .filter(|r| !r.get("draft").and_then(serde_json::Value::as_bool).unwrap_or(false))
        .filter_map(|r| {
            let version = version_from_tag(r.get("tag_name")?.as_str()?)?;
            let prerelease = r.get("prerelease").and_then(serde_json::Value::as_bool).unwrap_or(false);
            let assets = r.get("assets").and_then(serde_json::Value::as_array);
            let names: Vec<&str> = assets.into_iter().flatten().filter_map(|a| a.get("name")?.as_str()).collect();
            let packages = Packages::from_asset_names(&version.to_string(), &names);
            Some(Release { version, prerelease, stores: Stores::from_asset_names(names.iter().copied()), packages })
        })
        .collect())
}

/// Ergebnis des Vergleichs mit der laufenden Version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Evaluation {
    /// keine neuere Version; `latest` = neueste in Frage kommende (`None`: keine)
    UpToDate {
        /// neueste in Frage kommende Version
        latest: Option<Version>,
    },
    /// neuere Version verfügbar
    Available {
        /// die neue Version
        latest: Version,
    },
}

/// Kommen Pre-Releases in Frage? Ja, solange die laufende Version `0.x` oder selbst eine Pre-Release-Version ist.
pub fn includes_prereleases(current: &Version) -> bool {
    current.is_initial_development() || current.is_prerelease()
}

/// Neueste in Frage kommende Version gegen die laufende.
pub fn evaluate(current: &Version, releases: &[Release]) -> Evaluation {
    let pre = includes_prereleases(current);
    let latest = releases
        .iter()
        .filter(|r| pre || !r.is_prerelease())
        .map(|r| &r.version)
        .max_by(|a, b| a.cmp_precedence(b))
        .cloned();
    match latest {
        Some(v) if v.cmp_precedence(current) == Ordering::Greater => Evaluation::Available { latest: v },
        latest => Evaluation::UpToDate { latest },
    }
}

/// Release-Seite eines Tags (`…/releases/tag/v0.3.0`); nur Zeichen aus SemVer, sonst die Liste aller Releases.
pub fn release_page(tag: &str) -> String {
    if !tag.is_empty() && tag.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+')) {
        format!("{REPOSITORY_URL}/releases/tag/{tag}")
    } else {
        format!("{REPOSITORY_URL}/releases")
    }
}

// ================================================================================================
// Transport
// ================================================================================================

/// Transport der Update-Prüfung: der echte über `pida-net` ([`NetTransport`]) bzw. in Tests ein Ersatz
/// (`CoreOptions::update_transport`). Erhält den fertigen Request ([`releases_request`]) und die
/// Netz-Konfiguration ([`net_config`]).
#[async_trait::async_trait]
pub trait UpdateTransport: Send + Sync {
    /// Führt den Request aus (Antwortkörper vollständig gelesen).
    async fn fetch(&self, config: &NetConfig, request: Request) -> Result<Response, NetError>;
}

/// `pida-net` mit `Purpose::UpdateCheck` (ohne Cookies, Redirects, nur `https`, Proxy der Einstellungen) – für die
/// Prüfung der Releases und für das Laden eines Update-Pakets (Nachtrag 34).
#[derive(Debug, Default, Clone, Copy)]
pub struct NetTransport;

#[async_trait::async_trait]
impl UpdateTransport for NetTransport {
    async fn fetch(&self, config: &NetConfig, request: Request) -> Result<Response, NetError> {
        HttpClient::new(config, Purpose::UpdateCheck)?.execute(request).await
    }
}

/// Der Request: `GET` [`RELEASES_API`] ohne Abfrage, nur mit `Accept` und `X-GitHub-Api-Version` (der
/// User-Agent kommt aus [`NetConfig`]). Keine Kennungen.
pub fn releases_request() -> Result<Request, NetError> {
    let url = Url::parse(RELEASES_API).map_err(|e| NetError::InvalidUrl(e.to_string()))?;
    Ok(Request::get(url)
        .with_header("Accept", "application/vnd.github+json")
        .with_header("X-GitHub-Api-Version", "2022-11-28"))
}

/// Netz-Konfiguration: Proxy der Einstellungen, Standard-User-Agent (`PIDA v<Version>`), Zeit- und Größenlimit.
pub fn net_config(proxy: ProxyConfig) -> NetConfig {
    NetConfig {
        proxy,
        user_agent: None,
        connect_timeout: CONNECT_TIMEOUT,
        request_timeout: Some(REQUEST_TIMEOUT),
        max_body: MAX_RESPONSE_BYTES,
    }
}

/// Grund (i18n-ID) für einen Netzfehler.
pub fn reason_for_error(e: &NetError) -> &'static str {
    match e {
        NetError::Timeout => MSG_FAILED_TIMEOUT,
        NetError::Proxy(_) => MSG_FAILED_PROXY,
        NetError::Tls(_) => MSG_FAILED_TLS,
        NetError::Connect(_) | NetError::NoResponse | NetError::ConnectionLost(_) => MSG_FAILED_OFFLINE,
        NetError::Body(_) | NetError::InvalidUrl(_) => MSG_FAILED_INVALID,
        // u. a. eine unbrauchbare manuelle Proxy-Angabe (Host, Port) oder eine Adresse ohne `https`
        NetError::Config(_) => MSG_FAILED_PROXY,
    }
}

/// Grund für eine Antwort mit HTTP-Status ≠ 200. GitHub begrenzt Anfragen ohne Anmeldung (60 je Stunde und
/// IP-Adresse) mit 429 bzw. 403 samt `x-ratelimit-remaining: 0` oder `retry-after`; ein anderes 403 ist eine Sperre
/// (oft eine Filterregel im Netz bzw. am Proxy) – „zu viele Anfragen“ wäre dann irreführend.
pub fn reason_for_response(response: &Response) -> &'static str {
    let rate_limited = response.header("x-ratelimit-remaining").is_some_and(|v| v.trim() == "0")
        || response.header("retry-after").is_some();
    match response.status {
        429 => MSG_FAILED_RATE_LIMITED,
        403 if rate_limited => MSG_FAILED_RATE_LIMITED,
        403 => MSG_FAILED_FORBIDDEN,
        _ => MSG_FAILED_SERVER,
    }
}

/// Wartezeit bis zur nächsten **automatischen** Prüfung nach einem Fehler (Rate-Limit: eine Stunde).
pub fn auto_retry_after(reason: &str) -> Duration {
    if reason == MSG_FAILED_RATE_LIMITED { ABOUT_RECHECK_AFTER } else { ABOUT_RETRY_AFTER_FAILURE }
}

/// Fragt die Releases ab und liest sie (ohne Bewertung).
pub async fn fetch_releases(transport: &dyn UpdateTransport, proxy: ProxyConfig) -> Result<Vec<Release>, &'static str> {
    let request = releases_request().map_err(|e| reason_for_error(&e))?;
    let config = net_config(proxy);
    let response = match crate::rt::timeout(OVERALL_TIMEOUT, transport.fetch(&config, request)).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return Err(reason_for_error(&e)),
        Err(_) => return Err(MSG_FAILED_TIMEOUT),
    };
    if response.url.scheme() != "https" {
        return Err(MSG_FAILED_INVALID);
    }
    if response.status != 200 {
        tracing::info!(status = response.status, "Update-Prüfung: GitHub antwortet mit Fehler");
        return Err(reason_for_response(&response));
    }
    parse_releases(&response.body)
}

// ================================================================================================
// Update-Paket: laden und prüfen (Nachtrag 34)
// ================================================================================================

/// Adresse einer Datei eines Release (`…/releases/download/v0.9.6/<Name>`); nur Zeichen aus SemVer und sichere
/// Dateinamen.
pub fn package_url(version: &str, name: &str) -> Option<Url> {
    let safe = |s: &str| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
    };
    if !safe(version) || !safe(name) || name.starts_with('.') {
        return None;
    }
    Url::parse(&format!("{REPOSITORY_URL}/releases/download/v{version}/{name}")).ok()
}

/// Prüft die Signatur eines Pakets: `signature` ist der Inhalt der `.sig`-Datei (Base64 einer Minisign-Signatur,
/// wie sie `tauri signer sign` schreibt), `public_key` Base64 der Minisign-Schlüsseldatei.
///
/// Die Signatur gilt nur für **diese Datei unter diesem Namen**: Der mitsignierte Vermerk („trusted comment“) muss
/// `file:<file_name>` nennen. Der Name enthält Version und Plattform – ein älteres, korrekt signiertes Paket lässt
/// sich so nicht unter dem Namen einer neueren Version unterschieben (kein Zurückstufen).
pub fn verify_package(data: &[u8], signature: &str, public_key: &str, file_name: &str) -> bool {
    use base64::Engine as _;
    let decode = |s: &str| {
        let bytes = base64::engine::general_purpose::STANDARD.decode(s.trim()).ok()?;
        String::from_utf8(bytes).ok()
    };
    let (Some(key), Some(sig)) = (decode(public_key), decode(signature)) else { return false };
    let (Ok(key), Ok(sig)) = (minisign_verify::PublicKey::decode(&key), minisign_verify::Signature::decode(&sig))
    else {
        return false;
    };
    let named = format!("file:{file_name}");
    if file_name.is_empty() || !sig.trusted_comment().split('\t').any(|field| field == named) {
        return false;
    }
    key.verify(data, &sig, false).is_ok()
}

async fn fetch_file(transport: &dyn UpdateTransport, config: &NetConfig, url: Url) -> Result<Vec<u8>, &'static str> {
    let request = Request::get(url).with_header("Accept", "application/octet-stream");
    let response = match crate::rt::timeout(PACKAGE_TIMEOUT + OVERALL_TIMEOUT, transport.fetch(config, request)).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return Err(reason_for_error(&e)),
        Err(_) => return Err(MSG_FAILED_TIMEOUT),
    };
    if response.url.scheme() != "https" {
        return Err(MSG_FAILED_INVALID);
    }
    if response.status != 200 {
        tracing::info!(status = response.status, "Update-Paket: Server antwortet mit Fehler");
        return Err(reason_for_response(&response));
    }
    Ok(response.body)
}

/// Lädt Signatur und Paket der Version für `target` und prüft die Signatur gegen `public_key`. `Ok` nur mit gültiger
/// Signatur; sonst der Grund (`ng-update-failed-*`, [`MSG_INSTALL_SIGNATURE`]).
pub async fn download_package(
    transport: &dyn UpdateTransport,
    proxy: ProxyConfig,
    target: SelfUpdateTarget,
    version: &str,
    public_key: &str,
) -> Result<Vec<u8>, &'static str> {
    let name = target.package_name(version);
    let package_url = package_url(version, &name).ok_or(MSG_FAILED_INVALID)?;
    let signature_url = package_url_sig(version, &name).ok_or(MSG_FAILED_INVALID)?;
    let small = NetConfig { max_body: MAX_SIGNATURE_BYTES, ..net_config(proxy.clone()) };
    let signature = fetch_file(transport, &small, signature_url).await?;
    let signature = String::from_utf8(signature).map_err(|_| MSG_INSTALL_SIGNATURE)?;
    let large = NetConfig { request_timeout: Some(PACKAGE_TIMEOUT), max_body: MAX_PACKAGE_BYTES, ..net_config(proxy) };
    let data = fetch_file(transport, &large, package_url).await?;
    if !verify_package(&data, &signature, public_key, &name) {
        tracing::warn!(bytes = data.len(), "Update-Paket: Signatur ungültig – verworfen");
        return Err(MSG_INSTALL_SIGNATURE);
    }
    Ok(data)
}

fn package_url_sig(version: &str, name: &str) -> Option<Url> {
    package_url(version, &format!("{name}.sig"))
}

/// Stand des Updates in der App.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
enum InstallState {
    /// nichts läuft
    #[default]
    Idle,
    /// Paket der Version wird geladen
    Downloading { version: String },
    /// Paket geprüft, die Shell installiert
    Installing { version: String },
    /// nicht gelungen
    Failed { version: String, reason: &'static str },
}

// ================================================================================================
// Zwischenspeicher
// ================================================================================================

/// Eintrag des Zwischenspeichers.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct CachedRelease {
    tag: String,
    #[serde(default)]
    prerelease: bool,
    /// Store-Freigaben (iOS/Android)
    #[serde(default, skip_serializing_if = "Stores::is_empty")]
    stores: Stores,
    /// Update-Pakete (Windows, macOS)
    #[serde(default, skip_serializing_if = "Packages::is_empty")]
    packages: Packages,
}

/// Inhalt von [`CACHE_FILE`]: letzte erfolgreiche Prüfung samt Versionen und letzter Versuch – keine Kennungen.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct CacheFile {
    /// letzte erfolgreiche Prüfung (RFC 3339)
    #[serde(default)]
    checked_at: Option<String>,
    /// letzter Versuch, auch erfolglos (RFC 3339)
    #[serde(default)]
    attempted_at: Option<String>,
    /// gefundene Releases der letzten erfolgreichen Prüfung
    #[serde(default)]
    releases: Vec<CachedRelease>,
    /// Hinweis auf der Startseite für diese Version ausgeblendet (`dismiss_update_hint`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dismissed_version: Option<String>,
}

fn load_cache(path: &Path) -> CacheFile {
    pida_fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_cache(path: &Path, cache: &CacheFile) {
    let result = (|| -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            pida_fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        pida_fs::write(&tmp, serde_json::to_vec_pretty(cache).map_err(std::io::Error::other)?)?;
        pida_fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        tracing::warn!(kind = ?e.kind(), "Update-Prüfung: Zwischenspeicher nicht geschrieben");
    }
}

fn parse_time(s: Option<&str>) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(s?, &Rfc3339).ok()
}

/// Liegt `t` weniger als `max` zurück (leicht in der Zukunft zählt als „jetzt“, weiter in der Zukunft als alt)?
fn younger_than(t: OffsetDateTime, now: OffsetDateTime, max: Duration) -> bool {
    let age = now - t;
    age < time::Duration::try_from(max).unwrap_or(time::Duration::MAX)
        && age > -time::Duration::try_from(CLOCK_SLACK).unwrap_or(time::Duration::ZERO)
}

// ================================================================================================
// Zustand im Kern
// ================================================================================================

/// Anlass einer Prüfung.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckKind {
    /// automatisch beim Start (höchstens einmal je [`STARTUP_INTERVAL`]; Hinweis bei neuer Version)
    Startup,
    /// automatisch beim Öffnen von „Über PIDA“
    About,
    /// „Jetzt prüfen“ bzw. „Erneut prüfen“
    Explicit,
}

/// Ergebnis der letzten Prüfung.
#[derive(Debug, Clone)]
enum Outcome {
    /// erfolgreich (auch aus dem Zwischenspeicher)
    Checked { releases: Vec<Release>, at: OffsetDateTime },
    /// nicht möglich (Grund, Zeitpunkt)
    Failed { reason: &'static str, at: OffsetDateTime },
}

/// Update-Prüfung und Angaben für „Über PIDA“.
pub(crate) struct UpdateState {
    /// Version der App (`CoreConfig::app_version`)
    version: String,
    current: Option<Version>,
    transport: Option<Arc<dyn UpdateTransport>>,
    cache_file: PathBuf,
    cache: CacheFile,
    /// laufende Prüfung
    running: Option<CheckKind>,
    generation: u64,
    outcome: Option<Outcome>,
    /// letzte erfolgreiche Prüfung (für `checked_at`, auch nach einem Fehler)
    last_success: Option<OffsetDateTime>,
    /// das Ergebnis stammt von einer ausdrücklichen Prüfung (zeigt es auch bei ausgeschalteter automatischer
    /// Prüfung, bis der Schalter wechselt)
    explicit_result: bool,
    /// zuletzt gesehener Wert des Schalters (Wechsel → `explicit_result` verfällt)
    enabled_seen: Option<bool>,
    /// Update in der App: Stand und laufender Download (Generation)
    install: InstallState,
    install_generation: u64,
    /// Schlüssel der Update-Pakete ([`UPDATE_PUBLIC_KEY`]; Tests setzen ihren eigenen)
    public_key: String,
    /// Ordner für das geladene Paket
    package_dir: PathBuf,
}

impl std::fmt::Debug for UpdateState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UpdateState")
            .field("version", &self.version)
            .field("transport", &self.transport.is_some())
            .field("running", &self.running)
            .field("outcome", &self.outcome)
            .finish_non_exhaustive()
    }
}

impl UpdateState {
    /// Zustand beim Start: Version, Transport (`None` = nie prüfen) und Zwischenspeicher aus `cache_dir`.
    pub(crate) fn new(
        version: &str,
        transport: Option<Arc<dyn UpdateTransport>>,
        cache_dir: &Path,
        public_key: Option<&str>,
    ) -> UpdateState {
        let current = Version::parse(version.trim());
        if current.is_none() {
            tracing::warn!("Update-Prüfung: Version der App ist keine SemVer-Version – keine Prüfung");
        }
        let cache_file = cache_dir.join(CACHE_FILE);
        let cache = if transport.is_some() { load_cache(&cache_file) } else { CacheFile::default() };
        // ein Paket aus einem früheren Lauf (installiert bzw. abgebrochen) wird nicht mehr gebraucht
        if transport.is_some() {
            let _ = pida_fs::remove_dir_all(cache_dir.join(PACKAGE_DIR));
        }
        let checked = parse_time(cache.checked_at.as_deref());
        let outcome = checked.map(|at| Outcome::Checked {
            releases: cache
                .releases
                .iter()
                .filter_map(|r| {
                    Some(Release {
                        version: version_from_tag(&r.tag)?,
                        prerelease: r.prerelease,
                        stores: r.stores,
                        packages: r.packages,
                    })
                })
                .collect(),
            at,
        });
        UpdateState {
            version: version.to_owned(),
            current,
            transport,
            cache_file,
            cache,
            running: None,
            generation: 0,
            outcome,
            last_success: checked,
            explicit_result: false,
            enabled_seen: None,
            install: InstallState::Idle,
            install_generation: 0,
            public_key: public_key.unwrap_or(UPDATE_PUBLIC_KEY).to_owned(),
            package_dir: cache_dir.join(PACKAGE_DIR),
        }
    }

    /// Automatische Prüfung beim Öffnen von „Über PIDA“ fällig? Ohne Ergebnis ja; nach einem Erfolg, wenn er älter als
    /// [`ABOUT_RECHECK_AFTER`] ist; nach einem Fehler erst nach [`auto_retry_after`] (nicht bei jedem Öffnen).
    fn about_recheck_due(&self) -> bool {
        let now = OffsetDateTime::now_utc();
        match &self.outcome {
            None => true,
            Some(Outcome::Checked { at, .. }) => !younger_than(*at, now, ABOUT_RECHECK_AFTER),
            Some(Outcome::Failed { reason, at }) => !younger_than(*at, now, auto_retry_after(reason)),
        }
    }

    /// Versuch (auch erfolglos) beim Start jünger als [`STARTUP_INTERVAL`]?
    fn attempted_recently(&self) -> bool {
        let last = parse_time(self.cache.attempted_at.as_deref()).or(self.last_success);
        last.is_some_and(|t| younger_than(t, OffsetDateTime::now_utc(), STARTUP_INTERVAL))
    }
}

impl CoreTask {
    /// Prüft der Kern hier überhaupt? Nur mit Oberfläche (Desktop, iOS, Android), mit Transport und SemVer-Version.
    pub(crate) fn updates_supported(&self) -> bool {
        !self.headless && self.updates.transport.is_some() && self.updates.current.is_some()
    }

    /// Releases, die hier in Frage kommen: am Desktop alle, auf iOS/Android nur die für den Store freigegebenen.
    fn obtainable(&self, releases: &[Release]) -> Vec<Release> {
        let platform = self.mobile.platform;
        releases
            .iter()
            .filter(|r| match platform {
                Platform::Android => r.stores.android,
                Platform::Ios => r.stores.ios,
                Platform::Windows | Platform::MacOs | Platform::Linux => true,
            })
            .cloned()
            .collect()
    }

    /// Wohin der Hinweis führt: am Desktop auf die Release-Seite, auf iOS/Android in den Store.
    fn update_url(&self, version: &str) -> String {
        match self.mobile.platform {
            Platform::Android => PLAY_STORE_URL.to_owned(),
            Platform::Ios => TESTFLIGHT_URL.to_owned(),
            Platform::Windows | Platform::MacOs | Platform::Linux => release_page(&format!("v{version}")),
        }
    }

    /// Richtlinie `update_check = false`: nie prüfen, auch nicht auf Klick.
    fn update_policy_off(&self) -> bool {
        self.cfg.policy.as_ref().and_then(|p| p.update_check) == Some(false)
    }

    /// Automatische Prüfung an (Richtlinie vor Einstellung)?
    fn update_auto_enabled(&self) -> bool {
        self.cfg.effective().update_check()
    }

    /// Beim Start: im Hintergrund prüfen, wenn erlaubt und der letzte Versuch mindestens [`STARTUP_INTERVAL`] zurückliegt.
    pub(crate) fn update_check_on_startup(&mut self) {
        self.updates.enabled_seen = Some(self.update_auto_enabled());
        if !self.updates_supported() || self.update_policy_off() || !self.update_auto_enabled() {
            return;
        }
        if self.updates.attempted_recently() {
            tracing::debug!("Update-Prüfung: letzter Versuch jünger als 24 h – beim Start keine Prüfung");
            return;
        }
        self.begin_update_check(CheckKind::Startup);
    }

    /// `UiEvent::CheckForUpdates`: beim Öffnen von „Über PIDA“ (`explicit = false`) bzw. auf Klick.
    pub(crate) fn check_for_updates(&mut self, explicit: bool) {
        if !self.updates_supported() {
            tracing::debug!("Update-Prüfung hier nicht vorgesehen – ignoriert");
            return;
        }
        if self.update_policy_off() {
            tracing::info!("Update-Prüfung per Richtlinie abgeschaltet – ignoriert");
            return;
        }
        if self.updates.running.is_some() {
            return;
        }
        if !explicit && (!self.update_auto_enabled() || !self.updates.about_recheck_due()) {
            return;
        }
        self.begin_update_check(if explicit { CheckKind::Explicit } else { CheckKind::About });
    }

    fn begin_update_check(&mut self, kind: CheckKind) {
        let Some(transport) = self.updates.transport.clone() else { return };
        self.updates.generation += 1;
        self.updates.running = Some(kind);
        let generation = self.updates.generation;
        let proxy = crate::backends::proxy_config(&self.cfg);
        let shared = self.shared.clone();
        tracing::info!(kind = ?kind, "Update-Prüfung beginnt");
        crate::rt::spawn(async move {
            let result = fetch_releases(transport.as_ref(), proxy).await;
            shared.send(Msg::UpdateChecked { generation, kind, result });
        });
    }

    /// Ergebnis einer Prüfung (`Msg::UpdateChecked`).
    pub(crate) fn on_update_checked(
        &mut self,
        generation: u64,
        kind: CheckKind,
        result: Result<Vec<Release>, &'static str>,
    ) {
        if generation != self.updates.generation || self.updates.running.is_none() {
            return;
        }
        self.updates.running = None;
        let now = OffsetDateTime::now_utc();
        let stamp = crate::workspace::rfc3339(crate::plan::local_now());
        self.updates.cache.attempted_at = Some(stamp.clone());
        self.updates.explicit_result = kind == CheckKind::Explicit;
        match result {
            Ok(mut releases) => {
                releases.sort_by(|a, b| b.version.cmp_precedence(&a.version));
                releases.truncate(MAX_CACHED_RELEASES);
                self.updates.cache.checked_at = Some(stamp);
                self.updates.cache.releases = releases
                    .iter()
                    .map(|r| CachedRelease {
                        tag: r.tag(),
                        prerelease: r.prerelease,
                        stores: r.stores,
                        packages: r.packages,
                    })
                    .collect();
                self.updates.last_success = Some(now);
                let evaluation = self.updates.current.as_ref().map(|c| evaluate(c, &self.obtainable(&releases)));
                match &evaluation {
                    Some(Evaluation::Available { latest }) => {
                        tracing::info!(latest = %latest, "Update-Prüfung: neue Version verfügbar");
                    }
                    Some(Evaluation::UpToDate { latest }) => tracing::info!(
                        latest = %latest.as_ref().map(ToString::to_string).unwrap_or_default(),
                        "Update-Prüfung: auf dem neuesten Stand"
                    ),
                    None => {}
                }
                self.updates.outcome = Some(Outcome::Checked { releases, at: now });
            }
            Err(reason) => {
                tracing::warn!(reason, "Update-Prüfung nicht möglich");
                self.updates.outcome = Some(Outcome::Failed { reason, at: now });
            }
        }
        let file = self.updates.cache_file.clone();
        save_cache(&file, &self.updates.cache);
    }

    /// Nach jeder Nachricht: Wechselt der Schalter, gilt ein Ergebnis aus „Jetzt prüfen“ nicht mehr als Ausnahme.
    pub(crate) fn sync_update_setting(&mut self) {
        let enabled = self.update_auto_enabled();
        if self.updates.enabled_seen.is_some_and(|seen| seen != enabled) {
            self.updates.explicit_result = false;
        }
        self.updates.enabled_seen = Some(enabled);
    }

    /// `ViewState::about`.
    pub(crate) fn about_view(&self) -> AboutView {
        let version = &self.updates.version;
        AboutView {
            version: version.clone(),
            release_date: RELEASE_DATE.to_owned(),
            release_notes_url: release_page(&format!("v{version}")),
            source_url: REPOSITORY_URL.to_owned(),
            update: self.update_view(),
        }
    }

    /// `ViewState::update_hint`: eine neue Version ist bekannt (auch aus dem Zwischenspeicher, auch während einer
    /// weiteren Prüfung), die automatische Prüfung ist an (Richtlinie vor Einstellung) und der Hinweis wurde für diese
    /// Version nicht ausgeblendet.
    pub(crate) fn update_hint_view(&self) -> Option<UpdateHintView> {
        if !self.updates_supported() || self.update_policy_off() || !self.update_auto_enabled() {
            return None;
        }
        let latest = self.available_version()?;
        if self.updates.cache.dismissed_version.as_deref() == Some(latest.as_str()) {
            return None;
        }
        Some(UpdateHintView { release_url: self.update_url(&latest), version: latest })
    }

    /// `UiEvent::DismissUpdateHint`: den Hinweis für die angezeigte Version ausblenden (eine neuere erscheint wieder).
    pub(crate) fn dismiss_update_hint(&mut self) {
        let Some(latest) = self.available_version() else { return };
        self.updates.cache.dismissed_version = Some(latest);
        let file = self.updates.cache_file.clone();
        save_cache(&file, &self.updates.cache);
    }

    /// Update in der App möglich? Ziel dieser Installation (Shell) und neue Version, für die beim Release ein
    /// signiertes Paket liegt; nie mit Richtlinie „keine Update-Prüfung“.
    fn self_update_offer(&self) -> Option<(SelfUpdateTarget, String)> {
        if !self.updates_supported() || self.update_policy_off() {
            return None;
        }
        let target = self.shared.shell()?.self_update_target()?;
        let latest = self.available_version()?;
        let tag = format!("v{latest}");
        let packages = self.updates.cache.releases.iter().find(|r| r.tag == tag)?.packages;
        packages.has(target).then_some((target, latest))
    }

    /// Läuft gerade eine Signatur (auch im Stapel bzw. beim Fortsetzen) oder ist ein Ergebnis noch nicht gespeichert
    /// (Speichern-Dialog, Rückfrage, geparkt, Schreiben nach „Stapel abbrechen“)? Dann wird nicht neu gestartet.
    fn signing_in_progress(&self) -> bool {
        let writing = self.state.queue().and_then(|q| q.batch.as_ref()).is_some_and(|b| b.writing.is_some());
        writing
            || matches!(
                self.state,
                pida_workflow::State::Signing { .. }
                    | pida_workflow::State::BatchSigning { .. }
                    | pida_workflow::State::Resuming { .. }
                    | pida_workflow::State::Output { saved: None, .. }
            )
    }

    /// `ViewState::update_install`.
    pub(crate) fn update_install_view(&self) -> Option<UpdateInstallView> {
        let view = |version: &str, state, reason: Option<&str>| UpdateInstallView {
            version: version.to_owned(),
            state,
            reason: reason.map(str::to_owned),
        };
        match &self.updates.install {
            InstallState::Downloading { version } => Some(view(version, UpdateInstallState::Downloading, None)),
            InstallState::Installing { version } => Some(view(version, UpdateInstallState::Installing, None)),
            InstallState::Failed { version, reason } => Some(view(version, UpdateInstallState::Failed, Some(reason))),
            InstallState::Idle => {
                let (_, version) = self.self_update_offer()?;
                Some(view(&version, UpdateInstallState::Available, None))
            }
        }
    }

    /// `UiEvent::InstallUpdate`: Paket laden, prüfen, installieren. Nur mit Angebot und nicht während eines Downloads
    /// bzw. einer Installation; nach einem Fehler ein neuer Versuch.
    pub(crate) fn install_update(&mut self) {
        if matches!(self.updates.install, InstallState::Downloading { .. } | InstallState::Installing { .. }) {
            return;
        }
        let Some((target, version)) = self.self_update_offer() else {
            tracing::debug!("Update in der App hier nicht möglich – ignoriert");
            // ein früherer Fehlversuch ohne Angebot (Version zurückgezogen, Richtlinie): kein toter Knopf
            self.updates.install = InstallState::Idle;
            return;
        };
        if self.signing_in_progress() {
            tracing::debug!("Update in der App: während des Signierens nicht – ignoriert");
            return;
        }
        let Some(transport) = self.updates.transport.clone() else { return };
        self.updates.install_generation += 1;
        self.updates.install = InstallState::Downloading { version: version.clone() };
        let generation = self.updates.install_generation;
        let proxy = crate::backends::proxy_config(&self.cfg);
        let key = self.updates.public_key.clone();
        let shared = self.shared.clone();
        tracing::info!(version = %version, "Update-Paket wird geladen");
        crate::rt::spawn(async move {
            let result = download_package(transport.as_ref(), proxy, target, &version, &key).await;
            shared.send(Msg::UpdateDownloaded { generation, version, target, result });
        });
    }

    /// Ergebnis des Downloads (`Msg::UpdateDownloaded`): geprüftes Paket ablegen und der Shell übergeben.
    pub(crate) fn on_update_downloaded(
        &mut self,
        generation: u64,
        version: &str,
        target: SelfUpdateTarget,
        result: Result<Vec<u8>, &'static str>,
    ) {
        if generation != self.updates.install_generation
            || !matches!(self.updates.install, InstallState::Downloading { .. })
        {
            return;
        }
        let fail = |reason: &'static str| InstallState::Failed { version: version.to_owned(), reason };
        let data = match result {
            Ok(data) => data,
            Err(reason) => {
                tracing::warn!(reason, "Update-Paket nicht geladen");
                self.updates.install = fail(reason);
                return;
            }
        };
        let Some(shell) = self.shared.shell() else {
            self.updates.install = fail(MSG_INSTALL_FAILED);
            return;
        };
        // Der Download kann Minuten dauern: Läuft inzwischen eine Signatur, wird nicht neu gestartet
        if self.signing_in_progress() {
            tracing::info!("Update geladen, aber es wird gerade signiert – nicht installiert");
            self.updates.install = fail(MSG_INSTALL_BUSY);
            return;
        }
        // nur das eine, geprüfte Paket im Ordner (ein älteres bzw. abgebrochenes fällt weg)
        let dir = self.updates.package_dir.clone();
        let path = dir.join(target.package_name(version));
        let stored = (|| -> std::io::Result<()> {
            let _ = pida_fs::remove_dir_all(&dir);
            pida_fs::create_dir_all(&dir)?;
            pida_fs::write(&path, &data)
        })();
        if let Err(e) = stored {
            tracing::warn!(kind = ?e.kind(), "Update-Paket nicht gespeichert");
            self.updates.install = fail(MSG_INSTALL_FAILED);
            return;
        }
        tracing::info!(version, bytes = data.len(), "Update-Paket geprüft – Installation beginnt");
        match shell.install_update(&path, version) {
            Ok(()) => self.updates.install = InstallState::Installing { version: version.to_owned() },
            Err(kind) => {
                tracing::warn!(kind = %kind, "Update nicht installiert");
                let _ = pida_fs::remove_dir_all(&dir);
                self.updates.install = fail(MSG_INSTALL_FAILED);
            }
        }
    }

    /// Neue Version nach der letzten erfolgreichen Prüfung (Zwischenspeicher – gilt auch nach einem späteren Fehler).
    fn available_version(&self) -> Option<String> {
        let current = self.updates.current.as_ref()?;
        self.updates.cache.checked_at.as_ref()?;
        let releases: Vec<Release> = self
            .updates
            .cache
            .releases
            .iter()
            .filter_map(|r| {
                Some(Release {
                    version: version_from_tag(&r.tag)?,
                    prerelease: r.prerelease,
                    stores: r.stores,
                    packages: r.packages,
                })
            })
            .collect();
        match evaluate(current, &self.obtainable(&releases)) {
            Evaluation::Available { latest } => Some(latest.to_string()),
            Evaluation::UpToDate { .. } => None,
        }
    }

    fn update_view(&self) -> Option<UpdateCheckView> {
        if !self.updates_supported() {
            return None;
        }
        let u = &self.updates;
        let checked_at =
            u.last_success.map(|t| crate::workspace::rfc3339(t.to_offset(crate::plan::local_now().offset())));
        let view = |state| UpdateCheckView {
            state,
            latest_version: None,
            release_url: None,
            checked_at: checked_at.clone(),
            reason: None,
        };
        if self.update_policy_off() {
            return Some(view(UpdateCheckState::PolicyOff));
        }
        if u.running.is_some() {
            return Some(view(UpdateCheckState::Checking));
        }
        if !self.update_auto_enabled() && !u.explicit_result {
            return Some(view(UpdateCheckState::Disabled));
        }
        let current = u.current.as_ref()?;
        Some(match &u.outcome {
            None => view(UpdateCheckState::Unchecked),
            Some(Outcome::Failed { reason, .. }) => {
                UpdateCheckView { reason: Some((*reason).to_owned()), ..view(UpdateCheckState::Failed) }
            }
            Some(Outcome::Checked { releases, .. }) => match evaluate(current, &self.obtainable(releases)) {
                Evaluation::Available { latest } => UpdateCheckView {
                    latest_version: Some(latest.to_string()),
                    release_url: Some(self.update_url(&latest.to_string())),
                    ..view(UpdateCheckState::Available)
                },
                Evaluation::UpToDate { latest } => UpdateCheckView {
                    latest_version: latest.map(|v| v.to_string()),
                    ..view(UpdateCheckState::UpToDate)
                },
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap_or_else(|| panic!("{s}"))
    }

    fn rel(tag: &str, prerelease: bool) -> Release {
        Release {
            version: version_from_tag(tag).unwrap(),
            prerelease,
            stores: Stores::default(),
            packages: Packages::default(),
        }
    }

    #[test]
    fn semver_parsing() {
        for ok in
            ["0.2.0", "1.0.0", "1.0.0-rc.1", "1.0.0-alpha.beta", "1.0.0+20261017", "1.0.0-0.3.7", "10.20.30-x-y.1+b.2"]
        {
            assert_eq!(v(ok).to_string(), ok);
        }
        for bad in [
            "",
            "1",
            "1.0",
            "1.0.0.0",
            "01.0.0",
            "1.02.0",
            "1.0.0-",
            "1.0.0-01",
            "1.0.0-a..b",
            "1.0.0+",
            "v1.0.0",
            "1.0.0-ä",
            " 1.0.0",
            "1.0.x",
        ] {
            assert!(Version::parse(bad).is_none(), "{bad:?}");
        }
        assert!(v("1.0.0-rc.1").is_prerelease() && !v("1.0.0+b").is_prerelease());
        assert!(v("0.9.9").is_initial_development() && !v("1.0.0").is_initial_development());
        assert_eq!(version_from_tag("v0.2.0"), Some(v("0.2.0")));
        assert_eq!(version_from_tag("0.2.0"), None, "nur Tags `v<semver>`");
        assert_eq!(version_from_tag("release-1"), None);
    }

    /// SemVer 2.0.0 §11: 1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-alpha.beta < 1.0.0-beta < 1.0.0-beta.2 <
    /// 1.0.0-beta.11 < 1.0.0-rc.1 < 1.0.0; Build-Metadaten zählen nicht.
    #[test]
    fn semver_precedence() {
        let order = [
            "0.1.0",
            "0.2.0-rc.1",
            "0.2.0",
            "0.10.0",
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
            "1.0.1",
            "1.1.0",
            "2.0.0",
        ];
        for w in order.windows(2) {
            assert_eq!(v(w[0]).cmp_precedence(&v(w[1])), Ordering::Less, "{} < {}", w[0], w[1]);
            assert_eq!(v(w[1]).cmp_precedence(&v(w[0])), Ordering::Greater);
        }
        assert_eq!(v("1.0.0+a").cmp_precedence(&v("1.0.0+b")), Ordering::Equal);
        assert_eq!(v("1.0.0-1").cmp_precedence(&v("1.0.0-a")), Ordering::Less, "numerisch vor alphanumerisch");
    }

    #[test]
    fn releases_from_the_github_api() {
        let body = br#"[
            {"tag_name":"v0.3.0","draft":true,"prerelease":false,"html_url":"https://github.com/a-sit/pida/releases/tag/v0.3.0"},
            {"tag_name":"v0.2.1-rc.1","draft":false,"prerelease":true,"name":"RC","assets":[]},
            {"tag_name":"v0.2.0","draft":false,"prerelease":true},
            {"tag_name":"nightly","draft":false,"prerelease":true},
            {"tag_name":"v0.1.0"},
            {"name":"ohne Tag"},
            42
        ]"#;
        let list = parse_releases(body).unwrap();
        assert_eq!(
            list,
            vec![rel("v0.2.1-rc.1", true), rel("v0.2.0", true), rel("v0.1.0", false)],
            "ohne Entwurf und fremde Tags"
        );
        assert_eq!(parse_releases(b"[]").unwrap(), Vec::new());
        for bad in [&b"{\"message\":\"Not Found\"}"[..], b"<html>", b"", b"null"] {
            assert_eq!(parse_releases(bad), Err(MSG_FAILED_INVALID), "{}", String::from_utf8_lossy(bad));
        }
    }

    /// Pre-Releases zählen nur für `0.x` bzw. Pre-Release-Versionen; Entwürfe nie (schon beim Lesen entfernt).
    #[test]
    fn prerelease_rule() {
        let today = [rel("v0.2.0", true), rel("v0.1.0", true)];
        assert_eq!(evaluate(&v("0.2.0"), &today), Evaluation::UpToDate { latest: Some(v("0.2.0")) });
        assert_eq!(evaluate(&v("0.1.0"), &today), Evaluation::Available { latest: v("0.2.0") });
        // eine Entwicklerversion vor dem nächsten Release ist auf dem neuesten Stand
        assert_eq!(evaluate(&v("0.3.0"), &today), Evaluation::UpToDate { latest: Some(v("0.2.0")) });
        let mixed = [rel("v1.1.0-rc.1", true), rel("v1.0.1", false), rel("v1.0.2", true), rel("v1.0.0", false)];
        // stabile Version: nur stabile Releases (weder Kennzeichen noch SemVer-Pre-Release)
        assert_eq!(evaluate(&v("1.0.0"), &mixed), Evaluation::Available { latest: v("1.0.1") });
        assert_eq!(evaluate(&v("1.0.1"), &mixed), Evaluation::UpToDate { latest: Some(v("1.0.1")) });
        // eine Pre-Release-Version sieht auch Pre-Releases
        assert_eq!(evaluate(&v("1.1.0-beta.2"), &mixed), Evaluation::Available { latest: v("1.1.0-rc.1") });
        assert_eq!(evaluate(&v("1.1.0-rc.1"), &mixed), Evaluation::UpToDate { latest: Some(v("1.1.0-rc.1")) });
        // ein SemVer-Pre-Release ohne Kennzeichen zählt trotzdem als Pre-Release
        assert_eq!(evaluate(&v("1.0.1"), &[rel("v1.1.0-rc.1", false)]), Evaluation::UpToDate { latest: None });
        assert_eq!(evaluate(&v("1.0.0"), &[]), Evaluation::UpToDate { latest: None });
        assert!(includes_prereleases(&v("0.2.0")) && includes_prereleases(&v("2.0.0-rc.1")));
        assert!(!includes_prereleases(&v("1.0.0")));
    }

    #[test]
    fn request_carries_no_identifiers() {
        let r = releases_request().unwrap();
        assert_eq!(r.method, pida_net::Method::Get);
        assert_eq!(r.url.as_str(), RELEASES_API);
        assert_eq!(r.url.scheme(), "https");
        assert!(r.url.query().is_none() && r.url.fragment().is_none(), "keine Abfrageparameter");
        assert!(r.url.username().is_empty() && r.url.password().is_none());
        let names: Vec<String> = r.headers.iter().map(|(k, _)| k.to_ascii_lowercase()).collect();
        assert_eq!(names, ["accept", "x-github-api-version"], "nur diese Header");
        assert_eq!(r.body, pida_net::Body::Empty);
        let c = net_config(ProxyConfig::None);
        assert_eq!(c.effective_user_agent(), pida_net::DEFAULT_USER_AGENT, "der übliche User-Agent");
        assert_eq!(c.max_body, MAX_RESPONSE_BYTES);
        assert_eq!(c.request_timeout, Some(REQUEST_TIMEOUT));
        assert!(!Purpose::UpdateCheck.uses_cookies() && Purpose::UpdateCheck.requires_https());
    }

    #[test]
    fn reasons_for_errors_and_status() {
        assert_eq!(reason_for_error(&NetError::Timeout), MSG_FAILED_TIMEOUT);
        assert_eq!(reason_for_error(&NetError::Connect("dns".into())), MSG_FAILED_OFFLINE);
        assert_eq!(reason_for_error(&NetError::NoResponse), MSG_FAILED_OFFLINE);
        assert_eq!(reason_for_error(&NetError::Proxy("407".into())), MSG_FAILED_PROXY);
        assert_eq!(reason_for_error(&NetError::Tls("cert".into())), MSG_FAILED_TLS);
        assert_eq!(reason_for_error(&NetError::Body("zu groß".into())), MSG_FAILED_INVALID);
        let response = |status: u16, headers: &[(&str, &str)]| Response {
            status,
            reason: String::new(),
            url: Url::parse(RELEASES_API).unwrap(),
            headers: headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
            body: Vec::new(),
        };
        let reason = |status: u16, headers: &[(&str, &str)]| reason_for_response(&response(status, headers));
        // Rate-Limit der GitHub-API: 429, bzw. 403 mit `x-ratelimit-remaining: 0` (primär) oder `retry-after` (sekundär)
        assert_eq!(reason(429, &[]), MSG_FAILED_RATE_LIMITED);
        assert_eq!(
            reason(403, &[("x-ratelimit-remaining", "0"), ("x-ratelimit-reset", "1792224000")]),
            MSG_FAILED_RATE_LIMITED
        );
        assert_eq!(reason(403, &[("retry-after", "60")]), MSG_FAILED_RATE_LIMITED);
        // ein anderes 403 (z. B. die Sperrseite eines Proxys) ist kein Rate-Limit
        assert_eq!(reason(403, &[]), MSG_FAILED_FORBIDDEN);
        assert_eq!(reason(403, &[("x-ratelimit-remaining", "59")]), MSG_FAILED_FORBIDDEN);
        assert_eq!(reason(404, &[]), MSG_FAILED_SERVER);
        assert_eq!(reason(502, &[("retry-after", "5")]), MSG_FAILED_SERVER);
        // automatisch erneut: nach einem Rate-Limit erst nach einer Stunde, sonst nach 15 Minuten
        assert_eq!(auto_retry_after(MSG_FAILED_RATE_LIMITED), ABOUT_RECHECK_AFTER);
        for r in [MSG_FAILED_OFFLINE, MSG_FAILED_TIMEOUT, MSG_FAILED_FORBIDDEN, MSG_FAILED_SERVER, MSG_FAILED_INVALID] {
            assert_eq!(auto_retry_after(r), ABOUT_RETRY_AFTER_FAILURE, "{r}");
        }
    }

    #[test]
    fn release_pages() {
        assert_eq!(release_page("v0.2.0"), "https://github.com/a-sit/pida/releases/tag/v0.2.0");
        assert_eq!(release_page("v1.0.0-rc.1+b"), "https://github.com/a-sit/pida/releases/tag/v1.0.0-rc.1+b");
        assert_eq!(release_page("v0.2/../x"), "https://github.com/a-sit/pida/releases");
        assert_eq!(release_page(""), "https://github.com/a-sit/pida/releases");
    }

    #[test]
    fn release_date_is_an_iso_date() {
        let d = RELEASE_DATE.as_bytes();
        assert_eq!(d.len(), 10, "{RELEASE_DATE}");
        assert!(d.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() }));
        let year: u16 = RELEASE_DATE[..4].parse().unwrap();
        assert!(year >= 2026, "{RELEASE_DATE}");
    }

    #[test]
    fn age_with_clock_slack() {
        let now = OffsetDateTime::now_utc();
        let day = Duration::from_secs(86_400);
        assert!(younger_than(now - time::Duration::hours(23), now, day));
        assert!(!younger_than(now - time::Duration::hours(25), now, day));
        assert!(younger_than(now + time::Duration::minutes(2), now, day), "kleine Abweichung der Uhr");
        assert!(!younger_than(now + time::Duration::hours(3), now, day), "weit in der Zukunft = veraltet");
    }

    #[test]
    fn cache_file_round_trip_without_identifiers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cache").join(CACHE_FILE);
        let cache = CacheFile {
            checked_at: Some("2026-10-17T10:00:00+02:00".into()),
            attempted_at: Some("2026-10-17T10:00:00+02:00".into()),
            releases: vec![CachedRelease {
                tag: "v0.2.0".into(),
                prerelease: true,
                stores: Stores::default(),
                packages: Packages::default(),
            }],
            dismissed_version: None,
        };
        save_cache(&path, &cache);
        assert_eq!(load_cache(&path), cache);
        let text = pida_fs::read_to_string(&path).unwrap();
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        let mut keys: Vec<&String> = json.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["attempted_at", "checked_at", "releases"]);
        pida_fs::write(&path, b"kaputt").unwrap();
        assert_eq!(load_cache(&path), CacheFile::default(), "unlesbar = leer");
    }
}
