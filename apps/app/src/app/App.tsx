/**
 * Wurzel der Oberfläche „Arbeitsbereich“ (ADR 0004 §4.2): abonniert den `ViewState` und rendert je Zustand
 * eine Ansicht – Start, Arbeitsbereich (Warnung, Positionieren, Signieren als Overlay), Fertig, Stapel
 * (Übersicht, Lauf mit der Stapelkarte als Overlay), Zustandskarten – dazu Kopfzeile, Sprunglink,
 * Signierkarte, Overlays der Pakete UI-B (Einstellungen, Ersteinrichtung, Palette), „Signatur fortsetzen“,
 * Hinweise und die Live-Region. Einen Prüfmodus gibt es nicht (ADR 0004 Nachtrag 15): wie PDF-Over verweist PIDA
 * für die Prüfung fremder Signaturen auf signaturpruefung.gv.at.
 *
 * Shell-Dienste: Dateiauswahl (Desktop-Dialog bzw. Mobile-Picker), Drag & Drop über die Fenster-Ereignisse
 * (Pfade; in den Arbeitsbereich abgelegt wie der Plus-Knopf „PDF hinzufügen“), Tastenkürzel ⌘/Strg+O
 * (Öffnen), ⌘/Strg+↵ (Signieren – eine ausdrückliche Aktion, A1), ⌘/Strg+B (Umschalter der Dokumente im Stapel,
 * sonst Zum Stapel bzw. Zurück zum Stapel),
 * ⌘/Strg+, (Einstellungen), ⌘/Strg+K und „?“ (sobald die Palette da ist), Zugriffstasten (Alt+Taste bzw. ⌃⌥+Taste),
 * Farbschema, Fokus beim Ansichtswechsel. Der Kern bleibt maßgeblich: Freigaben kommen aus
 * `ViewState::actions`. Bei geparkter Arbeit („Zur Startseite“, ADR 0004 Nachtrag 10) fragen gewählte bzw.
 * abgelegte PDFs und „Erneut signieren“ aus „Zuletzt signiert“ erst nach, ob sie zum Stapel kommen
 * (`ParkedJoinDialog`).
 *
 * Der Kern läuft in der App immer im Arbeitsbereich-Modus (`workspace_ui`, ADR 0004 §3.14): `StepView::Position`
 * kommt dort nur mit `document`, `StepView::Placeholder` gar nicht. Die bisherigen Bildschirme (`screens/`) sind
 * mit dem Merge von A1 entfernt (§3.15); ein klassischer Zustand ohne Dokument zeigt die Startansicht.
 */
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { I18nProvider } from 'react-aria-components';
import type { Bridge, FileDragEvent } from '../core/bridge';
import { mainBar, workspaceDefaults } from '../core/defaults';
import { isMobile, type DocId, type OpenFilesMode, type UiEvent, type ViewState } from '../core/types';
import { hintOs, webProfile } from '../core/web-profile';
import { accessibilityOf } from '../features/accessibility';
import { BatchView, isOpenable } from '../features/batch';
import { DoneView, OutputDialogs } from '../features/done';
import { Onboarding } from '../features/onboarding';
import { HELP_AVAILABLE, HelpPanel } from '../features/help';
import { CommandPalette, PALETTE_AVAILABLE, ShortcutsDialog } from '../features/palette';
import { QrPlaceholderDialog } from '../features/qr/QrPlaceholderDialog';
import { SettingsPanel } from '../features/settings';
import { cardMode, errorInCard, SigningCard } from '../features/signing';
import { StackSwitcher, stackDocOpen, stackInfo } from '../features/stack';
import { ParkedJoinDialog, StartView, type JoinRequest } from '../features/start';
import { ErrorCard, FinishedCard, LoadingCard, StartingCard, WarningCard, Workspace } from '../features/workspace';
import { afterPendingInput } from '../features/workspace/pendingInput';
import { translator } from '../i18n/catalog';
import { accessKeyFromEvent, trackAltKey, triggerAccessKey } from '../ui/AccessKeys';
import { Toasts } from '../ui/Toasts';
import { batchNav, buildCommands, buildShortcuts, demoKeys } from './commands';
import { AppContext, type AppContextValue, type SettingsSectionId, type ShellOverlay, type Toast } from './context';
import { CallerBanner } from './CallerBanner';
import { DownloadBanner } from './DownloadBanner';
import { EMBLEM_DROP_EVENT } from './events';
import { Header } from './Header';
import { keepFocusedFieldVisible } from './keyboard';
import { ResumeDialog } from './ResumeDialog';
import { syncSystemBars, watchSystemBars } from './systemBars';
import { applyTheme, readTheme, writeTheme, type Theme } from './theme';
import './shell.css';

/** Zustand bis zum ersten `ViewState` des Kerns. */
const STARTING: ViewState = {
  step: { step: 'starting' },
  main_bar: mainBar(['', '', '', ''], false),
  settings: null,
  language: 'de',
  notices: [],
  migration: null,
  done: [],
  // bis zum ersten ViewState: Desktop-Bedienelemente (der Startschritt hat keine plattformabhängigen)
  platform: { os: 'linux', mobile: false },
  resume: null,
  keystore_import: null,
  privacy_text: null,
  ...workspaceDefaults(),
};

const IMAGE_EXT = /\.(png|jpe?g|gif)$/i;

/** Ansicht des Hauptbereichs. */
export type MainView = 'starting' | 'start' | 'loading' | 'workspace' | 'warning' | 'done' | 'error' | 'finished' | 'batch';

/**
 * Ansicht je Zustand (ADR 0004 §3.1: `document` gesetzt in Warnung, Positionieren, Signieren, Fertig; im
 * Stapellauf liegt die Karte über der Stapelübersicht, §3.8).
 */
