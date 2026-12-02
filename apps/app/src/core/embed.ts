/**
 * Web-Variante, Übergabe aus einer fremden Seite (`pida.js`, Prototyp): Öffnet eine Seite PIDA Web mit `?embed=1` in
 * einem eigenen Fenster, meldet sich PIDA beim öffnenden Fenster (`ready`), nimmt genau eine Übergabe an (`open`:
 * PDFs und ein Nachrichtenkanal) und schickt jedes fertige Dokument über den Kanal zurück. Die Dokumente bleiben im
 * Browser. Die Herkunft der Seite steht in der Oberfläche (`CallerBanner`).
 *
 * Nachrichten: siehe `apps/web/sdk/pida.js`.
 */
import type { ViewState } from './types';

/** Übergabe einer fremden Seite. */
export interface Caller {
  /** Herkunft der Seite (`https://beispiel.at`) */
  origin: string;
  /** Anzahl der übergebenen Dokumente */
  count: number;
  /** davon schon zurückgegeben */
  returned: number;
}

export interface EmbedHost {
  /** Datei in das Dateisystem des Kerns legen → Pfad */
  putFile(name: string, bytes: Uint8Array): string;
  /** Ergebnis lesen */
  readFile(path: string): Uint8Array<ArrayBuffer>;
  /** Dokumente öffnen (wie „PDF hinzufügen“) */
  open(paths: string[]): void;
  /** Kernversion für `ready` */
  version: string;
}

interface OpenMessage {
  pida: 1;
  type: 'open';
  files: Array<{ name: string; bytes: ArrayBuffer }>;
}

function isOpen(data: unknown): data is OpenMessage {
  const d = data as Partial<OpenMessage> | null;
  return !!d && d.pida === 1 && d.type === 'open' && Array.isArray(d.files) && d.files.every((f) => typeof f?.name === 'string' && f.bytes instanceof ArrayBuffer);
}

function baseName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? 'dokument.pdf';
}

let caller: Caller | null = null;
const listeners = new Set<() => void>();

/** Übergabe der fremden Seite (`null` = PIDA wurde normal geöffnet). */
export function embedCaller(): Caller | null {
  return caller;
}

/** Für `useSyncExternalStore`. */
export function subscribeCaller(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function setCaller(next: Caller | null): void {
  caller = next;
  for (const cb of listeners) cb();
}

/** PIDA wurde von einer Seite über `pida.js` geöffnet. */
export function embedRequested(win: Window = window): boolean {
  return !!win.opener && new URLSearchParams(win.location.search).has('embed');
}

/**
 * Übergabe annehmen. Liefert die Funktion, die jeden neuen Stand des Kerns bekommt (fertige Dokumente gehen dann an
 * die Seite zurück), bzw. `null`, wenn PIDA nicht über `pida.js` geöffnet wurde.
 */
export function connectEmbed(host: EmbedHost, win: Window = window): ((view: ViewState) => void) | null {
  if (!embedRequested(win)) return null;
  const opener = win.opener as Window;
  let port: MessagePort | null = null;
  /** Eingabepfad je übergebenem Dokument (Reihenfolge der Übergabe) */
  let inputs: string[] = [];
  const sent = new Set<number>();

  const onMessage = (e: MessageEvent) => {
    // genau eine Übergabe, nur vom öffnenden Fenster; dessen Herkunft zeigt die Oberfläche an
    if (port || e.source !== opener || !isOpen(e.data) || !e.ports[0]) return;
    port = e.ports[0];
    win.removeEventListener('message', onMessage);
    inputs = e.data.files.map((f) => host.putFile(baseName(f.name), new Uint8Array(f.bytes)));
    setCaller({ origin: e.origin, count: inputs.length, returned: 0 });
    host.open(inputs);
  };
  win.addEventListener('message', onMessage);
  // `ready` enthält nichts Vertrauliches; die Herkunft der Seite ist hier noch nicht bekannt
  opener.postMessage({ pida: 1, type: 'ready', version: host.version }, '*');

  /** Dokumentkennung des Kerns je übergebenem Dokument, sobald der Stapel sie zeigt */
  const docOf = new Map<number, number>();
  /** zuletzt geöffnetes Dokument: Die Ergebnisseite nennt ihr Dokument nicht mehr */
  let lastDoc: number | null = null;
  let lastName: string | null = null;
  const sendSigned = (index: number, path: string) => {
    sent.add(index);
    const bytes = host.readFile(path).slice().buffer;
    port?.postMessage({ type: 'document', index, name: baseName(path), status: 'signed', bytes }, [bytes]);
  };
  const indexOfDoc = (doc: number | null): number => {
    for (const [index, id] of docOf) if (id === doc) return index;
    return -1;
  };

  return (view) => {
    if (!port) return;
    const items = view.batch?.items ?? [];
    // Zuordnung über die Reihenfolge der Übergabe (gleichnamige Dateien bleiben so auseinander)
    for (let i = 0; i < inputs.length; i++) {
      if (docOf.has(i)) continue;
      const taken = new Set(docOf.values());
      const item = items.find((it) => !taken.has(it.doc) && it.name === baseName(inputs[i] ?? ''));
      if (item) docOf.set(i, item.doc);
    }
    if (view.document) {
      lastDoc = view.document.doc.id;
      lastName = view.document.doc.name;
    }
    // einzelnes Dokument: Das Ergebnis steht auf der Seite „Signiert“, in `done` kommt es erst beim Weitergehen
    if (view.step.step === 'output' && view.step.result.path && !view.step.result.save_pending) {
      // ohne Stapelübersicht kennt die Übergabe die Kennung nicht: dann über den Namen
      const known = inputs.length === 1 ? 0 : indexOfDoc(lastDoc);
      const index = known >= 0 ? known : inputs.findIndex((input, i) => !sent.has(i) && baseName(input) === lastName);
      if (index >= 0 && !sent.has(index)) sendSigned(index, view.step.result.path);
    }
    // Stapel: signierte Einträge gehen sofort zurück; aus dem Stapel entfernte gelten als abgebrochen
    if (view.batch) {
      for (const [index, doc] of docOf) {
        if (sent.has(index)) continue;
        const item = items.find((it) => it.doc === doc);
        if (item?.status.state === 'signed') {
          sendSigned(index, item.status.path);
        } else if (!item && !view.done.some((d) => d.id === doc)) {
          sent.add(index);
          port.postMessage({ type: 'document', index, name: baseName(inputs[index] ?? ''), status: 'cancelled' });
        }
      }
    }
    for (const item of view.done) {
      const index = inputs.indexOf(item.input);
      if (index < 0 || sent.has(index)) continue;
      if (item.result.kind === 'signed') {
        sendSigned(index, item.result.output.path);
      } else {
        sent.add(index);
        port.postMessage({ type: 'document', index, name: item.name, status: item.result.kind });
      }
    }
    if (caller && caller.returned !== sent.size) setCaller({ ...caller, returned: sent.size });
    if (sent.size === inputs.length && inputs.length > 0) {
      port.postMessage({ type: 'done' });
      port = null;
    }
  };
}
