//! Update in der App (ADR 0004 Nachtrag 34): ob sich diese Installation selbst aktualisieren kann und die
//! Installation des vom Kern geladenen und **geprüften** Pakets (Signatur: `pida_core_api::update`).
//!
//! - **macOS (Apple Silicon):** `PIDA.app` aus einem Ordner, in den die Nutzerin schreiben darf (üblich:
//!   `/Applications`). Nicht aus dem Disk-Image, nicht aus der App-Translocation (Start direkt aus „Downloads“
//!   vor dem ersten Verschieben) und nicht aus einem Entwicklungs-Build. Das Paket ist `PIDA.app` als `.tar.gz`:
//!   neben der App entpacken, Codesignatur prüfen (`codesign --verify --deep --strict`), alte App beiseite, neue an
//!   ihre Stelle, Neustart. Scheitert ein Schritt, bleibt bzw. kommt die alte App zurück.
//! - **Windows (x64):** nur die mit dem Setup-Programm (NSIS) installierte App – erkennbar an `uninstall.exe` neben
//!   `pida.exe`; nicht die portable Version (Ordner `PIDA-Daten`) und nicht MSI (dort aktualisiert Windows Installer
//!   bzw. die Softwareverteilung). Das Paket ist das Setup-Programm selbst: im Hintergrund starten (`/P` passiv,
//!   `/R` danach neu starten, `/UPDATE`), PIDA beendet sich.
//! - **Sonst** (Linux, andere Architekturen): kein Update in der App, es bleibt beim Hinweis mit Link.
//!
//! Fehlerangaben enthalten keine Pfade (Regel 9); der Kern loggt sie und zeigt „Installation nicht möglich“.

use std::path::Path;
use std::sync::OnceLock;

use pida_core_api::update::SelfUpdateTarget;
use tauri::{AppHandle, Runtime};

/// Entwicklungs-Builds aktualisieren sich nicht – außer mit dieser Umgebungsvariable (`1`), zum Testen.
pub const FORCE_ENV: &str = "PIDA_SELF_UPDATE";

/// Ziel dieser Installation (einmal je Lauf bestimmt).
pub fn target() -> Option<SelfUpdateTarget> {
    static TARGET: OnceLock<Option<SelfUpdateTarget>> = OnceLock::new();
    *TARGET.get_or_init(|| {
        if cfg!(debug_assertions) && std::env::var_os(FORCE_ENV).is_none_or(|v| v != "1") {
            return None;
        }
        let target = platform::target();
        tracing::info!(possible = target.is_some(), "Update in der App");
        target
    })
}

/// Installiert das Paket und startet PIDA neu; `Ok` = läuft, die App beendet sich gleich.
pub fn install<R: Runtime>(app: &AppHandle<R>, package: &Path, version: &str) -> Result<(), String> {
    if target().is_none() {
        return Err("kein-ziel".into());
    }
    if !package.is_file() {
        return Err("kein-paket".into());
    }
    tracing::info!(version, "Update wird installiert");
    platform::install(app, package)
}

/// Bundle-Wurzel `…/PIDA.app` zu einem Programmpfad `…/PIDA.app/Contents/MacOS/pida`.
#[cfg(any(target_os = "macos", test))]
fn bundle_root(exe: &Path) -> Option<std::path::PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    let named = |p: &Path, name: &str| p.file_name().is_some_and(|n| n == name);
    (named(macos, "MacOS") && named(contents, "Contents") && app.extension().is_some_and(|e| e == "app"))
        .then(|| app.to_path_buf())
}