export function mainView(view: ViewState): MainView {
  const s = view.step;
  const doc = view.document;
  switch (s.step) {
    case 'starting':
      return 'starting';
    case 'finished':
      return 'finished';
    case 'open':
      return 'start';
    case 'batch':
      return view.batch ? 'batch' : 'start';
    case 'loading':
      return 'loading';
    case 'warning':
      return doc ? 'workspace' : 'warning';
    case 'signing':
      return doc ? 'workspace' : view.batch ? 'batch' : 'start';
    case 'placeholder':
    case 'position':
    case 'backend':
      return doc ? 'workspace' : 'start';
    case 'output':
      return s.result.path || s.result.save_pending ? 'done' : doc ? 'workspace' : 'done';
    case 'error':
      return errorInCard(view) ? (doc ? 'workspace' : 'start') : 'error';
  }
}

/** Titel des Fensters je Ansicht. */
const TITLE: Record<MainView, string> = {
  starting: 'ng-ui-shell-starting',
  start: 'ng-ui-start-title',
  loading: 'ng-ui-ws-loading-title',
  workspace: 'ng-ui-shell-title-workspace',
  warning: 'ng-ui-warning-title',
  done: 'ng-ui-fin-title',
  error: 'ng-ui-sc-error-title',
  finished: 'ng-ui-finished',
  batch: 'ng-ui-batch-title',
};

export { accessKeyFromEvent, triggerAccessKey };

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/** Bedienelemente, die ↵ selbst auswerten (Knöpfe, Links, Menüs, Listen, Schalter …). */
const OWN_ENTER = 'button, a[href], summary, [role="button"], [role="link"], [role="menu"], [role="menuitem"], [role="listbox"], [role="option"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="slider"], [role="dialog"]';
function isOwnControl(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && typeof el.closest === 'function' && el.closest(OWN_ENTER) !== null;
}

