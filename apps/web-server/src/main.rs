//! `pida-web-server` – Server der Web-Variante (Konzept Webdienst, Variante E).
//!
//! - **Oberfläche:** liefert `apps/web/dist` statisch aus (HTML, JavaScript, WebAssembly).
//! - **Rückkanal** ([`relay`]): DataURL für die SL-Befehlskette des A-Trust-Overlays (`/api/sl/…`).
//! - **`/api/config`:** SL-Endpunkt für das Overlay (A-Trust bzw. Testgegenstelle).
//! - **Testgegenstelle** ([`mock`], nur `--mock-atrust`): ersetzt A-Trust für lokale Tests.
//!
//! ```text
//! pida-web-server [--bind 127.0.0.1:1442] [--dir apps/web/dist] [--sl-endpoint URL]
//!                 [--mock-atrust testdata/keystores/test-rsa2048.p12 --mock-password test]
//! ```
//!
//! Im Betrieb steht davor ein TLS-Proxy, der unter der öffentlichen Adresse erreichbar ist: A-Trust muss die
//! DataURL (`https://<host>/api/sl/data/<id>`) erreichen können. Gespeichert wird nichts; SL-Inhalte liegen nur bis zur
//! Weitergabe im Speicher und werden nicht protokolliert.

mod budget;
mod form;
mod mock;
mod relay;

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, IF_NONE_MATCH};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};

use tokio::sync::Semaphore;

use crate::budget::{Budget, Permit};
use crate::relay::{Answer, Command, Relay, RelayError, Reply};

/// Produktiv-Endpunkt von A-Trust (SL-HTTPS-Binding).
const ATRUST_ENDPOINT: &str = "https://service.a-trust.at/mobile/https-security-layer-request/default.aspx";
/// Höchstgröße der SL-Antwort von A-Trust an die DataURL (Zertifikat bzw. CMS ohne Dokument: einige 10 KB).
const MAX_DATA_URL_BODY: usize = 1 << 20;
/// Höchstgröße eines Befehls der Seite (Dokument als Base64): A-Trust nimmt höchstens 20 MB an (der Kern lehnt
/// größere PDFs schon beim Laden ab, `MAX_DOCUMENT_BYTES`), Base64 macht daraus knapp 27 MB.
const MAX_COMMAND_BODY: usize = 28 << 20;
/// So lange darf der Kopf einer Anfrage brauchen (sonst hält eine stumme Verbindung den Platz beliebig lange).
const HEADER_TIMEOUT: Duration = Duration::from_secs(20);
/// So lange darf der Rumpf einer Anfrage brauchen (Dokument als Base64 über eine langsame Leitung).
const BODY_TIMEOUT: Duration = Duration::from_secs(120);
/// Pause nach einem Fehler beim Annehmen einer Verbindung (z. B. keine freien Dateideskriptoren).
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// Speicher für Befehle (mit Dokument): insgesamt und je Client. `MemoryMax` im Dienst liegt über der Summe.
const COMMAND_BUDGET: (usize, usize) = (384 << 20, 192 << 20);
/// Speicher für SL-Antworten: insgesamt und je Client. Getrennt, damit Uploads laufende Signaturen nicht aufhalten.
const ANSWER_BUDGET: (usize, usize) = (128 << 20, 32 << 20);
/// Höchstzahl gleichzeitiger Verbindungen (je Sitzung wartet eine von A-Trust und eine der Seite).
const MAX_CONNECTIONS: usize = 4096;

struct App {
    /// Speicher für Befehle
    budget: Budget,
    /// Speicher für SL-Antworten
    answers: Budget,
    /// Proxys auf anderen Rechnern, deren `X-Forwarded-For` gilt
    trusted_proxies: Vec<IpAddr>,
    /// Hinweis auf einen nicht eingetragenen Proxy schon protokolliert
    proxy_hint: std::sync::Once,
    /// gelesene Dateien der Oberfläche mit ihrem Stand (viele Abrufe teilen sich den Inhalt)
    files: Mutex<HashMap<PathBuf, (String, Bytes)>>,
    dir: PathBuf,
    relay: Relay,
    sl_endpoint: String,
    /// `Content-Security-Policy` der Oberfläche ([`page_csp`])
    page_csp: String,
    mock: Option<mock::MockAtrust>,
}

