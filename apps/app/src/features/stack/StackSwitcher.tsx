/**
 * Umschalter mit Vorschauen (ADR 0004 Nachtrag 32): alle Dokumente des Stapels als Karten mit erster Seite, Name
 * und Status. Klick bzw. Eingabe wechselt das Dokument, ←/→ (Pos1/Ende) wandern durch die Karten, Esc und ein Klick
 * daneben schließen. Die letzte Karte „Neu“ fügt PDFs hinzu (wie der Plus-Knopf); unten „Stapelübersicht“ und „Alle
 * signieren“ – beides führt in die Stapelübersicht, „Alle signieren“ startet dort wie deren Knopf (A1: ausdrückliche
 * Aktion; Ordnerwahl und Signiermittel fragt die Übersicht wie gewohnt).
 *
 * Signierte und abgelehnte Einträge lassen sich nicht öffnen (Kern) – ihre Karten zeigen nur den Status.
 */
import type { KeyboardEvent } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { useApp } from '../../app/context';
import type { BatchItemView } from '../../core/types';
import { Badge, Button } from '../../ui/controls';
import { DialogHeader, ModalShell } from '../../ui/Dialog';
import { IconLayers, IconPlus, IconSignature } from '../../ui/Icons';
import { isOpenable, statusLabel, statusTone } from '../batch/texts';
import type { StackInfo } from './stack';
import './stack.css';

export function StackSwitcher({ stack, onClose }: { stack: StackInfo; onClose: () => void }) {
  const { t, view, dispatch, browse, switchDoc, signAllFromStack } = useApp();
  const currentDoc = stack.items[stack.index]?.doc;

  // ←/→ zwischen den Karten (deaktivierte überspringt der Fokus), Pos1/Ende an die Ränder
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (dir === 0 && e.key !== 'Home' && e.key !== 'End') return;
    const cards = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('.stack-card:not([disabled])'));
    if (cards.length === 0) return;
    const at = cards.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? cards.length - 1 : Math.min(cards.length - 1, Math.max(0, (at < 0 ? 0 : at) + dir));
    e.preventDefault();
    cards[next]?.focus();
  };

  const add = () => {
    onClose();
    void browse('add');
  };
  const overview = () => {
    onClose();
    void dispatch({ type: 'back_to_batch' });
  };

  return (
    <ModalShell onClose={onClose} size="lg" className="stack-modal">
      <DialogHeader title={t.t('ng-ui-stack-title')} subtitle={t.t('ng-ui-stack-hint')} onClose={onClose} icon={<IconLayers size={20} />} />
      <ul className="stack-cards" onKeyDown={onKeyDown} data-testid="stack-cards">
        {stack.items.map((item) => (
          <li key={item.doc}>
            <StackCard item={item} current={item.doc === currentDoc} onOpen={() => (item.doc === currentDoc ? onClose() : void switchDoc(item.doc))} />
          </li>
        ))}
        <li>
          <AriaButton className="stack-card stack-card-new" aria-label={t.t('ng-ui-stack-new-long')} onPress={add} isDisabled={!view.actions.open_files} data-testid="stack-new">
            <span className="stack-card-page" aria-hidden="true">
              <IconPlus size={28} />
            </span>
            <span className="stack-card-name" aria-hidden="true">
              {t.t('ng-ui-stack-new')}
            </span>
          </AriaButton>
        </li>
      </ul>
      <div className="dialog-actions stack-actions">
        <Button variant="ghost" onPress={overview}>
          {t.t('ng-ui-stack-overview')}
        </Button>
        <Button variant="primary" onPress={signAllFromStack}>
          <IconSignature size={17} />
          {t.t('ng-ui-batch-sign-all')}
        </Button>
      </div>
    </ModalShell>
  );
}

function StackCard({ item, current, onOpen }: { item: BatchItemView; current: boolean; onOpen: () => void }) {
  const { t, bridge } = useApp();
  const status = statusLabel(t, item.status);
  const enabled = current || isOpenable(item);
  const label = current ? t.t('ng-ui-stack-current', { name: item.name }) : enabled ? t.t('ng-ui-stack-open', { name: item.name }) : t.t('ng-ui-stack-unavailable', { name: item.name, status });
  return (
    <AriaButton className={`stack-card${current ? ' is-current' : ''}`} aria-label={label} aria-current={current ? 'true' : undefined} onPress={onOpen} isDisabled={!enabled} autoFocus={current} data-doc={item.doc}>
      <span className="stack-card-page" aria-hidden="true">
        {item.thumbnail ? <img src={bridge.thumbUrl(item.doc)} alt="" draggable={false} /> : null}
      </span>
      <span className="stack-card-name" aria-hidden="true" title={item.name}>
        {item.name}
      </span>
      {/* das offene Dokument braucht keinen Status – es ist markiert */}
      {current ? null : (
        <span className="stack-card-status" aria-hidden="true">
          <Badge tone={statusTone(item.status)}>{status}</Badge>
        </span>
      )}
    </AriaButton>
  );
}