export function App({
  bridge,
  isMac: isMacProp,
  openStackOnStart = true,
}: {
  bridge: Bridge;
  isMac?: boolean;
  /**
   * Startet die Oberfläche schon mit einem Stapel (App mit mehreren Dateien geöffnet; das System hat die Oberfläche
   * neu geladen, etwa während der Dateiauswahl am Telefon): gleich das erste Dokument öffnen. Tests der Kartenansicht
   * schalten das ab.
   */
  openStackOnStart?: boolean;
}) {
  const [view, setView] = useState<ViewState | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [liveText, setLiveText] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [section, setSection] = useState<SettingsSectionId>('signature');
  const [overlay, setOverlay] = useState<ShellOverlay>(null);
  // Offline-Hilfe: offen mit optionalem Ziel-Artikel
  const [help, setHelp] = useState<{ target: string | null } | null>(null);
  const openHelp = useCallback((target: string | null = null) => {
    if (HELP_AVAILABLE) setHelp({ target });
  }, []);
  const [theme, setThemeState] = useState<Theme>(() => readTheme());
  const toastId = useRef(0);
  const [initialFailed, setInitialFailed] = useState(false);
  const signHandler = useRef<(() => void) | null>(null);
  const isMac = isMacProp ?? (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));

  const current = view ?? STARTING;
  const t = translator(current.language);
  const mobile = isMobile(current);
  const main = mainView(current);

  // --- Zustand vom Kern ------------------------------------------------------------------------
  useEffect(() => {
    let alive = true;
    const off = bridge.onState((v) => alive && setView(v));
    // Erster Stand: scheitert die Abfrage (Kern noch nicht bereit), einige Male wiederholen – sonst bliebe die
    // Oberfläche ohne jede Meldung im Startzustand stehen; danach den Fehler zeigen
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = (attempt: number) => {
      bridge
        .view()
        .then((v) => alive && setView((cur) => cur ?? v))
        .catch(() => {
          if (!alive) return;
          if (attempt < 3) timer = setTimeout(() => load(attempt + 1), 400 * (attempt + 1));
          else setInitialFailed(true);
        });
    };
    load(0);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      off();
    };
  }, [bridge]);

  useEffect(() => {
    applyTheme(theme);
    // Android: Systemleisten in den Farben des Schemas (nach dem Setzen von `data-theme`)
    syncSystemBars();
  }, [theme]);
  useEffect(() => watchSystemBars(), []);
  useEffect(() => trackAltKey(), []);
  useEffect(() => {
    document.documentElement.lang = current.language;
  }, [current.language]);
  // Auch an der Dokumentwurzel: Dialoge (React Aria `Modal`) liegen als Portal außerhalb von `.app`
  useEffect(() => {
    document.documentElement.toggleAttribute('data-mobile', mobile);
  }, [mobile]);
  // Bildschirmtastatur: fokussiertes Feld im verkleinerten Dialog im Blick halten (app/keyboard.ts)
  useEffect(() => (mobile ? keepFocusedFieldVisible() : undefined), [mobile]);

  const setTheme = useCallback((next: Theme) => {
    writeTheme(next);
    setThemeState(next);
  }, []);

  const toast = useCallback((text: string, kind: Toast['kind'] = 'info', detail?: string) => {
    toastId.current += 1;
    const id = toastId.current;
    setToasts((list) => [...list.slice(-3), { id, kind, text, detail }]);
  }, []);
  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((x) => x.id !== id)), []);
  // Kern beim Start nicht erreichbar (und auch kein Stand über `onState` gekommen): sagen statt schweigen
  const hasView = view !== null;
  useEffect(() => {
    if (initialFailed && !hasView) toast(translator(STARTING.language).t('ng-ui-bridge-error'), 'error');
  }, [initialFailed, hasView, toast]);

  // Leeren und kurz danach setzen, damit derselbe Text erneut angesagt wird; eine noch ausstehende Ansage verfällt
  // (sonst landete nach `announce('')` – z. B. beim Dokumentwechsel – noch der Text des vorigen Dokuments)
  const liveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const announce = useCallback((text: string) => {
    if (liveTimer.current) clearTimeout(liveTimer.current);
    liveTimer.current = null;
    setLiveText('');
    if (text) liveTimer.current = setTimeout(() => setLiveText(text), 30);
  }, []);

  const language = current.language;
  const dispatch = useCallback(
    (event: UiEvent): Promise<boolean> =>
      bridge.dispatch(event).then(
        () => true,
        (e: unknown) => {
          const code = e instanceof Error ? e.message : 'ng-ui-bridge-error';
          toast(translator(language).code(code, {}, 'ng-ui-bridge-error'), 'error');
          return false;
        },
      ),
    [bridge, toast, language],
  );

  const openSettings = useCallback(
    (next: SettingsSectionId = 'signature') => {
      setSection(next);
      void dispatch({ type: 'open_settings' });
    },
    [dispatch],
  );

  // --- Dateien öffnen --------------------------------------------------------------------------
  // Geparkte Arbeit („Zur Startseite“, ADR 0004 Nachtrag 10): neue PDFs aus der Dateiauswahl bzw. abgelegte und
  // „Erneut signieren“ aus „Zuletzt signiert“ fragen vorher, ob sie zum Stapel kommen (`ParkedJoinDialog`); „Öffnen
  // mit“ und zweite Instanz entscheidet der Kern
  const [join, setJoin] = useState<JoinRequest | null>(null);
  const parkedRef = useRef(current.parked ?? null);
  parkedRef.current = current.parked ?? null;
  useEffect(() => {
    if (!current.parked) setJoin(null);
  }, [current.parked]);

  // „PDF hinzufügen“ im Arbeitsbereich (Plus-Knopf, Ablegen; ADR 0004 Nachtrag 32): Der Kern macht aus dem offenen
  // Dokument und den neuen einen Stapel und zeigt dessen Übersicht – die Oberfläche öffnet das Dokument gleich wieder
  // (seine Platzierung ist der Plan des Eintrags), man bleibt also im Dokument und sieht nur den Zähler „1 von n“.
  // Die Übersicht dazwischen bleibt unsichtbar (`switching`).
  const [switching, setSwitching] = useState<DocId | null>(null);
  // seit Beginn des Wechsels hat die Ansicht das Dokument verlassen (sonst gälte ein Wechsel „zurück ins selbe
  // Dokument“ sofort als angekommen und die Kartenansicht dazwischen blitzte auf)
  const maskAway = useRef(false);
  const beginMask = useCallback((doc: DocId) => {
    maskAway.current = false;
    setSwitching(doc);
  }, []);
  // Automatik „Dokument statt Kartenansicht“ (unten): scharf geschaltet und mit welchem Ziel
  const autoOpen = useRef(false);
  const autoTarget = useRef<DocId | null>(null);
  /** lässt sich das Ziel nicht öffnen (abgelehnt): dieses Dokument statt des ersten im Stapel */
  const autoFallback = useRef<DocId | null>(null);
  /** Ziel „das erste Dokument, das vorher nicht im Stapel war“ (die Dokumente vor dem Hinzufügen) */
  const autoBefore = useRef<Set<DocId> | null>(null);
  /**
   * „PDF hinzufügen“ ist unterwegs: Die nativen Apps übernehmen die Dateien nach der Antwort auf das Ereignis – der
   * Stapel erscheint erst danach (im Browser ist er sofort da). Die Automatik öffnet dann das erste neue Dokument.
   */
  const addIntent = useRef<{ before: Set<DocId>; stay: DocId; at: number } | null>(null);
  const batchRef = useRef(current.batch ?? null);
  batchRef.current = current.batch ?? null;
  /**
   * Ereignis, das den Kern aus dem offenen Dokument in seine Stapelübersicht führt – danach gleich wieder ein
   * Dokument öffnen: dasselbe (`stay`) bzw. mit `openNew` das erste neu hinzugekommene (lässt es sich nicht öffnen
   * oder kam keines dazu, wieder `stay`). Prüft der Kern das Ziel noch (native Apps: Voranalyse im Hintergrund),
   * öffnet es die Automatik, sobald es geht.
   */
  const stayAfter = useCallback(
    async (event: UiEvent, stay: DocId, openNew = false): Promise<boolean> => {
      const before = new Set<DocId>([stay, ...(batchRef.current?.items.map((i) => i.doc) ?? [])]);
      beginMask(stay);
      let reopened = false;
      if (openNew) addIntent.current = { before, stay, at: Date.now() };
      if (await dispatch(event)) {
        const v = await bridge.view().catch(() => null);
        if (v && v.step.step === 'batch' && v.batch && !v.document) {
          addIntent.current = null;
          const pending = (i: { status: { state: string } }) => i.status.state === 'analyzing';
          const fresh = openNew ? v.batch.items.filter((i) => !before.has(i.doc)) : [];
          const want = (fresh.find(isOpenable) ?? fresh.find(pending))?.doc ?? stay;
          const item = v.batch.items.find((i) => i.doc === want);
          // Ziel der Maske: sie endet, sobald dieses Dokument offen ist
          if (want !== stay) setSwitching(want);
          if (item && isOpenable(item)) {
            reopened = await dispatch({ type: 'open_batch_item', doc: want });
          } else if ((item && pending(item)) || v.batch.items.length === 0 || v.batch.items.some(pending)) {
            autoTarget.current = want;
            autoFallback.current = stay;
            autoOpen.current = true;
            reopened = true;
          }
        } else if (openNew && v && v.document) {
          // noch im Dokument: der Kern übernimmt die Dateien gerade – weiter, sobald der Stapel erscheint
          reopened = true;
        }
      } else addIntent.current = null;
      if (!reopened) setSwitching(null);
      return reopened;
    },
    [bridge, dispatch, beginMask],
  );
  // „PDF hinzufügen“ öffnet das neue Dokument (bei mehreren das erste neue): Wer ein PDF hinzufügt, will es sehen;
  // die Platzierung des bisherigen Dokuments bleibt dessen Plan, zurück geht es über den Zähler
  const addAndStay = useCallback((paths: string[], stay: DocId) => stayAfter({ type: 'open_files', paths, mode: 'add' }, stay, true), [stayAfter]);
  const docRef = useRef<ViewState['document']>(null);
  docRef.current = current.document ?? null;
  /** offenes Dokument in Bearbeitung – dorthin kehrt „PDF hinzufügen“ zurück */
  const stayDoc = (): DocId | null => {
    const d = docRef.current;
    return d && (d.phase === 'editing' || d.phase === 'warning') ? d.doc.id : null;
  };

  // „Zum Stapel“ (weitere Dokumente kamen von außen: „Öffnen mit“, Teilen): Der Kern bildet den Stapel und zeigt
  // seine Übersicht – die Oberfläche bleibt im Dokument und zeigt den Umschalter mit allen Dokumenten (Nachtrag 33)
  const showStack = useCallback(async () => {
    const stay = stayDoc();
    if (stay === null) return void dispatch({ type: 'show_batch' });
    if (await stayAfter({ type: 'show_batch' }, stay)) setOverlay('stack');
    return undefined;
  }, [dispatch, stayAfter]);

  // `mode` aus „+ PDF“ (ADR 0004 Nachtrag 9): „Anderes PDF öffnen“ wählt eine Datei, sonst Mehrfachauswahl;
  // was daraus folgt (Stapel, Schließen), entscheidet der Kern. Alle gewählten Pfade gehen in der Reihenfolge der
  // Auswahl an den Kern; Duplikate und fehlende Dateien meldet der Kern (ADR 0004 Nachtrag 17)
  const os = hintOs(current.platform.os, isMac);
  const browse = useCallback(
    async (mode?: OpenFilesMode) => {
      const multiple = mode !== 'replace';
      const open = (paths: string[]) => {
        const stay = mode === 'add' ? stayDoc() : null;
        if (!mode && parkedRef.current) setJoin({ paths });
        else if (stay !== null) void addAndStay(paths, stay);
        else void dispatch(mode ? { type: 'open_files', paths, mode } : { type: 'open_files', paths });
      };
      if (mobile) {
        // Mobile: Dokument-Picker bzw. SAF über das Plugin; Kopien in der Sandbox (keine Pfade der Quelle). Nicht
        // kopierbare Dateien (nicht lesbar, zu groß) zählt die native Seite – kurzer Hinweis statt stillem Verwerfen
        try {
          const { paths, skipped } = await bridge.pickMobileDocuments({ multiple });
          if (skipped > 0) toast(t.t('ng-ui-shell-pick-skipped', { count: skipped }), 'error');
          if (paths.length > 0) open(paths);
        } catch (e) {
          const code = e instanceof Error ? e.message : 'ng-ui-dialog-failed';
          toast(t.code(code, {}, 'ng-ui-dialog-failed'), 'error');
        }
        return;
      }
      try {
        const paths = await bridge.pickFiles({
          // Mehrfachauswahl: die Hinweiszeile des Dialogs sagt, wie mehrere markiert werden (macOS: ein Doppelklick
          // übernimmt nur die angeklickte Datei)
          title: multiple ? t.t('ng-ui-shell-pick-title', { os }) : t.t('dataSourceSelection-browse'),
          multiple,
          filters: [
            { name: t.t('common-PDFExtension_Description'), extensions: ['pdf'] },
            { name: t.t('common-AllExtension_Description'), extensions: ['*'] },
          ],
        });
        if (paths && paths.length > 0) open(paths);
      } catch {
        toast(t.t('ng-ui-dialog-failed'), 'error');
      }
    },
    [bridge, dispatch, addAndStay, t, toast, mobile, os],
  );

  // „Erneut signieren“ aus „Zuletzt signiert“ (ADR 0004 Nachtrag 15): wie „Öffnen“ (`sign_recent`, der Kern kennt
  // den Pfad), bei geparkter Arbeit erst die Rückfrage
  const signRecent = useCallback(
    (id: number) => {
      if (parkedRef.current) setJoin({ recentId: id });
      else void dispatch({ type: 'sign_recent', id });
    },
    [dispatch],
  );

  // „Demo starten“: frische Kopie des Demodokuments (Plattform) und weiter wie „Öffnen“ – bei geparkter Arbeit erst die
  // Rückfrage, was der Kern daraus macht, entscheidet er
  const startDemo = useCallback(async () => {
    try {
      const path = await bridge.demoDocument();
      if (parkedRef.current) setJoin({ paths: [path] });
      else void dispatch({ type: 'open_files', paths: [path] });
    } catch (e) {
      toast(t.code(e instanceof Error ? e.message : 'ng-ui-open-failed', {}, 'ng-ui-open-failed'), 'error');
    }
  }, [bridge, dispatch, t, toast]);

  const requestSign = useCallback(() => signHandler.current?.(), []);
  const registerSign = useCallback((handler: (() => void) | null) => {
    signHandler.current = handler;
  }, []);

  // --- Stapel im Arbeitsbereich (ADR 0004 Nachtrag 32) -------------------------------------------
  // Was der Kern nur ohne offenes Dokument annimmt, läuft als „Zurück zum Stapel“ + Ereignisse + „Eintrag öffnen“.
  // Bis das Dokument wieder lädt bzw. offen ist, bleibt die Kartenansicht dazwischen unsichtbar (`switching` = Ziel;
  // verfällt nach kurzer Zeit von selbst – der Kern verwirft unpassende Ereignisse ohne Fehler).
  const inOverview = useCallback(
    async (events: UiEvent[], reopen: DocId | null) => {
      const fromDoc = stayDoc() !== null;
      if (reopen !== null) beginMask(reopen);
      let ok = !fromDoc || (await dispatch({ type: 'back_to_batch' }));
      for (const event of events) ok = ok && (await dispatch(event));
      if (ok && reopen !== null) ok = await dispatch({ type: 'open_batch_item', doc: reopen });
      if (!ok) setSwitching(null);
    },
    [dispatch, beginMask],
  );
  // Dokument wechseln (Pfeile der Kopfzeile): der Umschalter schließt sich
  const switchDoc = useCallback(
    (doc: DocId) => {
      setOverlay(null);
      return inOverview([], doc);
    },
    [inOverview],
  );

  // Mehrere PDFs auf einmal geöffnet bzw. ein geparkter Stapel fortgesetzt (Nachtrag 33): Statt der Kartenansicht
  // öffnet sich gleich das erste Dokument, das sich öffnen lässt – der Zähler „1 von n“ zeigt den Stapel. Das gilt
  // bei jedem Eintritt in den Stapel, der nicht aus einem Dokument des Stapels kommt (Startseite, Laden mehrerer
  // Dateien, „Fertig“, Fehlerkarte …). Nach „Alle signieren“, nach einem Lauf (Zusammenfassung), nach dem Schließen
  // eines Dokuments und nach „Abbrechen“ beim Laden eines Stapeldokuments bleibt die Kartenansicht stehen. Solange
  // noch geprüft wird, wartet die Automatik; lässt sich kein Dokument öffnen, endet sie. Auch wenn die Oberfläche
  // schon mit einem Stapel startet (`openStackOnStart`).
  //
  // Wächst der Stapel, während ein Dokument offen ist, ohne dass die Oberfläche es veranlasst hat („Öffnen mit“,
  // Teilen, zweite Instanz – der Kern zeigt dann seine Übersicht), öffnet sich dieses Dokument gleich wieder.
  const prevMain = useRef<MainView>(main);
  const hadOpenItem = useRef(false);
  const lastDoc = useRef<{ doc: DocId; count: number } | null>(null);
  const switchingRef = useRef(switching);
  switchingRef.current = switching;
  const stackSize = current.batch?.items.length ?? 0;
  const batchIdle = main === 'batch' && !!current.batch && !current.batch.running && !current.batch.summary;
  const firstOpenable = batchIdle ? (current.batch?.items.find(isOpenable)?.doc ?? null) : null;
  const openableDocs = batchIdle ? (current.batch?.items.filter(isOpenable).map((i) => i.doc).join(',') ?? '') : '';
  const stillChecking = batchIdle && (current.batch?.items.length === 0 || !!current.batch?.items.some((i) => i.status.state === 'analyzing'));
  useEffect(() => {
    const from = prevMain.current;
    prevMain.current = main;
    if (main !== 'batch') {
      autoOpen.current = false;
      autoTarget.current = null;
      autoFallback.current = null;
      autoBefore.current = null;
    } else if (from !== 'batch' && from !== 'workspace' && from !== 'warning' && !(from === 'loading' && hadOpenItem.current) && (from !== 'starting' || openStackOnStart)) {
      autoOpen.current = true;
    } else if (from === 'workspace' || from === 'warning') {
      const intent = addIntent.current;
      addIntent.current = null;
      // nur wenn wirklich ein Dokument dazugekommen ist (nur Duplikate bzw. fehlende Dateien: der Kern bleibt im
      // Dokument – ein späterer Weg in die Kartenansicht, etwa „Alle signieren“, ist dann kein Hinzufügen mehr)
      const added = !!intent && (batchRef.current?.items ?? []).some((i) => !intent.before.has(i.doc));
      if (intent && added && Date.now() - intent.at < 20_000) {
        // „PDF hinzufügen“ der Oberfläche: das erste neue Dokument (die Kartenansicht bleibt bis dahin verdeckt)
        setSwitching(intent.stay);
        autoBefore.current = intent.before;
        autoFallback.current = intent.stay;
        autoOpen.current = true;
      } else if (switchingRef.current === null && lastDoc.current && stackSize > lastDoc.current.count) {
        autoTarget.current = lastDoc.current.doc;
        autoOpen.current = true;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nur der Wechsel der Ansicht zählt
  }, [main, openStackOnStart]);
  // nach dem Effekt oben: das zuletzt offene Dokument und die Größe des Stapels zu dieser Zeit (ohne Stapel: 1)
  const editingDoc = current.document && (current.document.phase === 'editing' || current.document.phase === 'warning') ? current.document.doc.id : null;
  useEffect(() => {
    if (editingDoc !== null) lastDoc.current = { doc: editingDoc, count: Math.max(stackSize, 1) };
  });
  // nach dem Effekt oben: der Stand der vorigen Ansicht (ein Dokument des Stapels war offen bzw. lud gerade)
  const openItem = current.batch?.open_item ?? null;
  useEffect(() => {
    hadOpenItem.current = openItem !== null;
  });
  useEffect(() => {
    if (!autoOpen.current || !batchIdle) return;
    const wanted = autoTarget.current;
    const before = autoBefore.current;
    let item = wanted === null ? undefined : current.batch?.items.find((i) => i.doc === wanted);
    if (before) {
      // das erste neue Dokument, das sich öffnen lässt; werden die neuen noch geprüft: warten
      const fresh = (current.batch?.items ?? []).filter((i) => !before.has(i.doc));
      item = fresh.find(isOpenable);
      if (!item && fresh.some((i) => i.status.state === 'analyzing')) return;
    }
    // das gewünschte Dokument wird noch geprüft: warten; gibt es es nicht (mehr) oder lässt es sich nicht öffnen: das erste
    if (item && !isOpenable(item) && item.status.state === 'analyzing') return;
    const fallback = autoFallback.current;
    const back = fallback === null ? undefined : current.batch?.items.find((i) => i.doc === fallback && isOpenable(i));
    const target = item && isOpenable(item) ? item.doc : (back?.doc ?? firstOpenable);
    if (target !== null) {
      autoOpen.current = false;
      autoTarget.current = null;
      autoFallback.current = null;
      autoBefore.current = null;
      void inOverview([], target);
    } else if (!stillChecking) {
      autoOpen.current = false;
      autoTarget.current = null;
      autoFallback.current = null;
      autoBefore.current = null;
      setSwitching(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `openableDocs` steht für die Einträge
  }, [batchIdle, firstOpenable, openableDocs, stillChecking, inOverview]);

  // Ende der Maske: das Ziel ist offen, nachdem die Ansicht das Dokument verlassen hatte – sonst nach kurzer Zeit.
  // Danach steht der Tastaturfokus wieder auf dem Zähler der Kopfzeile (er war mit der Kopfzeile verschwunden).
  const overlayRef = useRef(overlay);
  overlayRef.current = overlay;
  useEffect(() => {
    if (switching === null) return undefined;
    const inDoc = main === 'workspace' || main === 'warning';
    if (!inDoc) maskAway.current = true;
    else if (maskAway.current && openItem === switching) {
      setSwitching(null);
      const id = setTimeout(() => {
        const active = document.activeElement;
        const lost = !active || active === document.body || active.id === 'main' || !active.isConnected;
        if (lost && overlayRef.current === null) document.querySelector<HTMLElement>('[data-testid="stack-count"]')?.focus({ preventScroll: true });
      }, 50);
      return () => clearTimeout(id);
    }
    // wartet die Automatik noch auf die Prüfung des Kerns, bleibt die Maske länger
    const timer = setTimeout(() => setSwitching(null), autoOpen.current ? 8000 : 2500);
    return () => clearTimeout(timer);
  }, [switching, main, openItem]);

  // „Alle signieren“ aus dem Umschalter: in die Kartenansicht ohne offenes Dokument und dort starten, sobald sie es
  // freigibt – der Wunsch gilt nur kurz und verfällt, wenn sie es nicht tut (kein Dokument signierbar)
  const pendingSignAll = useRef(0);
  const signAllNow = useCallback(() => {
    setOverlay(null);
    // ein eben erst beantwortetes „PDF hinzufügen“ (nur Duplikate: der Kern blieb im Dokument) verdeckt nichts mehr
    addIntent.current = null;
    setSwitching(null);
    const stamp = Date.now();
    pendingSignAll.current = stamp;
    setTimeout(() => {
      if (pendingSignAll.current === stamp) pendingSignAll.current = 0;
    }, 3000);
    void dispatch({ type: 'back_to_batch' }).then((ok) => {
      if (!ok && pendingSignAll.current === stamp) pendingSignAll.current = 0;
    });
  }, [dispatch]);
  const signAllFromStack = useCallback(() => afterPendingInput(signAllNow), [signAllNow]);
  const canStartBatch = main === 'batch' && current.actions.start_batch;
  useEffect(() => {
    if (!canStartBatch || pendingSignAll.current === 0) return;
    pendingSignAll.current = 0;
    signHandler.current?.();
  }, [canStartBatch]);

  // Umschalter nur mit Stapel: fällt der weg (Dokument geschlossen, Lauf), schließt er sich – nicht, während ein
  // Ereignis aus dem Umschalter (Entfernen, automatische Positionierung) das Dokument kurz schließt und wieder öffnet
  // Er bleibt auch mit nur noch einem Dokument offen (Entfernen bis auf eines); erst ohne Dokument fällt er weg.
  const hasStack = stackDocOpen(current);
  useEffect(() => {
    if (!hasStack && switching === null) setOverlay((o) => (o === 'stack' ? null : o));
  }, [hasStack, switching]);

  // --- Drag & Drop -----------------------------------------------------------------------------
  const dropState = useRef({ current, dispatch, toast, addAndStay });
  dropState.current = { current, dispatch, toast, addAndStay };
  useEffect(() => {
    return bridge.onFileDrag((e: FileDragEvent) => {
      if (e.type === 'enter' || e.type === 'over') {
        setDragActive(true);
        return;
      }
      setDragActive(false);
      if (e.type !== 'drop' || e.paths.length === 0) return;
      const { current: v, dispatch: d, toast: tst, addAndStay: stayAdd } = dropState.current;
      if (v.settings) {
        const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(e.x, e.y) : null;
        const image = e.paths.find((p) => IMAGE_EXT.test(p));
        if (image && hit?.closest('[data-emblem-drop]')) window.dispatchEvent(new CustomEvent(EMBLEM_DROP_EVENT, { detail: image }));
        return;
      }
      // in den Arbeitsbereich abgelegt: wie der Plus-Knopf „PDF hinzufügen“ (`mode: 'add'`, Nachtrag 9 und 32) –
      // das offene Dokument und die neuen werden zum Stapel, das Dokument bleibt offen
      const add = !!v.document && (v.document.phase === 'editing' || v.document.phase === 'warning');
      if (add && v.document && v.actions.open_files) {
        void stayAdd(e.paths, v.document.doc.id);
        return;
      }
      if (!v.actions.open_files) tst(translator(v.language).t('ng-ui-drop-not-here'));
      // auf die Startseite mit geparkter Arbeit: erst fragen (Nachtrag 10)
      else if (v.parked) setJoin({ paths: e.paths });
      else void d({ type: 'open_files', paths: e.paths });
    });
  }, [bridge]);

  // --- Tastatur --------------------------------------------------------------------------------
  const keyState = useRef({ current, browse, startDemo, openSettings, requestSign, overlay, dispatch, showStack });
  keyState.current = { current, browse, startDemo, openSettings, requestSign, overlay, dispatch, showStack };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { current: v, browse: b, startDemo: demo, openSettings: settings, requestSign: sign, overlay: o, dispatch: d, showStack: stack } = keyState.current;
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const k = (e.key ?? '').toLowerCase(); // Autofill löst `keydown` ohne `key` aus
      // F1 = Hilfe, auch über dem Signierdialog (z. B. „Was ist der Vergleichswert?“)
      if (e.key === 'F1' && HELP_AVAILABLE) {
        e.preventDefault();
        setHelp((h) => h ?? { target: null });
        return;
      }
      const blocked = o !== null || v.settings !== null || document.querySelector('[data-modal-layer]') !== null;
      if (mod && !e.altKey && !e.shiftKey && k === 'k' && PALETTE_AVAILABLE) {
        e.preventDefault();
        if (o === 'palette') {
          setOverlay(null);
          return;
        }
        // nicht beim Signieren und nicht über anderen Dialogen (Ersteinrichtung, Rückfragen, „Signatur
        // fortsetzen“ …); über den Einstellungen und der Kürzelübersicht wie im Prototyp
        const otherDialog = Array.from(document.querySelectorAll('[data-modal-layer]')).some((el) => !el.closest('.settings-modal, .shortcuts-modal, .palette-modal'));
        if (v.step.step !== 'signing' && !otherDialog) setOverlay('palette');
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.key === ',') {
        if (v.actions.settings && !blocked) {
          e.preventDefault();
          settings();
        }
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && k === 'o') {
        if (v.actions.open_files && !blocked) {
          e.preventDefault();
          void b();
        }
        return;
      }
      // „Demo starten“ (`demoKeys`): Apps ⌘/Strg+D, Web ⌥⇧D bzw. Alt+Umschalt+D über die physische Taste (unter macOS
      // tippt ⌥⇧D ein Sonderzeichen); nicht beim Tippen
      const dk = demoKeys();
      if (e.code === 'KeyD' && mod === dk.mod && e.altKey === !!dk.alt && e.shiftKey === !!dk.shift && !(isMac ? e.ctrlKey : e.metaKey) && !isTyping(e.target)) {
        if (v.actions.open_files && !blocked) {
          e.preventDefault();
          void demo();
        }
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && k === 'b') {
        // ⌘/Strg+B = „Zum Stapel“ bzw. „Zurück zum Stapel“ (Freigabe `actions.show_batch` bzw. aus dem Stapel geöffnet)
        // mit mehreren Dokumenten im Stapel: Umschalter mit den Vorschauen auf und zu (Nachtrag 32)
        // (zu nur, wenn kein weiterer Dialog darüber liegt, etwa eine Rückfrage)
        const onlySwitcher = o === 'stack' && document.querySelectorAll('[data-modal-layer]').length <= 1;
        if (stackInfo(v) && (onlySwitcher || !blocked)) {
          e.preventDefault();
          setOverlay(o === 'stack' ? null : 'stack');
          return;
        }
        if (o === 'stack') return;
        const nav = batchNav(v);
        if (nav && !blocked) {
          e.preventDefault();
          if (nav === 'back') void d({ type: 'back_to_batch' });
          else void stack();
        }
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.key === 'Enter') {
        // ⌘↵ = „Signieren“ bzw. im Stapel „Alle signieren“ (ausdrückliche Aktion, A1)
        if ((v.actions.sign || v.actions.start_batch) && !blocked) {
          e.preventDefault();
          sign();
        }
        return;
      }
      // ↵ allein im Arbeitsbereich (Signatur positionieren): wie der Knopf „Signieren“ – nicht beim Tippen und
      // nicht, wenn der Fokus auf einem eigenen Bedienelement steht (dort löst ↵ dieses aus)
      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat && !e.isComposing && !e.defaultPrevented) {
        if (mainView(v) === 'workspace' && v.step.step !== 'signing' && v.actions.sign && !blocked && !isTyping(e.target) && !isOwnControl(e.target)) {
          e.preventDefault();
          sign();
        }
        return;
      }
      // Einzeltaste: im barrierefreien Modus aus (WCAG 2.1.4, Sprachsteuerung); dort über ⌘K bzw. die Hilfe
      if (e.key === '?' && !mod && !isTyping(e.target) && PALETTE_AVAILABLE && !blocked && !accessibilityOf(v).mode) {
        e.preventDefault();
        setOverlay('shortcuts');
        return;
      }
      const key = accessKeyFromEvent(e, isMac);
      if (key && triggerAccessKey(key)) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isMac]);

  // --- Fokus und Titel beim Ansichtswechsel ------------------------------------------------------
  useEffect(() => {
    document.title = `PIDA – ${t.t(TITLE[main])}`;
  }, [main, t]);
  // Jede Ansicht beginnt oben: `.app-main` ist für alle Ansichten derselbe Container. Ohne Zurücksetzen
  // übernähme z. B. der Arbeitsbereich (`overflow: hidden`) den Bildlauf der Startseite – im Querformat des
  // Telefons stünden Werkzeugleiste und Sheet dann verschoben und ließen sich nicht zurückrollen.
  useLayoutEffect(() => {
    const el = document.getElementById('main');
    if (el) el.scrollTop = 0;
  }, [main]);
  const firstView = useRef(true);
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return undefined;
    }
    const id = setTimeout(() => {
      const active = document.activeElement;
      if (active && active !== document.body && document.body.contains(active)) return;
      (document.querySelector<HTMLElement>('[data-main-heading]') ?? document.getElementById('screen-heading') ?? document.getElementById('main'))?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(id);
  }, [main]);
  // Fokus-Rückfall: Schließt ein Overlay, dessen Auslöser nicht mehr existiert, stünde der Fokus auf <body>
  const overlayOpen = current.settings !== null || cardMode(current) !== null || overlay !== null;
  const wasOpen = useRef(overlayOpen);
  useEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = overlayOpen;
    if (!was || overlayOpen) return undefined;
    const timer = setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) document.getElementById('main')?.focus({ preventScroll: true });
    }, 60);
    return () => clearTimeout(timer);
  }, [overlayOpen]);

  // „Ignorieren“ im Warnkasten der Überdeckung (ADR 0004 Nachtrag 35): je Dokument, nur in der Oberfläche. Die Menge
  // liegt hier und nicht im Arbeitsbereich, weil der beim Wechsel zwischen Stapeldokumenten neu aufgebaut wird.
  const [overlapIgnored, setOverlapIgnored] = useState<ReadonlySet<DocId>>(() => new Set());
  const ignoreOverlap = useCallback((doc: DocId) => setOverlapIgnored((prev) => (prev.has(doc) ? prev : new Set(prev).add(doc))), []);
  // geschlossene Dokumente vergessen: weder offen noch im Stapel (geparkte Arbeit kommt mit denselben Dokumenten wieder)
  useEffect(() => {
    if (current.parked) return;
    const open = new Set<DocId>(current.batch?.items.map((i) => i.doc) ?? []);
    if (current.document) open.add(current.document.doc.id);
    setOverlapIgnored((prev) => {
      const kept = [...prev].filter((d) => open.has(d));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [current.document, current.batch, current.parked]);

  const ctx = useMemo<AppContextValue>(
    () => ({ bridge, view: current, dispatch, t, announce, toast, dragActive, isMac, theme, setTheme, openSettings, openHelp, settingsSection: section, browse, signRecent, startDemo, overlay, setOverlay, requestSign, registerSign, switchDoc, inOverview, switching: switching !== null, signAllFromStack, showStack, overlapIgnored, ignoreOverlap }),
    [bridge, current, dispatch, t, announce, toast, dragActive, isMac, theme, setTheme, openSettings, openHelp, section, browse, signRecent, startDemo, overlay, requestSign, registerSign, switchDoc, inOverview, switching, signAllFromStack, showStack, overlapIgnored, ignoreOverlap],
  );

  const commands = useMemo(
    () =>
      buildCommands({
        view: current,
        t,
        isMac,
        dispatch,
        browse,
        startDemo,
        requestSign,
        openSettings,
        setTheme,
        setOverlay,
        showStack,
      }),
    [current, t, isMac, dispatch, browse, startDemo, requestSign, openSettings, setTheme, showStack],
  );

  const step = current.step;
  // Web-Variante: Banner mit den Downloads der Apps (DownloadBanner.tsx)
  const web = webProfile() !== null;
  return (
    <I18nProvider locale={current.language === 'de' ? 'de-AT' : 'en-GB'}>
      <AppContext.Provider value={ctx}>
        <div
          className={`app view-${main === 'workspace' ? 'workspace' : main === 'done' ? 'done' : main === 'batch' ? 'batch' : 'start'}`}
          data-step={step.step}
          data-view={main}
          data-drag={dragActive || undefined}
          data-mobile={mobile || undefined}
          data-os={current.platform.os}
          data-web={web || undefined}
        >
          <a className="skip-link" href="#main">
            {t.t('ng-ui-shell-skip')}
          </a>
          {web ? <CallerBanner fallback={<DownloadBanner />} /> : null}
          <Header theme={theme} onTheme={setTheme} />
          <main
            id="main"
            className="app-main"
            tabIndex={-1}
            // Arbeitsbereich (`overflow: hidden`): der Inhaltsbereich rollt nie – rollt ihn etwas trotzdem (Fokus,
            // `scrollIntoView` in WKWebView), sofort zurück, sonst stünde alles verschoben (macOS-Testbuild 30.10.2026)
            onScroll={(e) => {
              if (main === 'workspace' && e.currentTarget.scrollTop !== 0) e.currentTarget.scrollTop = 0;
            }}
          >
            {main === 'starting' ? <StartingCard /> : null}
            {main === 'start' ? <StartView /> : null}
            {main === 'loading' && step.step === 'loading' ? <LoadingCard step={step} /> : null}
            {main === 'workspace' && current.document ? <Workspace doc={current.document} /> : null}
            {/* beim Dokumentwechsel liegt die Übersicht nur dazwischen (`switchDoc`) */}
            {main === 'batch' && current.batch && switching === null ? <BatchView batch={current.batch} /> : null}
            {main === 'warning' && step.step === 'warning' ? <WarningCard step={step} /> : null}
            {main === 'done' && step.step === 'output' ? <DoneView step={step} /> : null}
            {main === 'error' && step.step === 'error' ? <ErrorCard step={step} /> : null}
            {main === 'finished' && step.step === 'finished' ? <FinishedCard exitCode={step.exit_code} /> : null}
          </main>
          <SigningCard />
          {step.step === 'output' ? <OutputDialogs result={step.result} /> : null}
          {current.settings ? <SettingsPanel settingsView={current.settings} section={section} /> : null}
          {(current.migration || current.first_run) && !current.settings ? <Onboarding migration={current.migration} firstRun={current.first_run} /> : null}
          {current.resume && !current.settings && !current.migration ? <ResumeDialog offer={current.resume} /> : null}
          {join && current.parked ? <ParkedJoinDialog parked={current.parked} request={join} onClose={() => setJoin(null)} /> : null}
          <CommandPalette isOpen={overlay === 'palette'} onClose={() => setOverlay(null)} commands={commands} />
          {HELP_AVAILABLE && help ? (
            <Suspense fallback={null}>
              <HelpPanel target={help.target} onClose={() => setHelp(null)} />
            </Suspense>
          ) : null}
          {overlay === 'qr' ? <QrPlaceholderDialog onClose={() => setOverlay(null)} /> : null}
          {overlay === 'stack' && current.batch && (hasStack || switching !== null) ? <StackSwitcher batch={current.batch} onClose={() => setOverlay(null)} /> : null}
          <ShortcutsDialog isOpen={overlay === 'shortcuts'} onClose={() => setOverlay(null)} commands={commands} shortcuts={buildShortcuts(t, isMac)} />
          <Toasts toasts={toasts} onDismiss={dismiss} notices={current.notices} />
          {/* `data-live-announcer`: React Aria lässt die Region bei offenen Dialogen sichtbar (sonst inert, Ansagen gingen verloren) */}
          <div className="sr-only" aria-live="polite" aria-atomic="true" data-live-announcer="true" data-testid="live-region">
            {liveText}
          </div>
        </div>
      </AppContext.Provider>
    </I18nProvider>
  );
}