impl App {
    fn new(dir: PathBuf, trusted_proxies: Vec<IpAddr>, sl_endpoint: String, mock: Option<mock::MockAtrust>) -> App {
        App {
            budget: Budget::new(COMMAND_BUDGET.0, COMMAND_BUDGET.1),
            answers: Budget::new(ANSWER_BUDGET.0, ANSWER_BUDGET.1),
            trusted_proxies,
            proxy_hint: std::sync::Once::new(),
            files: Mutex::default(),
            dir,
            relay: Relay::default(),
            page_csp: page_csp(&sl_endpoint),
            sl_endpoint,
            mock,
        }
    }
}

type Resp = Response<Full<Bytes>>;

fn respond(status: StatusCode, content_type: &str, body: impl Into<Bytes>) -> Resp {
    let mut r = Response::new(Full::new(body.into()));
    *r.status_mut() = status;
    let h = r.headers_mut();
    if let Ok(v) = content_type.parse() {
        h.insert(CONTENT_TYPE, v);
    }
    h.insert("X-Content-Type-Options", "nosniff".parse().expect("konstant"));
    h.insert("Referrer-Policy", "no-referrer".parse().expect("konstant"));
    r
}

fn status(status: StatusCode) -> Resp {
    respond(status, "text/plain; charset=utf-8", status.canonical_reason().unwrap_or(""))
}

fn no_store(mut r: Resp) -> Resp {
    r.headers_mut().insert(CACHE_CONTROL, "no-store".parse().expect("konstant"));
    r
}

async fn read_body(req: Request<Incoming>, limit: usize) -> Result<(String, Vec<u8>), StatusCode> {
    let content_type = req.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
    match tokio::time::timeout(BODY_TIMEOUT, Limited::new(req.into_body(), limit).collect()).await {
        Ok(Ok(b)) => Ok((content_type, b.to_bytes().to_vec())),
        Ok(Err(_)) => Err(StatusCode::PAYLOAD_TOO_LARGE),
        Err(_) => Err(StatusCode::REQUEST_TIMEOUT),
    }
}

