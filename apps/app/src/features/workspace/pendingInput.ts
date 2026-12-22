/**
 * Eingetippte, noch nicht übernommene Werte des Arbeitsbereichs (Seite und Millimeter der Signaturposition): Vor dem
 * Signieren werden sie übernommen, sonst landete die Signatur unbemerkt an der alten Stelle.
 */
let pending: (() => Promise<boolean>) | null = null;

/** Offene Eingabe anmelden; liefert die Abmeldung. */
export function registerPendingInput(apply: () => Promise<boolean>): () => void {
  pending = apply;
  return () => {
    if (pending === apply) pending = null;
  };
}

/** Offene Eingabe übernehmen, dann `go`; ohne offene Eingabe sofort, bei ungültigen Werten gar nicht. */
export function afterPendingInput(go: () => void): void {
  if (!pending) return go();
  void pending().then((ok) => {
    if (ok) go();
  });
}
