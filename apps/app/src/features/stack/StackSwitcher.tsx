/**
 * Umschalter über dem Arbeitsbereich (ADR 0004 Nachtrag 32 und 33): die Kartenansicht des Stapels (`BatchView`,
 * Lage `overlay`) als Dialog – Dokument wechseln, hinzufügen, entfernen, automatische Positionierung und „Alle
 * signieren“. Esc und ein Klick daneben schließen.
 */
import type { BatchView as BatchViewData } from '../../core/types';
import { ModalShell } from '../../ui/Dialog';
import { BatchView } from '../batch/BatchView';
import './stack.css';

export function StackSwitcher({ batch, onClose }: { batch: BatchViewData; onClose: () => void }) {
  return (
    <ModalShell onClose={onClose} size="lg" className="stack-modal">
      <BatchView batch={batch} mode="overlay" onClose={onClose} />
    </ModalShell>
  );
}