/// Wie [`read_body`], aber erst mit freiem Platz im Speicher des Clients und aller (`Content-Length`, sonst `limit`).
async fn read_counted(
    budget: &Budget,
    client: IpAddr,
    req: Request<Incoming>,
    limit: usize,
) -> Result<(String, Vec<u8>, Permit), StatusCode> {
    let declared = req.headers().get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
    if declared.is_some_and(|n: usize| n > limit) {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let Some(mut permit) = budget.acquire(client, declared.unwrap_or(limit)).await else {
        tracing::warn!("Speicher für Anfragen ausgeschöpft");
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    };
    let (content_type, body) = read_body(req, limit).await?;
    permit.shrink(body.len());
    Ok((content_type, body, permit))
}

fn bearer(req: &Request<Incoming>) -> String {
    req.headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_owned()
}

fn relay_status(e: RelayError) -> Resp {
    match e {
        RelayError::NotFound => status(StatusCode::GONE),
        RelayError::Busy => status(StatusCode::SERVICE_UNAVAILABLE),
        RelayError::TooMany => status(StatusCode::TOO_MANY_REQUESTS),
        RelayError::NotWaiting => status(StatusCode::CONFLICT),
        RelayError::Invalid => status(StatusCode::BAD_REQUEST),
    }
}

/// Abschlussseite für A-Trust (wird im Overlay angezeigt; die Seite schließt das Overlay selbst).
fn final_page(done: bool) -> Resp {
    let (title, text) = if done {
        ("Signatur übernommen", "PIDA hat die Signatur übernommen. Dieses Fenster schließt sich gleich.")
    } else {
        ("Abgebrochen", "Der Vorgang wurde abgebrochen. Sie können dieses Fenster schließen.")
    };
    respond(
        StatusCode::OK,
        "text/html; charset=utf-8",
        format!(
            r#"<!doctype html><html lang="de"><head><meta charset="utf-8"><title>{title}</title></head><body style="font:15px/1.5 system-ui,sans-serif;padding:24px"><h1 style="font-size:20px">{title}</h1><p>{text}</p></body></html>"#
        ),
    )
}

fn content_type_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "wasm" => "application/wasm",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// Kennung des Dateistands (Größe und Änderungszeit) für bedingte Anfragen.
fn etag_for(meta: &std::fs::Metadata) -> Option<String> {
    let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(format!("\"{:x}-{:x}\"", meta.len(), modified.as_nanos()))
}

/// Herkunft (`scheme://host[:port]`) einer absoluten `http(s)`-Adresse; relative Adressen (Testgegenstelle) → `None`.
fn origin_of(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
    let host = rest.split(['/', '?', '#']).next().filter(|h| !h.is_empty() && !h.contains(['@', ' ', ';', ',']))?;
    Some(&url[..url.len() - rest.len() + host.len()])
}

/// `Content-Security-Policy` der Oberfläche: Skripte und WebAssembly nur von der eigenen Herkunft, Rahmen und
/// Formularziele nur A-Trust (bzw. der eingestellte SL-Endpunkt und die eigene Testgegenstelle), keine Einbettung
/// in fremde Seiten.
///
/// - `'wasm-unsafe-eval'`: Kern und PDFium sind WebAssembly; `'unsafe-inline'` nur für Stile (Positionen und Größen
///   setzt die Oberfläche als `style`-Attribut).
/// - `img-src … data: blob:`: Seitenbilder und Bildmarke entstehen im Browser.
/// - `connect-src`: eigener Rückkanal und die Release-Liste auf GitHub (Download-Dialog).
/// - `frame-src`/`form-action`: Die SL-Befehle gehen als Formular in das A-Trust-Overlay; dort leitet A-Trust
///   innerhalb seiner Domains weiter (`a-trust.at`, `handy-signatur.at` – dieselben wie in der App).
fn page_csp(sl_endpoint: &str) -> String {
    let mut sl = String::from("'self' https://*.a-trust.at https://*.handy-signatur.at");
    if let Some(origin) = origin_of(sl_endpoint) {
        sl.push(' ');
        sl.push_str(origin);
    }
    format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://api.github.com; \
         frame-src {sl}; form-action {sl}; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
    )
}

/// Kopfzeilen der Oberfläche: Inhaltsrichtlinie ([`page_csp`]) und keine Einbettung in fremde Seiten (Clickjacking).
fn page_headers(mut r: Resp, csp: &str) -> Resp {
    let h = r.headers_mut();
    h.insert("X-Frame-Options", "DENY".parse().expect("konstant"));
    h.insert("X-Content-Type-Options", "nosniff".parse().expect("konstant"));
    h.insert("Referrer-Policy", "no-referrer".parse().expect("konstant"));
    if let Ok(v) = csp.parse() {
        h.insert("Content-Security-Policy", v);
    }
    r
}

/// Adresse des Clients für die Grenzen je Client. Hinter dem TLS-Proxy (Verbindung von der eigenen Maschine oder von
/// einem eingetragenen Proxy, `--trusted-proxy`) steht sie im letzten Eintrag von `X-Forwarded-For` – den hängt der Proxy selbst an, frühere Einträge kann der Client
/// frei erfinden. Direkte Verbindungen zählen mit ihrer eigenen Adresse; der Kopf wird dann nicht beachtet.
fn client_ip(peer: IpAddr, forwarded_for: Option<&str>, trusted: &[IpAddr]) -> IpAddr {
    let peer = peer.to_canonical();
    if !peer.is_loopback() && !trusted.contains(&peer) {
        return peer;
    }
    forwarded_for.and_then(|v| v.rsplit(',').next()).and_then(|last| last.trim().parse().ok()).unwrap_or(peer)
}

