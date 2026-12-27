import { describe, expect, it, vi } from 'vitest';
import { connectEmbed, currentIsHandedOver, embedCaller, MAP_WINDOW_MS, type EmbedHost } from './embed';
import type { ViewState } from './types';

/** Fenster von PIDA, geöffnet von einer fremden Seite (`opener`). */
function fakeWindow(search: string, opener: unknown) {
  const target = new EventTarget();
  return Object.assign(target, { opener, location: { search } }) as unknown as Window & EventTarget;
}

function host(): EmbedHost & { opened: string[][] } {
  const opened: string[][] = [];
  return {
    opened,
    putFile: (name) => `/pida/in/${name}`,
    readFile: (path) => new TextEncoder().encode(`signiert:${path}`) as Uint8Array<ArrayBuffer>,
    open: (paths) => void opened.push(paths),
    version: '0.0.0',
  };
}

const base = { document: null, step: { step: 'open' } };
const done = (items: Array<{ input: string; result: unknown }>) => ({ ...base, done: items.map((i, n) => ({ id: n, name: i.input.split('/').pop(), ...i })) }) as unknown as ViewState;

/** Übergabe von `names` annehmen lassen; liefert die Stand-Funktion und die Nachrichten an die Seite. */
function handover(names: string[]) {
  const opener = { postMessage: vi.fn() };
  const win = fakeWindow('?embed=1', opener);
  const onView = connectEmbed({ ...host(), putFile: (name) => `/pida/in/${Math.random()}/${name}` }, win);
  const channel = new MessageChannel();
  const received: Array<Record<string, unknown>> = [];
  channel.port1.onmessage = (e) => received.push(e.data);
  const e = new Event('message') as Event & Record<string, unknown>;
  Object.assign(e, { source: opener, origin: 'https://fach.example', data: { pida: 1, type: 'open', files: names.map((name) => ({ name, bytes: new ArrayBuffer(1) })) }, ports: [channel.port2] });
  win.dispatchEvent(e);
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { onView: onView as (view: ViewState) => void, received, settle, close: () => channel.port1.close() };
}
const batch = (items: Array<{ doc: number; name: string; status: unknown }>, extra: object = {}) =>
  ({ done: [], document: null, step: { step: 'batch' }, batch: { items }, ...extra }) as unknown as ViewState;

describe('Übergabe aus einer fremden Seite: Stapel', () => {
  it('gleichnamige Dateien kommen in der Reihenfolge der Übergabe zurück, ein entferntes Dokument gilt als abgebrochen', async () => {
    const h = handover(['Vertrag.pdf', 'Vertrag.pdf', 'Anhang.pdf']);
    const ready = { state: 'ready' };
    h.onView(batch([{ doc: 7, name: 'Vertrag.pdf', status: ready }, { doc: 8, name: 'Vertrag.pdf', status: ready }, { doc: 9, name: 'Anhang.pdf', status: ready }]));
    // zweites „Vertrag.pdf“ signiert, „Anhang.pdf“ aus dem Stapel entfernt
    h.onView(batch([{ doc: 7, name: 'Vertrag.pdf', status: ready }, { doc: 8, name: 'Vertrag.pdf', status: { state: 'signed', path: '/pida/out/Vertrag_signiert-2.pdf' } }]));
    // das offene erste Dokument einzeln signiert (Seite „Signiert“)
    h.onView(batch([{ doc: 7, name: 'Vertrag.pdf', status: ready }], { document: { doc: { id: 7, name: 'Vertrag.pdf' } }, step: { step: 'position' } }));
    h.onView(batch([{ doc: 7, name: 'Vertrag.pdf', status: ready }], { step: { step: 'output', result: { path: '/pida/out/Vertrag_signiert.pdf', save_pending: false } } }));
    await h.settle();
    expect(h.received.map((m) => [m.type, m.index, m.name, m.status])).toEqual([
      ['document', 1, 'Vertrag_signiert-2.pdf', 'signed'],
      ['document', 2, 'Anhang.pdf', 'cancelled'],
      ['document', 0, 'Vertrag_signiert.pdf', 'signed'],
      ['done', undefined, undefined, undefined],
    ]);
    h.close();
  });
});

