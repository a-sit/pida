/**
 * Dokumente im Stapel wechseln (ADR 0004 Nachtrag 32): Lage des offenen Dokuments im Stapel und seine Nachbarn.
 * Ein Wechsel ist für den Kern „Zurück zum Stapel“ (die Platzierung bleibt als Plan des Eintrags) und danach
 * „Eintrag öffnen“ – beides in dieser Reihenfolge, siehe `switchDoc` der Shell.
 */
import type { BatchItemView, DocId, ViewState } from '../../core/types';
import { isOpenable } from '../batch/texts';

export interface StackInfo {
  items: BatchItemView[];
  /** Stelle des offenen Dokuments (ab 0) */
  index: number;
  /** nächstes davor bzw. danach, das sich öffnen lässt (signierte und abgelehnte überspringt der Wechsel) */
  prev: DocId | null;
  next: DocId | null;
}

/**
 * Ein Dokument des Stapels ist offen (in Bearbeitung bzw. mit Analysewarnung) – auch wenn es das einzige ist: Der
 * Umschalter bleibt offen, wenn Entfernen den Stapel auf ein Dokument verkleinert.
 */
export function stackDocOpen(view: ViewState): boolean {
  const doc = view.document;
  const batch = view.batch;
  if (!doc || !batch || batch.open_item !== doc.doc.id) return false;
  return doc.phase === 'editing' || doc.phase === 'warning';
}

/**
 * Stapel des offenen Dokuments – nur für ein aus der Übersicht geöffnetes Dokument (`batch.open_item`) in
 * Bearbeitung bzw. mit Analysewarnung und ab zwei Einträgen; sonst `null`.
 */
export function stackInfo(view: ViewState): StackInfo | null {
  const doc = view.document;
  const batch = view.batch;
  if (!doc || !batch || !stackDocOpen(view) || batch.items.length < 2) return null;
  const index = batch.items.findIndex((i) => i.doc === doc.doc.id);
  if (index < 0) return null;
  const before = batch.items.slice(0, index).reverse().find(isOpenable);
  const after = batch.items.slice(index + 1).find(isOpenable);
  return { items: batch.items, index, prev: before ? before.doc : null, next: after ? after.doc : null };
}