/// Inhalt einer Datei der Oberfläche, je Dateistand nur einmal im Speicher.
async fn cached_file(app: &App, path: &Path, etag: Option<&str>) -> std::io::Result<Bytes> {
    let files = || app.files.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((_, data)) = files().get(path).filter(|(tag, _)| Some(tag.as_str()) == etag) {
        return Ok(data.clone());
    }
    let data = Bytes::from(tokio::fs::read(path).await?);
    if let Some(tag) = etag {
        files().insert(path.to_owned(), (tag.to_owned(), data.clone()));
    }
    Ok(data)
}

async fn static_file(app: &App, uri_path: &str, if_none_match: Option<&str>) -> Resp {
    let rel = uri_path.trim_start_matches('/');
    // Ordner (`/`, `/einfach-signieren/`): dessen Startseite
    let index;
    let rel = if rel.is_empty() || rel.ends_with('/') {
        index = format!("{rel}index.html");
        index.as_str()
    } else {
        rel
    };
    // Dateien unter assets/ tragen einen Hash im Namen (Vite) und ändern sich nie; alles andere wird beim Server
    // nachgefragt und kommt bei unverändertem Stand ohne Inhalt zurück (WebAssembly-Kern, PDFium: mehrere MB).
    let cache = if rel.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    let rel = Path::new(rel);
    if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return status(StatusCode::NOT_FOUND);
    }
    let path = app.dir.join(rel);
    let etag = match tokio::fs::metadata(&path).await {
        Ok(meta) if meta.is_file() => etag_for(&meta),
        // Ordner ohne Schrägstrich (`/einfach-signieren`): dorthin weiterleiten, sonst stimmen die Adressen
        // der Dateien daneben nicht
        Ok(meta) if meta.is_dir() && path.join("index.html").is_file() => {
            let mut r = status(StatusCode::PERMANENT_REDIRECT);
            if let Ok(v) = format!("{uri_path}/").parse() {
                r.headers_mut().insert("Location", v);
            }
            return r;
        }
        _ => return status(StatusCode::NOT_FOUND),
    };
    let unchanged = match (&etag, if_none_match) {
        (Some(tag), Some(sent)) => sent.split(',').any(|s| s.trim().trim_start_matches("W/") == tag),
        _ => false,
    };
    let mut r = if unchanged {
        let mut r = Response::new(Full::new(Bytes::new()));
        *r.status_mut() = StatusCode::NOT_MODIFIED;
        r
    } else {
        match cached_file(app, &path, etag.as_deref()).await {
            Ok(data) => respond(StatusCode::OK, content_type_for(&path), data),
            Err(_) => return status(StatusCode::NOT_FOUND),
        }
    };
    r.headers_mut().insert(CACHE_CONTROL, cache.parse().expect("konstant"));
    if let Some(tag) = etag.and_then(|t| t.parse().ok()) {
        r.headers_mut().insert(ETAG, tag);
    }
    // `pida.js` binden fremde Seiten als Modul ein (Prototyp): dafür braucht der Browser die Freigabe
    if uri_path == "/pida.js" {
        r.headers_mut().insert("Access-Control-Allow-Origin", "*".parse().expect("konstant"));
    }
    page_headers(r, &app.page_csp)
}

