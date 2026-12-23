/**
 * Stapel als Kartenansicht (ADR 0004 §2.7/§3.8, Nachtrag 32 und 33): je Dokument eine Karte mit erster Seite, Name,
 * Seitenzahl, Größe und Status, darunter Schätzung („3 Dokumente · 1 Anmeldung · 3 Bestätigungen“), Speicherort,
 * Kurzhinweis Datenschutz, Konto-Chip und „Alle signieren (n)“. Verwaltet wird der Stapel nur im Umschalter: die Karte
 * „Neu“, Entfernen und „Für diesen Stapel automatisch positionieren“ (`BatchAutoPosition`, Nachtrag 8) fehlen auf der
 * Seite. Dieselbe Ansicht in zwei Lagen:
 *
 * - `overlay`: Umschalter über dem Arbeitsbereich (Zähler der Kopfzeile, ⌘/Strg+B). Eine Karte wechselt das
 *   Dokument und schließt den Umschalter; Entfernen und die automatische Positionierung laufen über `inOverview` der
 *   Shell (der Kern nimmt sie nur ohne offenes Dokument an) – der Umschalter bleibt dabei offen und zeigt das
 *   Ergebnis; „Alle signieren“ führt in die Seitenlage und löst dort aus.
 * - `page`: ohne offenes Dokument – während eines Laufs mit Fortschritt k/n (Details in der Stapelkarte), danach mit
 *   der Zusammenfassung über alle Einträge samt Speicherort und „Im Ordner zeigen“, und wenn sich kein Dokument öffnen
 *   lässt. Die frühere Listenansicht „Stapelübersicht“ gibt es nicht mehr.
 *
 * Alles kommt aus `ViewState::batch` (Status, Schätzung, Ausgabenamen, Ordner). „Alle signieren“ ist eine
 * ausdrückliche Aktion (A1): mit gewähltem Signiermittel `start_batch`, sonst öffnet sich das Menü des
 * Konto-Chips und die Wahl dort startet. Ohne Signiermittel-Auswahl (nur ein Signiermittel, auf iOS/Android immer –
 * `signers.choice_offered`, ADR 0004 Nachtrag 20) kein Konto-Chip: der Kern hat das eine gewählt. Ordnerwahl und
 * der Umgang mit vorhandenen Dateien werden **vor** dem Start festgelegt (`StartBatchDialog`, nur wenn es etwas zu
 * entscheiden gibt).
 */
import { useCallback, useEffect, useId, useState, type KeyboardEvent } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { useApp } from '../../app/context';
import { webProfile } from '../../core/web-profile';
import { isMobile, type BackendId, type BatchFlowView, type BatchItemView, type BatchView as BatchViewData, type DocId, type DocumentView, type UiEvent } from '../../core/types';
import { AccessButton, Badge, Button, Details, IconButton, keyShortcut, Progress, Spinner } from '../../ui/controls';
import { DialogHeader } from '../../ui/Dialog';
import { IconAlert, IconCheckCircle, IconClock, IconDownload, IconFolder, IconInfo, IconLayers, IconLock, IconPlus, IconSignature, IconTarget, IconTrash } from '../../ui/Icons';
import { accessibilityOf } from '../accessibility';
import { PrivacyNote } from '../settings';
import { formatSize } from '../workspace/placement';
import { SignerChip } from '../workspace/SignerChip';
import { signerChoice } from '../workspace/signers';
import { isAutoPlaced } from '../workspace/placement';
import { BatchAutoPosition } from './BatchAutoPosition';
import { batchFlow, leadMsg } from './flow';
import { StartBatchDialog } from './StartBatchDialog';
import { estimateText, isOpenable, isSignable, outputText, statusDetail, statusLabel, statusTone, summaryCounts, summaryPlace } from './texts';
import './batch.css';

/** Einträge, die „Alle signieren“ an den Kern übergibt (genau diese, §3.8). */
export function signableDocs(batch: BatchViewData): number[] {
  return batch.items.filter(isSignable).map((i) => i.doc);
}

/** Startdialog nötig: Ordnerwahl oder vorhandene Zieldateien (sonst startet „Alle signieren“ direkt). */
export function needsStartDialog(batch: BatchViewData): boolean {
  return batch.output.needs_folder || batch.items.some((i) => isSignable(i) && i.target_exists);
}

