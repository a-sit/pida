# PIDA – Hinweise für Claude Code

PIDA signiert PDFs mit ID Austria, Schlüsseldatei oder Chipkarte: Rust-Kern (`crates/`), Tauri-/React-Oberfläche
(`apps/app`), Browser-Variante (`apps/web`, `apps/web-server`), Kommandozeile (`apps/cli`). Überblick: `README.md`,
Arbeitsweise und Abhängigkeiten: `docs/entwicklung.md`, Entscheidungen: `docs/adr/`.

## Bauen und testen

- Zuerst in jeder Shell `source tools/env.sh` (setzt u. a. `PIDA_PDFIUM_DIR`; ohne PDFium werden Tests übersprungen).
- Rust: `cargo fmt --all`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked`.
- Oberfläche (`apps/app`): `npm run typecheck`, `npm test`; Vorschau ohne Kern: `npm run dev:mock`. Kein Prettier-Lauf.
- Browser-Variante: `apps/web/build.sh`; lokal mit Testgegenstelle statt A-Trust siehe Kopf der Datei.

## Feste Regeln

- Vorhandene Bytes eines PDFs nie ändern (nur anhängen); gespeichert wird nur nach bestandener Selbstprüfung.
- Zugangsdaten, TAN, Dokumentinhalte und Dateipfade nie protokollieren; das ID-Austria-Passwort bleibt nur im Speicher.
- Keine echten Signaturen oder Anmeldungen bei A-Trust auslösen; Tests nutzen die Testgegenstellen.
- Texte der Oberfläche immer in beiden Katalogen (`crates/i18n/locales/{de,en}`), in Alltagssprache.