async fn handle(app: Arc<App>, peer: IpAddr, req: Request<Incoming>) -> Result<Resp, Infallible> {
    let path = req.uri().path().to_owned();
    let method = req.method().clone();
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let resp = match (&method, parts.as_slice()) {
        (&Method::GET, ["api", "config"]) => no_store(respond(
            StatusCode::OK,
            "application/json",
            serde_json::json!({ "sl_endpoint": app.sl_endpoint }).to_string(),
        )),
        (&Method::POST, ["api", "sl", "sessions"]) => {
            // der Proxy hängt an: maßgeblich ist die letzte Zeile (unlesbar = kein brauchbarer Eintrag)
            let forwarded =
                req.headers().get_all("x-forwarded-for").iter().next_back().map(|v| v.to_str().unwrap_or_default());
            let client = client_ip(peer, forwarded, &app.trusted_proxies);
            if forwarded.is_some() && client == peer.to_canonical() && !peer.is_loopback() {
                app.proxy_hint.call_once(|| {
                    tracing::warn!(
                        "Proxy {peer} ist nicht eingetragen (PIDA_WEB_TRUSTED_PROXY): alle seine Clients zählen als einer"
                    );
                });
            }
            match app.relay.create(client) {
                Ok((id, token)) => no_store(respond(
                    StatusCode::OK,
                    "application/json",
                    serde_json::json!({ "id": id, "token": token }).to_string(),
                )),
                Err(e) => relay_status(e),
            }
        }
        // DataURL: A-Trust schickt die SL-Antwort und wartet auf den nächsten Befehl
        (&Method::POST, ["api", "sl", "data", id]) => {
            let id = (*id).to_owned();
            // unbekannte Sitzung: gleich die Abschlussseite, ohne den Rumpf anzunehmen
            let (receiving, client) = match app.relay.begin_answer(&id) {
                Ok(r) => r,
                Err(RelayError::NotFound) => return Ok(api_response(no_store(final_page(false)))),
                Err(e) => return Ok(api_response(relay_status(e))),
            };
            match read_counted(&app.answers, client, req, MAX_DATA_URL_BODY).await {
                Err(code) => status(code),
                Ok((ct, body, mut permit)) => {
                    let xml = form::single_field(&ct, &body, "XMLResponse");
                    // gehalten wird nur die Antwort selbst, nicht der Rumpf
                    drop(body);
                    drop(receiving);
                    match xml {
                        None => status(StatusCode::BAD_REQUEST),
                        Some(xml) => match app
                            .relay
                            .deliver(&id, {
                                permit.shrink(xml.len());
                                Answer::new(xml, permit)
                            })
                            .await
                        {
                            Reply::Command(cmd) => {
                                no_store(respond(StatusCode::OK, "text/xml; charset=UTF-8", Bytes::from_owner(cmd)))
                            }
                            Reply::Finish => no_store(final_page(true)),
                            Reply::Abort => no_store(final_page(false)),
                        },
                    }
                }
            }
        }
        (&Method::GET, ["api", "sl", "sessions", id, "response"]) => {
            let token = bearer(&req);
            match app.relay.take_response(id, &token).await {
                Ok(Some(xml)) => no_store(respond(StatusCode::OK, "text/xml; charset=UTF-8", Bytes::from_owner(xml))),
                Ok(None) => no_store(status(StatusCode::NO_CONTENT)),
                Err(e) => relay_status(e),
            }
        }
        (&Method::POST, ["api", "sl", "sessions", id, "command"]) => {
            let id = (*id).to_owned();
            let token = bearer(&req);
            // erst prüfen, dann lesen: ohne gültige Sitzung und wartendes A-Trust nimmt der Server keine 28 MB an
            let (_upload, client) = match app.relay.begin_command(&id, &token) {
                Ok(upload) => upload,
                Err(e) => return Ok(api_response(relay_status(e))),
            };
            match read_counted(&app.budget, client, req, MAX_COMMAND_BODY).await {
                Err(code) => status(code),
                Ok((_, body, permit)) => match String::from_utf8(body) {
                    Err(_) => status(StatusCode::BAD_REQUEST),
                    Ok(xml) => match app.relay.command(&id, &token, Command::new(xml, permit)) {
                        Ok(()) => status(StatusCode::NO_CONTENT),
                        Err(e) => relay_status(e),
                    },
                },
            }
        }
        (&Method::POST, ["api", "sl", "sessions", id, outcome @ ("finish" | "abort")]) => {
            match app.relay.finish(id, &bearer(&req), *outcome == "finish") {
                Ok(()) => status(StatusCode::NO_CONTENT),
                Err(e) => relay_status(e),
            }
        }
        (&Method::POST, ["mock-atrust", "sl"]) if app.mock.is_some() => match read_body(req, MAX_COMMAND_BODY).await {
            Err(code) => status(code),
            Ok((ct, body)) => {
                let fields = form::fields(&ct, &body);
                let xml = form::field(&fields, "XMLRequest").map(|v| String::from_utf8_lossy(v).into_owned());
                let data_url = form::field(&fields, "DataURL").map(|v| String::from_utf8_lossy(v).into_owned());
                match (xml, data_url, &app.mock) {
                    (Some(xml), Some(data_url), Some(m)) => {
                        no_store(respond(StatusCode::OK, "text/html; charset=utf-8", m.start(&xml, &data_url).0))
                    }
                    _ => status(StatusCode::BAD_REQUEST),
                }
            }
        },
        (&Method::POST, ["mock-atrust", action @ ("confirm" | "cancel"), id]) if app.mock.is_some() => {
            let m = app.mock.as_ref().expect("geprüft");
            no_store(respond(StatusCode::OK, "text/html; charset=utf-8", m.answer(id, *action == "confirm").await.0))
        }
        (&Method::GET | &Method::HEAD, _) if !path.starts_with("/api/") => {
            let if_none_match = req.headers().get(IF_NONE_MATCH).and_then(|v| v.to_str().ok());
            static_file(&app, &path, if_none_match).await
        }
        _ => status(StatusCode::NOT_FOUND),
    };
    Ok(if path.starts_with("/api/") { api_response(resp) } else { resp })
}