describe('Übergabe aus einer fremden Seite: eigene Dokumente des Benutzers', () => {
  const out = (path: string) => ({ done: [], batch: null, document: null, step: { step: 'output', result: { path, save_pending: false } } }) as unknown as ViewState;
  const open = (id: number, name: string) => ({ done: [], batch: null, document: { doc: { id, name } }, step: { step: 'position' } }) as unknown as ViewState;

  it('ein danach selbst geöffnetes Dokument geht nicht an die Seite', async () => {
    const h = handover(['Vertrag.pdf', 'Anhang.pdf']);
    h.onView(batch([{ doc: 5, name: 'Vertrag.pdf', status: { state: 'ready' } }, { doc: 6, name: 'Anhang.pdf', status: { state: 'ready' } }]));
    h.onView(open(9, 'Privat.pdf'));
    h.onView(out('/pida/out/Privat_signiert.pdf'));
    await h.settle();
    expect(h.received).toEqual([]);
    h.close();
  });

  it('neben eigenen Dokumenten bleibt das Fenster am Ende offen; nur Übergebenes geht statt in den Download zurück', async () => {
    const h = handover(['Vertrag.pdf']);
    h.onView(open(5, 'Vertrag.pdf'));
    expect(currentIsHandedOver()).toBe(true);
    h.onView(open(9, 'Privat.pdf'));
    expect(currentIsHandedOver()).toBe(false);
    h.onView(open(5, 'Vertrag.pdf'));
    h.onView(out('/pida/out/Vertrag_signiert.pdf'));
    await h.settle();
    expect(h.received.at(-1)).toEqual({ type: 'done', keepOpen: true });
    h.close();
  });

  it('ein großes Dokument, das länger lädt als die Frist, wird trotzdem zugeordnet', async () => {
    vi.useFakeTimers();
    try {
      const h = handover(['Gross.pdf']);
      h.onView({ done: [], document: null, batch: null, step: { step: 'loading' } } as unknown as ViewState);
      vi.advanceTimersByTime(MAP_WINDOW_MS + 1);
      h.onView(open(3, 'Gross.pdf'));
      h.onView(out('/pida/out/Gross_signiert.pdf'));
      vi.useRealTimers();
      await h.settle();
      expect(h.received.map((m) => [m.type, m.index, m.name])).toEqual([['document', 0, 'Gross_signiert.pdf'], ['done', undefined, undefined]]);
      h.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('erscheint die Übergabe nicht, tritt auch ein gleichnamiges eigenes Dokument nicht an ihre Stelle', async () => {
    vi.useFakeTimers();
    try {
      const h = handover(['Vertrag.pdf']);
      h.onView({ done: [], document: null, batch: null, step: { step: 'open' } } as unknown as ViewState);
      vi.advanceTimersByTime(MAP_WINDOW_MS + 1);
      h.onView(open(5, 'Vertrag.pdf'));
      h.onView(out('/pida/out/Vertrag_signiert.pdf'));
      vi.useRealTimers();
      await h.settle();
      expect(h.received).toEqual([]);
      h.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Übergabe aus einer fremden Seite (pida.js)', () => {
  it('ohne öffnendes Fenster oder ohne ?embed bleibt PIDA für sich', () => {
    expect(connectEmbed(host(), fakeWindow('?embed=1', null))).toBeNull();
    expect(connectEmbed(host(), fakeWindow('', { postMessage: vi.fn() }))).toBeNull();
  });

  it('meldet sich, nimmt genau eine Übergabe des öffnenden Fensters an und gibt fertige Dokumente zurück', async () => {
    const opener = { postMessage: vi.fn() };
    const win = fakeWindow('?embed=1', opener);
    const h = host();
    const onView = connectEmbed(h, win);
    expect(onView).not.toBeNull();
    expect(opener.postMessage).toHaveBeenCalledWith({ pida: 1, type: 'ready', version: '0.0.0' }, '*');

    const channel = new MessageChannel();
    const received: Array<Record<string, unknown>> = [];
    channel.port1.onmessage = (e) => received.push(e.data);
    const files = [
      { name: 'Vertrag.pdf', bytes: new ArrayBuffer(4) },
      { name: '../Anhang.pdf', bytes: new ArrayBuffer(4) },
    ];
    const message = (source: unknown, ports: MessagePort[]) => {
      const e = new Event('message') as Event & Record<string, unknown>;
      Object.assign(e, { source, origin: 'https://fach.example', data: { pida: 1, type: 'open', files }, ports });
      win.dispatchEvent(e);
    };
    // fremdes Fenster: keine Wirkung
    message({}, [channel.port2]);
    expect(h.opened).toEqual([]);
    message(opener, [channel.port2]);
    expect(h.opened).toEqual([['/pida/in/Vertrag.pdf', '/pida/in/Anhang.pdf']]);
    expect(embedCaller()).toEqual({ origin: 'https://fach.example', count: 2, returned: 0 });
    // zweite Übergabe: wird nicht mehr angenommen
    message(opener, [new MessageChannel().port2]);
    expect(h.opened).toHaveLength(1);

    // Ergebnisseite eines einzelnen Dokuments: geht sofort zurück, später in `done` nicht noch einmal
    onView?.(batch([{ doc: 1, name: 'Vertrag.pdf', status: { state: 'ready' } }, { doc: 2, name: 'Anhang.pdf', status: { state: 'ready' } }], { document: { doc: { id: 2, name: 'Anhang.pdf' } }, step: { step: 'position' } }));
    onView?.({ done: [], document: null, step: { step: 'output', result: { path: '/pida/out/Anhang_signiert.pdf', save_pending: false } } } as unknown as ViewState);
    expect(embedCaller()?.returned).toBe(1);
    onView?.(done([{ input: '/pida/in/Anhang.pdf', result: { kind: 'signed', output: { path: '/pida/out/Anhang_signiert.pdf', len: 1, sha256: '' } } }]));
    onView?.(done([
      { input: '/pida/in/Anhang.pdf', result: { kind: 'signed', output: { path: '/pida/out/Anhang_signiert.pdf', len: 1, sha256: '' } } },
      { input: '/pida/in/Vertrag.pdf', result: { kind: 'cancelled' } },
    ]));
    await new Promise((r) => setTimeout(r, 20));
    expect(received.map((m) => [m.type, m.index, m.name, m.status])).toEqual([
      ['document', 1, 'Anhang_signiert.pdf', 'signed'],
      ['document', 0, 'Vertrag.pdf', 'cancelled'],
      ['done', undefined, undefined, undefined],
    ]);
    expect(new TextDecoder().decode(received[0]?.bytes as ArrayBuffer)).toBe('signiert:/pida/out/Anhang_signiert.pdf');
    expect(embedCaller()?.returned).toBe(2);
    channel.port1.close();
  });
});
