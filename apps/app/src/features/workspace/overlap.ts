/**
 * Überdeckungswarnung ignorieren bzw. abschalten (ADR 0004 Nachtrag 35) – die eine Stelle, an der die Oberfläche
 * entscheidet, ob vor überdecktem **Inhalt** gewarnt wird. Inspektor, Sticker, Prüfung vor dem Signieren und die
 * Ansage reichen das Ergebnis an `overlapState` bzw. `announceText` (placement.ts) weiter.
 *
 * Nicht gewarnt wird, wenn
 * - die Einstellung „Vor überdecktem Inhalt warnen“ aus ist (`signature.warn_overlap`; der Kern meldet sie am
 *   Dokument: `DocumentView::warn_overlap`), oder
 * - die Nutzerin für dieses Dokument „Ignorieren“ gewählt hat (Menge im Shell-Kontext, bis das Dokument geschlossen
 *   wird; reiner Zustand der Oberfläche).
 */
import { useApp } from '../../app/context';
import type { DocumentView } from '../../core/types';
import type { OverlapOptions } from './placement';

export function useOverlapOptions(doc: DocumentView): OverlapOptions {
  const { overlapIgnored } = useApp();
  // ältere Kerne ohne das Feld: warnen
  return { warnContent: doc.warn_overlap !== false && !overlapIgnored.has(doc.doc.id) };
}