/// API-Antworten (SL-XML, Abschlussseiten) dürfen im Browser nie als Dokument dieser Herkunft laufen.
fn api_response(mut resp: Resp) -> Resp {
    resp.headers_mut().insert("Content-Security-Policy", "sandbox; default-src 'none'".parse().expect("konstant"));
    resp
}

struct Args {
    bind: SocketAddr,
    dir: PathBuf,
    sl_endpoint: Option<String>,
    mock_keystore: Option<PathBuf>,
    mock_password: String,
    trusted_proxies: Vec<IpAddr>,
}

/// Liste von Proxy-Adressen (`10.0.0.5, 2001:db8::5`); leer = keine. Nur IP-Adressen, keine Namen.
fn parse_proxies(list: &str) -> Result<Vec<IpAddr>, String> {
    list.split([',', ' '])
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.parse::<IpAddr>().map(|ip| ip.to_canonical()).map_err(|_| format!("Proxy „{s}“ ist keine IP-Adresse"))
        })
        .collect()
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args {
        bind: "127.0.0.1:1442".parse().expect("konstant"),
        dir: PathBuf::from("apps/web/dist"),
        sl_endpoint: None,
        mock_keystore: None,
        mock_password: String::new(),
        trusted_proxies: parse_proxies(&std::env::var("PIDA_WEB_TRUSTED_PROXY").unwrap_or_default())?,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().ok_or_else(|| format!("{arg}: Wert fehlt"));
        match arg.as_str() {
            "--bind" => a.bind = value()?.parse().map_err(|e| format!("--bind: {e}"))?,
            "--dir" => a.dir = value()?.into(),
            "--sl-endpoint" => a.sl_endpoint = Some(value()?),
            "--trusted-proxy" => a.trusted_proxies = parse_proxies(&value()?)?,
            "--mock-atrust" => a.mock_keystore = Some(value()?.into()),
            "--mock-password" => a.mock_password = value()?,
            "-V" | "--version" => {
                println!("pida-web-server {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            "-h" | "--help" => {
                return Err("pida-web-server [--bind ADR] [--dir DIST] [--sl-endpoint URL] [--trusted-proxy IP[,IP]] [--mock-atrust P12 --mock-password PW]".into());
            }
            other => return Err(format!("unbekanntes Argument {other}")),
        }
    }
    Ok(a)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::new("info")).init();
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    let mock = match &args.mock_keystore {
        None => None,
        Some(p12) => {
            let bytes = std::fs::read(p12).unwrap_or_else(|e| {
                eprintln!("Test-Keystore {}: {e}", p12.display());
                std::process::exit(2);
            });
            let key =
                pida_backend_keystore::LoadedKey::open_pkcs12(&bytes, &args.mock_password, None).unwrap_or_else(|e| {
                    eprintln!("Test-Keystore nicht lesbar: {e}");
                    std::process::exit(2);
                });
            tracing::warn!("Testgegenstelle statt A-Trust aktiv – nur für lokale Tests");
            Some(mock::MockAtrust::new(key, args.bind.port()))
        }
    };
    let sl_endpoint = match (&args.sl_endpoint, &mock) {
        (Some(e), _) => e.clone(),
        (None, Some(_)) => "/mock-atrust/sl".to_owned(),
        (None, None) => ATRUST_ENDPOINT.to_owned(),
    };
    let app = Arc::new(App::new(args.dir, args.trusted_proxies, sl_endpoint, mock));
    let connections = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let sweeper = Arc::clone(&app);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            sweeper.relay.sweep();
            sweeper.budget.sweep();
            sweeper.answers.sweep();
        }
    });
    let listener = tokio::net::TcpListener::bind(args.bind).await.unwrap_or_else(|e| {
        eprintln!("{}: {e}", args.bind);
        std::process::exit(1);
    });
    println!("PIDA (Web) auf http://{}/", args.bind);
    loop {
        let slot = Arc::clone(&connections).acquire_owned().await.expect("wird nie geschlossen");
        let (stream, peer) = match listener.accept().await {
            Ok((stream, peer)) => (stream, peer.ip()),
            Err(e) => {
                // z. B. keine freien Dateideskriptoren: nicht in einer engen Schleife drehen
                tracing::warn!("Verbindung nicht angenommen: {e}");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
                continue;
            }
        };
        let app = Arc::clone(&app);
        tokio::spawn(async move {
            let _slot = slot;
            let service = service_fn(move |req| handle(Arc::clone(&app), peer, req));
            let _ = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(HEADER_TIMEOUT)
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_address_comes_from_the_proxy_only() {
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        let direct: IpAddr = "203.0.113.7".parse().unwrap();
        let client: IpAddr = "198.51.100.4".parse().unwrap();
        // hinter dem Proxy: letzter Eintrag (vom Proxy angehängt), erfundene Einträge davor zählen nicht
        assert_eq!(client_ip(local, Some("198.51.100.4"), &[]), client);
        assert_eq!(client_ip(local, Some("10.0.0.1, 198.51.100.4"), &[]), client);
        assert_eq!(
            client_ip("::1".parse().unwrap(), Some("2001:db8::1"), &[]),
            "2001:db8::1".parse::<IpAddr>().unwrap()
        );
        // ohne bzw. mit unlesbarem Kopf: die Verbindung selbst
        assert_eq!(client_ip(local, None, &[]), local);
        assert_eq!(client_ip(local, Some("unbekannt"), &[]), local);
        // direkte Verbindung: der Kopf kommt vom Client und wird nicht beachtet
        assert_eq!(client_ip(direct, Some("198.51.100.4"), &[]), direct);
        // eingetragener Proxy auf einem anderen Rechner
        let proxies = parse_proxies("203.0.113.7, 2001:db8::7").unwrap();
        assert_eq!(client_ip(direct, Some("10.0.0.1, 198.51.100.4"), &proxies), client);
        assert_eq!(client_ip("::ffff:203.0.113.7".parse().unwrap(), Some("198.51.100.4"), &proxies), client);
        assert_eq!(
            client_ip("203.0.113.8".parse().unwrap(), Some("198.51.100.4"), &proxies).to_string(),
            "203.0.113.8"
        );
        assert_eq!(parse_proxies(""), Ok(Vec::new()));
        assert!(parse_proxies("proxy.example.at").is_err(), "nur IP-Adressen");
    }

    #[tokio::test]
    async fn folders_serve_their_index_and_pida_js_is_shared() {
        let dir = std::env::temp_dir().join(format!("pida-web-static-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("einfach-signieren")).expect("Ordner");
        std::fs::write(dir.join("index.html"), "start").expect("Datei");
        std::fs::write(dir.join("pida.js"), "export {}").expect("Datei");
        std::fs::write(dir.join("einfach-signieren/index.html"), "demo").expect("Datei");
        let app = Arc::new(App::new(dir.clone(), Vec::new(), "/mock-atrust/sl".into(), None));
        let get = |path: &'static str| {
            let app = Arc::clone(&app);
            async move { static_file(&app, path, None).await }
        };
        assert_eq!(get("/").await.status(), StatusCode::OK);
        let demo = get("/einfach-signieren/").await;
        assert_eq!(demo.status(), StatusCode::OK);
        assert_eq!(demo.headers()["X-Frame-Options"], "DENY");
        assert!(!demo.headers().contains_key("Access-Control-Allow-Origin"));
        let redirect = get("/einfach-signieren").await;
        assert_eq!(redirect.status(), StatusCode::PERMANENT_REDIRECT);
        assert_eq!(redirect.headers()["Location"], "/einfach-signieren/");
        // neuer Dateistand (Update bei laufendem Dienst): nicht der alte aus dem Speicher
        std::fs::write(dir.join("index.html"), "neuer start").expect("Datei");
        let body = get("/").await.into_body().collect().await.expect("Rumpf").to_bytes();
        assert_eq!(&body[..], b"neuer start");
        // nur die Schnittstelle selbst dürfen fremde Seiten als Modul laden
        assert_eq!(get("/pida.js").await.headers()["Access-Control-Allow-Origin"], "*");
        assert_eq!(get("/fehlt/").await.status(), StatusCode::NOT_FOUND);
        assert_eq!(get("/../etc/").await.status(), StatusCode::NOT_FOUND);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn page_policy_allows_only_own_code_and_atrust_frames() {
        let csp = page_csp(ATRUST_ENDPOINT);
        assert!(csp.contains("script-src 'self' 'wasm-unsafe-eval';"));
        assert!(!csp.contains("script-src 'self' 'unsafe-inline'") && !csp.contains("'unsafe-eval'"));
        assert!(
            csp.contains(
                "frame-src 'self' https://*.a-trust.at https://*.handy-signatur.at https://service.a-trust.at;"
            )
        );
        assert!(csp.contains("form-action 'self' https://*.a-trust.at"));
        assert!(csp.contains("frame-ancestors 'none'"));
        // Testgegenstelle (relative Adresse): nur die eigene Herkunft kommt dazu
        assert!(
            page_csp("/mock-atrust/sl").contains("frame-src 'self' https://*.a-trust.at https://*.handy-signatur.at;")
        );
        // eigener Endpunkt: genau dessen Herkunft, nichts aus Pfad oder Abfrage
        assert_eq!(origin_of("https://sl.example.at:8443/pfad?x=1"), Some("https://sl.example.at:8443"));
        assert_eq!(origin_of("https://sl.example.at"), Some("https://sl.example.at"));
        assert_eq!(origin_of("https://a; script-src *"), None);
        assert_eq!(origin_of("/mock-atrust/sl"), None);
    }
}