/// Läuft die App von einem Ort, an dem sie nicht ersetzt werden kann bzw. soll (Disk-Image, App-Translocation)?
#[cfg(any(target_os = "macos", test))]
fn transient_location(app: &Path) -> bool {
    let text = app.to_string_lossy();
    text.starts_with("/Volumes/") || text.contains("/AppTranslocation/")
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod platform {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use pida_core_api::update::SelfUpdateTarget;
    use tauri::{AppHandle, Runtime};

    fn app_bundle() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
        super::bundle_root(&exe)
    }

    pub fn target() -> Option<SelfUpdateTarget> {
        let app = app_bundle()?;
        if super::transient_location(&app) {
            return None;
        }
        let parent = app.parent()?;
        let writable = |p: &Path| rustix::fs::access(p, rustix::fs::Access::WRITE_OK).is_ok();
        (writable(parent) && writable(&app)).then_some(SelfUpdateTarget::MacArm64)
    }

    fn run(program: &str, args: &[&std::ffi::OsStr]) -> Result<(), String> {
        let status = Command::new(program).args(args).status().map_err(|e| format!("{program}-{:?}", e.kind()))?;
        if status.success() { Ok(()) } else { Err(format!("{program}-status")) }
    }

    pub fn install<R: Runtime>(app: &AppHandle<R>, package: &Path) -> Result<(), String> {
        let current = app_bundle().ok_or("kein-bundle")?;
        let parent = current.parent().ok_or("kein-ordner")?;
        let name = current.file_name().ok_or("kein-name")?;
        // Arbeitsordner neben der App: dasselbe Laufwerk, das Umbenennen ist ein Schritt
        let work = parent.join(format!(".PIDA-Update-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir(&work).map_err(|e| format!("arbeitsordner-{:?}", e.kind()))?;
        let result = (|| -> Result<(), String> {
            run("/usr/bin/tar", &["-xzf".as_ref(), package.as_os_str(), "-C".as_ref(), work.as_os_str()])?;
            let new = work.join("PIDA.app");
            if !new.join("Contents/MacOS/pida").is_file() || !new.join("Contents/Info.plist").is_file() {
                return Err("paket-inhalt".into());
            }
            // versiegelte Ressourcen der neuen App unverändert (ad hoc signiert wie jedes Release)
            run("/usr/bin/codesign", &["--verify".as_ref(), "--deep".as_ref(), "--strict".as_ref(), new.as_os_str()])?;
            let old = work.join("alt.app");
            std::fs::rename(&current, &old).map_err(|e| format!("beiseite-{:?}", e.kind()))?;
            if let Err(e) = std::fs::rename(&new, parent.join(name)) {
                // zurück zur alten App
                let _ = std::fs::rename(&old, &current);
                return Err(format!("ersetzen-{:?}", e.kind()));
            }
            Ok(())
        })();
        if let Err(e) = result {
            let _ = std::fs::remove_dir_all(&work);
            return Err(e);
        }
        // Arbeitsordner (mit der alten App) erst nach dem Beenden entfernen; dann neu starten
        let _ = Command::new("/bin/sh").args(["-c", "sleep 5; rm -rf \"$1\"", "sh"]).arg(&work).spawn();
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            app.restart();
        });
        Ok(())
    }
}

#[cfg(all(windows, target_arch = "x86_64"))]
mod platform {
    use std::path::Path;
    use std::process::Command;

    use pida_core_api::update::SelfUpdateTarget;
    use tauri::{AppHandle, Runtime};

    pub fn target() -> Option<SelfUpdateTarget> {
        if pida_config::portable_root().is_some() {
            return None;
        }
        let exe = std::env::current_exe().ok()?;
        // das Setup-Programm (NSIS) legt sein Deinstallationsprogramm neben pida.exe; MSI nicht
        exe.parent()?.join("uninstall.exe").is_file().then_some(SelfUpdateTarget::WindowsX64)
    }

    pub fn install<R: Runtime>(app: &AppHandle<R>, package: &Path) -> Result<(), String> {
        // passiv (nur Fortschritt, keine Fragen), danach PIDA neu starten, Aktualisierung
        Command::new(package).args(["/P", "/R", "/UPDATE"]).spawn().map_err(|e| format!("setup-{:?}", e.kind()))?;
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            app.exit(0);
        });
        Ok(())
    }
}

#[cfg(not(any(all(target_os = "macos", target_arch = "aarch64"), all(windows, target_arch = "x86_64"))))]
mod platform {
    use std::path::Path;

    use pida_core_api::update::SelfUpdateTarget;
    use tauri::{AppHandle, Runtime};

    pub fn target() -> Option<SelfUpdateTarget> {
        None
    }

    pub fn install<R: Runtime>(_app: &AppHandle<R>, _package: &Path) -> Result<(), String> {
        Err("nicht-unterstuetzt".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_root_only_for_an_app_bundle() {
        let root = bundle_root(Path::new("/Applications/PIDA.app/Contents/MacOS/pida"));
        assert_eq!(root.as_deref(), Some(Path::new("/Applications/PIDA.app")));
        assert!(bundle_root(Path::new("/Users/x/pida/target/release/pida")).is_none());
        assert!(bundle_root(Path::new("/Applications/PIDA.app/Contents/Resources/pida")).is_none());
        assert!(bundle_root(Path::new("/Applications/PIDA/Contents/MacOS/pida")).is_none());
    }

    #[test]
    fn disk_image_and_translocation_are_not_updated() {
        assert!(transient_location(Path::new("/Volumes/PIDA/PIDA.app")));
        assert!(transient_location(Path::new("/private/var/folders/ab/T/AppTranslocation/1234/d/PIDA.app")));
        assert!(!transient_location(Path::new("/Applications/PIDA.app")));
        assert!(!transient_location(Path::new("/Users/x/Applications/PIDA.app")));
    }
}
