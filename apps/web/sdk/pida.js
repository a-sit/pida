/**
 * pida.js – PDFs aus einer fremden Webseite mit PIDA Web signieren.
 * EXPERIMENTELL: Die Schnittstelle kann sich noch ändern.
 *
 *   import { sign } from 'https://pdf.a-sit.at/pida.js';
 *   const { documents, completed } = await sign(files, { locale: 'de' });   // in einem Klick-Handler aufrufen
 *
 * Ablauf: `sign` öffnet PIDA Web in einem eigenen Fenster (Adresszeile zeigt PIDA), übergibt die PDFs über einen
 * Nachrichtenkanal und bekommt die signierten PDFs auf demselben Weg zurück. Diese Übergabe
 * läuft nur im Browser. Beim Signieren mit ID Austria überträgt PIDA das Dokument verschlüsselt über seinen Server an
 * A-Trust; der Server speichert es nicht.
 *
 * Nachrichten (alle mit `pida: 1`):
 *   PIDA → Seite  (window)  { type: 'ready', version }
 *   Seite → PIDA  (window)  { type: 'open', files: [{ name, bytes }] }  + MessagePort
 *   PIDA → Seite  (Port)    { type: 'document', index, name, status, bytes? }   status: signed | failed | cancelled
 *   PIDA → Seite  (Port)    { type: 'done', keepOpen }   keepOpen: Fenster enthält noch eigene Dokumente
 */

/** Adresse von PIDA Web: dort, wo dieses Modul liegt. */
const PIDA_URL = new URL('./', import.meta.url);

/**
 * @typedef {{ name: string, status: 'signed' | 'failed' | 'cancelled' | 'pending', file: File | null }} PidaDocument
 * @typedef {{ documents: PidaDocument[], completed: boolean }} PidaResult
 * @typedef {{ locale?: 'de' | 'en', signal?: AbortSignal, onDocument?: (doc: PidaDocument, index: number) => void, keepOpen?: boolean, url?: string | URL }} PidaOptions
 */

async function toEntry(input, index) {
  if (input instanceof Blob) {
    return { name: input.name || `dokument-${index + 1}.pdf`, bytes: await input.arrayBuffer() };
  }
  const data = input.data ?? input;
  const name = input.name || `dokument-${index + 1}.pdf`;
  if (data instanceof ArrayBuffer) return { name, bytes: data.slice(0) };
  if (ArrayBuffer.isView(data)) return { name, bytes: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
  throw new TypeError('pida.sign: PDF als File, Blob, ArrayBuffer oder { name, data } übergeben');
}

/** Fenster in der Mitte des Bildschirms, auf dem die Seite gerade liegt; nie größer als dessen nutzbare Fläche. */
function centered(width, height) {
  const s = window.screen;
  const w = Math.min(width, s.availWidth);
  const h = Math.min(height, s.availHeight);
  const left = Math.round((s.availLeft ?? 0) + (s.availWidth - w) / 2);
  const top = Math.round((s.availTop ?? 0) + (s.availHeight - h) / 2);
  return `popup,width=${w},height=${h},left=${left},top=${top}`;
}

/**
 * PDFs in PIDA Web signieren. Muss in einer Benutzeraktion (Klick) aufgerufen werden, sonst blockiert der Browser
 * das Fenster.
 *
 * @param {File | Blob | ArrayBuffer | Uint8Array | { name: string, data: ArrayBuffer | Uint8Array } | Array<any>} input
 * @param {PidaOptions} [options]
 * @returns {Promise<PidaResult>} `completed` ist `false`, wenn das Fenster vorher geschlossen oder neu geladen wurde
 */
export function sign(input, options = {}) {
  const inputs = Array.isArray(input) ? input : [input];
  if (inputs.length === 0) return Promise.reject(new TypeError('pida.sign: kein Dokument'));
  const target = new URL(options.url ?? PIDA_URL);
  target.searchParams.set('embed', '1');
  if (options.locale === 'de' || options.locale === 'en') target.searchParams.set('lang', options.locale);
  // sofort öffnen (noch in der Benutzeraktion); die Dateien werden erst danach gelesen
  const win = window.open(target, '_blank', centered(1280, 900));
  if (!win) return Promise.reject(new Error('pida.sign: Fenster wurde blockiert (nur in einem Klick aufrufen)'));

  return new Promise((resolve, reject) => {
    /** @type {PidaDocument[]} */
    let documents = [];
    let port = null;
    let settled = false;
    const finish = (completed, error, keepOpen = false) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onReady);
      clearInterval(watch);
      options.signal?.removeEventListener('abort', onAbort);
      port?.close();
      if ((completed && !options.keepOpen && !keepOpen) || error) win.close();
      if (error) reject(error);
      else resolve({ documents, completed });
    };
    const onAbort = () => finish(false, options.signal.reason ?? new DOMException('Aborted', 'AbortError'));
    // Fenster geschlossen, bevor alles fertig war: was schon zurückkam, bleibt gültig
    const watch = setInterval(() => {
      if (win.closed) finish(false);
    }, 400);

    const entries = Promise.all(inputs.map(toEntry));
    entries.catch((e) => finish(false, e));

    const onReady = async (e) => {
      if (e.source !== win || e.origin !== target.origin || e.data?.pida !== 1 || e.data.type !== 'ready') return;
      // neu geladen: Die Übergabe ist weg. Was schon zurückkam, bleibt gültig (wie beim Schließen des Fensters)
      if (port) return finish(false);
      const channel = new MessageChannel();
      port = channel.port1;
      let files;
      try {
        files = await entries;
      } catch {
        return;
      }
      documents = files.map((f) => ({ name: f.name, status: 'pending', file: null }));
      port.onmessage = ({ data }) => {
        if (data?.type === 'document' && documents[data.index]) {
          const file = data.bytes ? new File([data.bytes], data.name, { type: 'application/pdf' }) : null;
          documents[data.index] = { name: data.name, status: data.status, file };
          options.onDocument?.(documents[data.index], data.index);
        } else if (data?.type === 'done') {
          // PIDA enthält auch eigene Dokumente des Benutzers: Fenster offen lassen
          finish(true, undefined, data.keepOpen === true);
        }
      };
      win.postMessage({ pida: 1, type: 'open', files }, target.origin, [channel.port2, ...files.map((f) => f.bytes)]);
    };
    window.addEventListener('message', onReady);
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort);
  });
}

export default { sign };
