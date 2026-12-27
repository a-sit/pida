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

let handedOver: () => boolean = () => false;

/** Gehört das zuletzt geöffnete Dokument der fremden Seite? Dann geht das Ergebnis dorthin statt in den Download. */
export function currentIsHandedOver(): boolean {
  return handedOver();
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
/** So lange nach der Übergabe gelten neu erscheinende Dokumente als die übergebenen. */
export const MAP_WINDOW_MS = 3000;

export function connectEmbed(host: EmbedHost, win: Window = window): ((view: ViewState) => void) | null {
  if (!embedRequested(win)) return null;
  const opener = win.opener as Window;
  let port: MessagePort | null = null;
  /** Eingabepfad je übergebenem Dokument (Reihenfolge der Übergabe) */
  let inputs: string[] = [];
  const sent = new Set<number>();
  /** Zuordnung abgeschlossen: Was der Benutzer danach selbst öffnet, geht nie an die Seite */
  let mapped = false;
  /** Frist abgelaufen; solange der Kern noch lädt (großes Dokument), bleibt die Zuordnung offen */
  let expired = false;
  let loading = false;
  const closeMapping = () => {
    expired = true;
    if (!loading) mapped = true;
  };

  const onMessage = (e: MessageEvent) => {
    // genau eine Übergabe, nur vom öffnenden Fenster; dessen Herkunft zeigt die Oberfläche an
    if (port || e.source !== opener || !isOpen(e.data) || !e.ports[0]) return;
    port = e.ports[0];
    win.removeEventListener('message', onMessage);
    inputs = e.data.files.map((f) => host.putFile(baseName(f.name), new Uint8Array(f.bytes)));
    setCaller({ origin: e.origin, count: inputs.length, returned: 0 });
    host.open(inputs);
    // Die übergebenen Dokumente erscheinen sofort. Bleibt eines aus (z. B. nicht lesbar), darf ein später vom
    // Benutzer geöffnetes Dokument nicht an seine Stelle treten.
    setTimeout(closeMapping, MAP_WINDOW_MS);
  };
  win.addEventListener('message', onMessage);
  // `ready` enthält nichts Vertrauliches; die Herkunft der Seite ist hier noch nicht bekannt
  opener.postMessage({ pida: 1, type: 'ready', version: host.version }, '*');

  /** Dokumentkennung des Kerns je übergebenem Dokument (nur sicher zugeordnete) */
  const docOf = new Map<number, number>();
  /** Kennungen, die es vor der Übergabe schon gab: gehören dem Benutzer, nie der Seite */
  const before = new Set<number>();
  /** zuletzt geöffnetes Dokument: Die Ergebnisseite nennt ihr Dokument nicht mehr */
  let lastDoc: number | null = null;
  const sendSigned = (index: number, path: string) => {
    sent.add(index);
    const bytes = host.readFile(path).slice().buffer;
    port?.postMessage({ type: 'document', index, name: baseName(path), status: 'signed', bytes }, [bytes]);
  };
  const indexOfDoc = (doc: number | null): number => {
    for (const [index, id] of docOf) if (id === doc) return index;
    return -1;
  };
  handedOver = () => indexOfDoc(lastDoc) >= 0;
  /** Hat der Benutzer auch eigene Dokumente geöffnet? Dann darf die Seite das Fenster am Ende nicht schließen. */
  let own = false;

  return (view) => {
    const items = view.batch?.items ?? [];
    const current = view.document?.doc ?? null;
    if (!port) {
      if (inputs.length === 0) {
        for (const it of items) before.add(it.doc);
        if (current) before.add(current.id);
      }
      return;
    }
    // Zuordnung genau einmal, mit dem ersten Stand nach der Übergabe, der neue Dokumente zeigt: in der Reihenfolge
    // der Übergabe und nur bei gleichem Namen. Zurück geht ausschließlich, was hier zugeordnet wurde.
    if (!mapped) {
      const fresh = items.filter((it) => !before.has(it.doc)).map((it) => ({ id: it.doc, name: it.name }));
      if (fresh.length === 0 && current && !before.has(current.id)) fresh.push({ id: current.id, name: current.name });
      if (fresh.length > 0) {
        mapped = true;
        let next = 0;
        inputs.forEach((input, i) => {
          const at = fresh.findIndex((f, n) => n >= next && f.name === baseName(input));
          if (at < 0) return;
          docOf.set(i, (fresh[at] as { id: number }).id);
          next = at + 1;
        });
      }
    }
    loading = view.step.step === 'loading';
    if (expired && !loading) mapped = true;
    if (current) lastDoc = current.id;
    if (mapped) {
      const handed = new Set(docOf.values());
      own ||= items.some((it) => !handed.has(it.doc)) || (!!current && !handed.has(current.id));
    }
    // einzelnes Dokument: Das Ergebnis steht auf der Seite „Signiert“, in `done` kommt es erst beim Weitergehen
    if (view.step.step === 'output' && view.step.result.path && !view.step.result.save_pending) {
      const index = indexOfDoc(lastDoc);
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
      port.postMessage({ type: 'done', keepOpen: own });
      port = null;
    }
  };
}
