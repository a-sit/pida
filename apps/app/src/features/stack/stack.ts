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
 * Stapel des offenen Dokuments – nur für ein aus der Übersicht geöffnetes Dokument (`batch.open_item`) in
 * Bearbeitung bzw. mit Analysewarnung und ab zwei Einträgen; sonst `null`.
 */
export function stackInfo(view: ViewState): StackInfo | null {
  const doc = view.document;
  const batch = view.batch;
  if (!doc || !batch || batch.open_item !== doc.doc.id || batch.items.length < 2) return null;
  if (doc.phase !== 'editing' && doc.phase !== 'warning') return null;
  const index = batch.items.findIndex((i) => i.doc === doc.doc.id);
  if (index < 0) return null;
  const before = batch.items.slice(0, index).reverse().find(isOpenable);
  const after = batch.items.slice(index + 1).find(isOpenable);
  return { items: batch.items, index, prev: before ? before.doc : null, next: after ? after.doc : null };
}