export function BatchView({ batch, mode = 'page', onClose }: { batch: BatchViewData; mode?: 'page' | 'overlay'; /** Umschalter schließen (`overlay`) */ onClose?: () => void }) {
  const { t, view, dispatch, bridge, toast, registerSign, browse, isMac, inOverview, switchDoc, signAllFromStack, switching } = useApp();
  const overlay = mode === 'overlay';
  // offenes Dokument (nur im Umschalter): seine Karte ist markiert, sein Eintrag zählt als signierbar
  const openDoc = overlay ? (view.document?.doc.id ?? null) : null;
  const mobile = isMobile(view);
  const [chip, setChip] = useState<{ open: boolean; sign: boolean }>({ open: false, sign: false });
  const [starting, setStarting] = useState<BackendId | null>(null);
  const running = batch.running;
  // … sofern es bearbeitet wird (mit offener Analysewarnung ist es noch nicht signierbar)
  const openSignable = openDoc !== null && view.document?.phase === 'editing';
  const signable = batch.items.filter((i) => isSignable(i) || (openSignable && i.doc === openDoc));
  const existing = signable.filter((i) => i.target_exists).length;
  const progress = view.step.step === 'signing' && view.step.progress.batch ? view.step.progress : null;
  const selected = view.signers.options.find((o) => o.backend === view.signers.selected);
  const leaves = selected?.capabilities?.document_leaves_device === true;
  // Wortlaut je Signiermittel (Kern: `batch_flow`); im Lauf das des Laufs, ohne Wahl („Jedes Mal fragen“) neutral
  const flow = batchFlow(view, progress?.backend ?? view.signers.selected);
  const summary = running ? null : batch.summary;
  const choice = signerChoice(view);

  const checkFirst = accessibilityOf(view).check_before_sign;
  const start = useCallback(
    (backend: BackendId) => {
      setChip({ open: false, sign: false });
      // „Vor dem Signieren prüfen“ gilt auch im Stapel: erst die Liste, wo die Signaturen hinkommen
      if (checkFirst || needsStartDialog(batch)) setStarting(backend);
      else void dispatch({ type: 'start_batch', backend, docs: signableDocs(batch), output_dir: null, on_existing: 'keep_both' });
    },
    [batch, dispatch, checkFirst],
  );

  // „Alle signieren“ (Knopf, ⌘↵): mit gewähltem Signiermittel sofort, sonst das Menü des Konto-Chips (ohne
  // Auswahl gibt es keines, Nachtrag 20)
  const signAll = useCallback(() => {
    // Umschalter: erst zurück in die Seitenlage, dort löst die Shell diesen Knopf aus (der Kern startet nur ohne
    // offenes Dokument)
    if (overlay) return signAllFromStack();
    if (!view.actions.start_batch) return;
    if (view.signers.selected) start(view.signers.selected);
    else if (choice) setChip({ open: true, sign: true });
  }, [overlay, signAllFromStack, view.actions.start_batch, view.signers.selected, choice, start]);
  // ⌘↵ gehört im Umschalter weiter dem Arbeitsbereich („Signieren“)
  useEffect(() => {
    if (overlay) return undefined;
    registerSign(signAll);
    return () => registerSign(null);
  }, [overlay, signAll, registerSign]);

  // Ereignisse, die der Kern nur ohne offenes Dokument annimmt (Entfernen, automatische Positionierung): im
  // Umschalter über die Shell – zurück, Ereignis, Dokument wieder öffnen
  // Solange ein Wechsel läuft bzw. das Dokument noch lädt, nimmt der Umschalter nichts an: ein zweiter Klick
  // wüsste nicht, wohin er zurückkehrt, und endete ohne offenes Dokument
  const busy = overlay && (switching || openDoc === null);
  const send = useCallback(
    (event: UiEvent, reopen: DocId | null = openDoc) => {
      if (busy) return;
      if (overlay) void inOverview([event], reopen);
      else void dispatch(event);
    },
    [busy, overlay, inOverview, dispatch, openDoc],
  );
  // Das offene Dokument zählt der Kern erst als „von Hand platziert“, wenn es in den Stapel zurückgelegt ist – die
  // Rückfrage der automatischen Positionierung soll es schon vorher nennen
  const openItem = openDoc === null ? undefined : batch.items.find((i) => i.doc === openDoc);
  const openManual = overlay && !!view.document && view.document.phase === 'editing' && !isAutoPlaced(view.document) && openItem?.status.state !== 'positioned';
  const manualPlans = batch.manual_plans + (openManual ? 1 : 0);
  const remove = (doc: DocId) => {
    if (doc !== openDoc) return send({ type: 'remove_from_batch', doc });
    // das offene Dokument entfernt: weiter mit dem nächsten, das sich öffnen lässt – der Umschalter bleibt offen.
    // Lässt sich keines öffnen, schließt er: Seitenlage bzw., war es das letzte Dokument, die Startseite
    const at = batch.items.findIndex((i) => i.doc === doc);
    const next = batch.items.slice(at + 1).find(isOpenable) ?? batch.items.slice(0, at).reverse().find(isOpenable);
    if (!next) onClose?.();
    send({ type: 'remove_from_batch', doc }, next ? next.doc : null);
  };
  const open = (doc: DocId) => {
    if (!overlay) void dispatch({ type: 'open_batch_item', doc });
    else if (doc === openDoc) onClose?.();
    else void switchDoc(doc);
  };
  const add = () => {
    onClose?.();
    void browse(overlay ? 'add' : undefined);
  };
  const addKey = t.accessKey('ng-ui-batch-add');

  // ←/→ zwischen den Karten, Pos1/Ende an die Ränder
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (dir === 0 && e.key !== 'Home' && e.key !== 'End') return;
    const cards = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button.batch-card-main:not([disabled])'));
    const at = cards.indexOf(document.activeElement as HTMLElement);
    if (cards.length === 0 || (at < 0 && (e.target as HTMLElement).closest('button, summary') !== null)) return;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? cards.length - 1 : Math.min(cards.length - 1, Math.max(0, (at < 0 ? 0 : at) + dir));
    e.preventDefault();
    cards[next]?.focus();
  };

  const lastSigned = [...batch.items].reverse().find((i) => i.status.state === 'signed');
  const reveal = () => bridge.revealOutput(lastSigned?.doc ?? null).catch(() => toast(t.t('ng-ui-open-failed'), 'error'));
  const done = progress?.confirmations_done ?? 0;
  const total = progress?.total ?? 0;
  const current = progress?.doc ?? null;
  // Web: kein Speicherort – die Ergebnisse kommen als ZIP (`revealOutput` der Web-Brücke)
  const web = webProfile() !== null;
  const place = summary && !web ? summaryPlace(t, summary, batch.output) : null;
  const aborted = !!summary && summary.aborted;

  return (
    <div className={`batch-view is-${mode}`} data-running={running || undefined}>
      {overlay ? (
        <DialogHeader title={t.t('ng-ui-stack-title')} subtitle={t.t(leadMsg(flow))} onClose={onClose} icon={<IconLayers size={20} />} />
      ) : (
        <div className="batch-titles">
          <p className="eyebrow">
            <IconLayers size={16} />
            {t.t('ng-ui-batch-title')}
          </p>
          <h1 className="view-title" id="main-heading" tabIndex={-1} data-main-heading="">
            {t.t('ng-ui-batch-docs', { n: batch.items.length })}
          </h1>
          <p className="view-lead">{t.t(leadMsg(flow))}</p>
        </div>
      )}
      {running ? (
        <div className="batch-progress">
          <Progress label={t.t('ng-ui-batch-progress', { done, total })} value={total ? (done / total) * 100 : 0} valueLabel={`${done} / ${total}`} />
          {current ? (
            <p className="batch-progress-current">
              <Spinner size={14} />
              {current.name}
            </p>
          ) : null}
        </div>
      ) : null}

      {summary ? (
        <div className={`callout ${aborted || summary.signed === 0 ? 'callout-info' : 'callout-success'} batch-summary`} role="status">
          {aborted ? <IconInfo size={22} /> : <IconCheckCircle size={22} />}
          <div>
            <p className="callout-title">{t.t(aborted ? 'ng-ui-batch-sum-title-aborted' : 'ng-ui-batch-sum-title')}</p>
            <p>{summaryCounts(t, summary)}</p>
            {place ? <p className="callout-muted">{place}</p> : null}
            <div className="callout-actions">
              {!mobile && lastSigned ? (
                <Button variant="secondary" size="sm" onPress={() => void reveal()}>
                  {web ? <IconDownload size={15} /> : <IconFolder size={15} />}
                  {t.t(web ? 'ng-ui-batch-download-zip' : 'ng-ui-batch-reveal')}
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" onPress={() => void dispatch({ type: 'navigate', step: 'Open' })} isDisabled={!view.actions.home}>
                {t.t('ng-ui-batch-new')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <ul className="batch-list" aria-label={t.t('ng-ui-batch-list')} onKeyDown={onKeyDown}>
        {batch.items.map((item) => (
          <BatchCard key={item.doc} item={item.doc === openDoc && openSignable && view.document ? liveItem(item, view.document) : item} running={running} flow={flow} current={item.doc === openDoc} reviewed={openSignable && item.doc === openDoc} onOpen={() => open(item.doc)} onRemove={overlay ? () => remove(item.doc) : undefined} isDisabled={busy} />
        ))}
        {/* Stapel verwalten (hinzufügen, entfernen, automatisch positionieren) nur im Umschalter über dem Dokument –
            die Seite zeigt Stand, Lauf und Ergebnis (Nachtrag 33) */}
        {running || !overlay ? null : (
          <li className="batch-card is-new">
            <AriaButton
              className="batch-card-main"
              aria-label={t.t('ng-ui-batch-add')}
              aria-keyshortcuts={addKey ? keyShortcut(addKey, isMac) : undefined}
              data-accesskey={addKey ?? undefined}
              onPress={add}
              isDisabled={!view.actions.open_files}
              data-testid="batch-new"
            >
              <span className="batch-thumb" aria-hidden="true">
                <IconPlus size={28} />
              </span>
              <span className="batch-card-name" aria-hidden="true">
                {t.t('ng-ui-stack-new')}
              </span>
            </AriaButton>
          </li>
        )}
      </ul>

      {!running ? (
        <div className="batch-facts">
          {batch.estimate && batch.estimate.documents === 0 ? null : batch.estimate ? (
            <p className="batch-fact" data-testid="batch-estimate">
              <IconClock size={15} />
              <span>
                <span className="batch-fact-label">{t.t('ng-ui-batch-estimate')}: </span>
                {estimateText(t, batch.estimate)}
              </span>
            </p>
          ) : (
            <p className="batch-fact">
              <IconInfo size={15} />
              <span>{t.t('ng-ui-batch-estimate-none')}</span>
            </p>
          )}
          {web ? null : (
            <p className="batch-fact" data-testid="batch-output">
              <IconFolder size={15} />
              <span>{outputText(t, batch.output)}</span>
            </p>
          )}
          {existing > 0 ? (
            <p className="batch-fact">
              <IconAlert size={15} />
              <span>{t.t('ng-ui-batch-existing', { n: existing })}</span>
            </p>
          ) : null}
          {batch.estimate?.large ? (
            <p className="batch-fact">
              <IconInfo size={15} />
              <span>{t.code('ng-batch-large', { count: String(batch.estimate.documents) })}</span>
            </p>
          ) : null}
          {leaves ? <PrivacyNote count={signable.length} /> : null}
          {overlay ? <BatchAutoPosition batch={batch} send={send} manualPlans={manualPlans} isDisabled={busy} /> : null}
        </div>
      ) : null}

      {running ? null : (
        <div className={`batch-actions${choice ? '' : ' is-single'}`}>
          {choice ? (
            <SignerChip isOpen={chip.open} onOpenChange={(open) => setChip({ open, sign: open ? chip.sign : false })} signMode={chip.sign} onSignWith={start} />
          ) : null}
          <AccessButton
            msg="ng-ui-batch-sign-all"
            variant="primary"
            size="lg"
            className="batch-sign"
            icon={<IconSignature size={18} />}
            aria-label={t.t('ng-ui-batch-sign-all-long', { n: signable.length })}
            onPress={signAll}
            isDisabled={overlay ? signable.length === 0 : !view.actions.start_batch}
          >
            <span className="btn-count" aria-hidden="true">
              {signable.length}
            </span>
          </AccessButton>
        </div>
      )}

      {starting ? <StartBatchDialog batch={batch} backend={starting} onClose={() => setStarting(null)} /> : null}
    </div>
  );
}

/**
 * Stand des gerade offenen Dokuments für seine Karte im Umschalter: Der Kern führt den Eintrag bis zum Zurücklegen
 * mit dem Stand von vor dem Öffnen (etwa „Bereit“, obwohl inzwischen von Hand platziert, oder „Bitte prüfen“ nach
 * bestätigter Warnung) – die Karte zeigt, was im Arbeitsbereich gilt.
 */
function liveItem(item: BatchItemView, doc: DocumentView): BatchItemView {
  const manual = !isAutoPlaced(doc);
  const page = { kind: 'manual', page: doc.placement.page_index } as const;
  const position: BatchItemView['position'] = doc.invisible
    ? { kind: 'invisible' }
    : doc.target.kind === 'qr'
      ? { kind: 'qr' }
      : doc.target.kind === 'field'
        ? item.position.kind === 'field'
          ? item.position
          : page
        : manual
          ? page
          : { kind: 'auto' };
  return { ...item, status: { state: manual ? 'positioned' : 'ready' }, position };
}

function BatchCard({ item, running, flow, current, reviewed = false, onOpen, onRemove, isDisabled }: { item: BatchItemView; running: boolean; flow: BatchFlowView | null; current: boolean; /** Warnung des offenen Dokuments schon bestätigt („Trotzdem signieren“): der Kern führt den Eintrag bis zum Zurücklegen noch als „Bitte prüfen“ */ reviewed?: boolean; onOpen: () => void; /** fehlt auf der Seite: verwaltet wird nur im Umschalter */ onRemove?: () => void; /** Entfernen gesperrt (Wechsel läuft) */ isDisabled?: boolean }) {
  const { t, bridge } = useApp();
  const statusId = useId();
  const s = item.status;
  const openable = (current || isOpenable(item)) && !running;
  const label = statusLabel(t, s);
  const detail = statusDetail(t, item, flow);
  const pages = item.page_count !== null ? t.t('ng-ui-shell-pages', { n: item.page_count }) : null;
  const size = item.size_bytes !== null ? formatSize(item.size_bytes, t.lang) : null;
  const meta = pages && size ? t.t('ng-ui-shell-doc-info', { pages, size }) : (pages ?? size ?? '');
  const icon =
    s.state === 'active' || s.state === 'analyzing' ? (
      <Spinner size={12} />
    ) : s.state === 'signed' ? (
      <IconCheckCircle size={13} />
    ) : s.state === 'rejected' || s.state === 'failed' || s.state === 'needs_review' ? (
      <IconAlert size={13} />
    ) : s.state === 'positioned' ? (
      <IconTarget size={13} />
    ) : undefined;
  const content = (
    <>
      <span className="batch-thumb" aria-hidden="true">
        {item.thumbnail ? <img src={bridge.thumbUrl(item.doc)} alt="" draggable={false} /> : null}
        {s.state === 'rejected' ? (
          <span className="batch-thumb-lock">
            <IconLock size={22} />
          </span>
        ) : null}
      </span>
      <span className="batch-card-name" title={item.name}>
        {item.name}
      </span>
      {meta ? <span className="batch-card-meta">{meta}</span> : null}
    </>
  );
  // Entfernen für jedes noch nicht signierte Dokument, solange kein Lauf aktiv ist
  const removable = !!onRemove && !running && s.state !== 'signed' && s.state !== 'active' && s.state !== 'queued';
  return (
    <li className={`batch-card is-${s.state}${current ? ' is-current' : ''}`} data-doc={item.doc}>
      {openable ? (
        <AriaButton
          className="batch-card-main"
          onPress={onOpen}
          aria-label={t.t(current ? 'ng-ui-stack-current' : 'ng-ui-batch-open', { name: item.name })}
          aria-current={current ? 'true' : undefined}
          aria-describedby={statusId}
          autoFocus={current}
        >
          {content}
        </AriaButton>
      ) : (
        <div className="batch-card-main">{content}</div>
      )}
      {/* Beschreibung des Kartenknopfs (Status + Detail), damit er beim Tabben nicht nur den Dateinamen nennt */}
      {openable ? (
        <span id={statusId} hidden>
          {detail ? `${label}, ${detail}` : label}
        </span>
      ) : null}
      {/* auch das offene Dokument zeigt seinen Stand (`liveItem`): wer dort platziert hat, soll es hier sehen */}
      {
        <span className="batch-card-status">
          <Badge tone={statusTone(s)} icon={icon}>
            {label}
          </Badge>
          {detail ? <span className="batch-card-detail">{detail}</span> : null}
          {/* der Alltagstext verweist auf „Technische Details“ (Nachtrag 19): Code und Ursache wie in der Fehlerkarte */}
          {s.state === 'failed' ? (
            <Details label={t.t('ng-ui-sc-details')} level={2}>
              <p className="mono-small">{s.code}</p>
              {s.params.detail ? <p className="mono-small pre-line">{s.params.detail}</p> : null}
            </Details>
          ) : null}
        </span>
      }
      {s.state === 'needs_review' && !running && !reviewed ? (
        <Button variant="secondary" size="sm" onPress={onOpen}>
          <IconAlert size={15} />
          {t.t('ng-ui-batch-review')}
        </Button>
      ) : null}
      {removable ? (
        <IconButton size="sm" className="batch-card-remove" label={t.t('ng-ui-batch-remove', { name: item.name })} onPress={onRemove} isDisabled={isDisabled}>
          <IconTrash size={15} />
        </IconButton>
      ) : null}
    </li>
  );
}
