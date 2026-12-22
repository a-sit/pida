/**
 * Stapel im Arbeitsbereich (ADR 0004 Nachtrag 32): runder Plus-Knopf „PDF hinzufügen“ (Klick, Ablegen, Mobil) statt
 * „+ PDF“ in der Kopfzeile und der Kachel in der Miniaturleiste; Zähler mit Pfeilen in der Kopfzeile; Umschalter mit
 * Vorschauen (Tastatur, axe, „Neu“, „Stapelübersicht“, „Alle signieren“); dazu Palette („PDF hinzufügen“, „Zum
 * Stapel“/„Zurück zum Stapel“, „Dokument wechseln“) und ⌘/Strg+B samt Kürzelübersicht. Was aus den Ereignissen
 * folgt, entscheidet der Kern – die Oberfläche sendet nur `open_files { mode }`, `back_to_batch`, `open_batch_item`.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UiEvent } from '../../core/types';
import { expectNoAxeViolations } from '../../test/a11y';
import { emulateMedia, lastEvent, renderApp } from '../../test/render';
import { batchData, batchItem, DOC, documentView, editActions, IOS, onMobile, workspaceView } from '../../test/views';

const DIR = '/Users/demo/Dokumente';

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

function header() {
  return screen.getByRole('banner');
}

/** Runder Plus-Knopf über der Seitenansicht. */
async function fab() {
  return within(await screen.findByRole('region', { name: /^Dokumentvorschau/ })).findByRole('button', { name: 'PDF hinzufügen' });
}

const opened = (events: UiEvent[]) => events.filter((e) => e.type === 'open_files');
const stackEvents = (mock: { dispatched: UiEvent[] }) => mock.dispatched.filter((e) => e.type !== 'inspect_pages');
const sessions = (events: UiEvent[]) => events.filter((e) => e.type === 'sign_with' || e.type === 'start_batch' || e.type === 'choose_backend');
const nav = (events: UiEvent[]) => events.filter((e) => e.type === 'back_to_batch' || e.type === 'open_batch_item');

/** Stapel mit dem offenen Dokument (`DOC`, „Vertrag.pdf“) an vierter Stelle; „Scan.pdf“ lässt sich nicht öffnen. */
const stackView = () =>
  workspaceView(documentView(), {
    batch: batchData({
      open_item: DOC.id,
      items: [
        batchItem({ doc: 1, name: 'Angebot.pdf' }),
        batchItem({ doc: 2, name: 'Auftrag.pdf', status: { state: 'positioned' }, position: { kind: 'qr' } }),
        batchItem({ doc: 3, name: 'Scan.pdf', status: { state: 'rejected', code: 'error-PDFPwdProtected' }, thumbnail: false }),
        batchItem({ doc: DOC.id }),
      ],
    }),
  });

describe('Runder Plus-Knopf „PDF hinzufügen“', () => {
  it('über der Seitenansicht; Klick öffnet direkt die Dateiauswahl (Mehrfachauswahl, `mode: add`); axe', async () => {
    const { mock, user } = renderApp({ view: workspaceView() });
    const add = await fab();
    expect(add).toHaveClass('add-fab');
    await expectNoAxeViolations();
    await user.click(add);
    await waitFor(() => expect(lastEvent(mock)).toEqual({ type: 'open_files', paths: [`${DIR}/Vertrag.pdf`, `${DIR}/Angebot 2026.pdf`], mode: 'add' }));
    expect(mock.nativeCalls).toContain('pickFiles:multiple');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(sessions(mock.dispatched)).toEqual([]);
  });

  it('der eine Ort: kein „+ PDF“ in der Kopfzeile, keine Kachel in der Miniaturleiste', async () => {
    renderApp({ view: workspaceView() });
    await fab();
    expect(within(header()).getByText('Vertrag.pdf')).toBeInTheDocument();
    expect(within(header()).queryByRole('button', { name: /PDF hinzufügen/ })).not.toBeInTheDocument();
    const pages = screen.getByRole('navigation', { name: 'Seiten' });
    expect(within(pages).queryByRole('button', { name: /PDF hinzufügen/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'PDF hinzufügen' })).toHaveLength(1);
  });

  it('nur beim Bearbeiten und mit `actions.open_files`; nicht beim Signieren, nicht ohne Dokument', async () => {
    const { unmount } = renderApp({ view: workspaceView(documentView(), { actions: editActions({ open_files: false }) }) });
    expect(await fab()).toBeDisabled();
    unmount();
    const signing = renderApp({ view: workspaceView(documentView({ phase: 'signing' })) });
    await within(header()).findByText('Vertrag.pdf');
    expect(screen.queryByRole('button', { name: 'PDF hinzufügen' })).not.toBeInTheDocument();
    signing.unmount();
    renderApp();
    await screen.findByRole('heading', { level: 1, name: 'Was möchten Sie signieren?' });
    expect(screen.queryByRole('button', { name: 'PDF hinzufügen' })).not.toBeInTheDocument();
  });

  it('Mock-Kern: alle zusammen werden zum Stapel, das erste neue Dokument öffnet sich (Zähler „2 von 3“), die eigene Platzierung des bisherigen bleibt; „Neu“ nur im Umschalter', async () => {
    const { mock, user } = renderApp({ scenario: 'contract', pickFilesResult: [`${DIR}/Angebot.pdf`, `${DIR}/Auftrag.pdf`] });
    const sticker = await screen.findByRole('application', { name: 'Signaturblock' });
    fireEvent.keyDown(sticker, { key: 'ArrowUp' });
    await waitFor(() => expect((async () => (await mock.view()).document?.origin)()).resolves.toBe('user'));
    const placed = (await mock.view()).document?.placement;
    await user.click(await fab());
    // kein Umweg über die Stapelübersicht: gleich das erste neue Dokument, mit Zähler
    expect(await within(header()).findByRole('button', { name: /^Dokument 2 von 3/ })).toBeInTheDocument();
    expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument();
    expect(within(header()).queryByText('Vertrag.pdf')).not.toBeInTheDocument();
    await screen.findByRole('application', { name: 'Signaturblock' });
    const added = await mock.view();
    const [first, second] = added.batch?.items ?? [];
    expect(added.batch?.items.map((i) => i.name)).toEqual(['Vertrag.pdf', 'Angebot.pdf', 'Auftrag.pdf']);
    expect(added.document?.doc.id).toBe(second?.doc);
    expect(added.batch?.open_item).toBe(second?.doc);
    // Ereignisfolge: hinzufügen, dann das erste neue Dokument öffnen – nicht das bisherige
    expect(nav(mock.dispatched)).toEqual([{ type: 'open_batch_item', doc: second?.doc }]);
    // das bisherige Dokument steht mit seiner Platzierung im Stapel („Positioniert“) …
    expect(first?.status.state).toBe('positioned');
    // … und zurück über den Zähler ist sie unverändert da
    await user.click(within(header()).getByRole('button', { name: 'Voriges Dokument' }));
    expect(await within(header()).findByRole('button', { name: /^Dokument 1 von 3/ })).toBeInTheDocument();
    expect(within(header()).getByText('Vertrag.pdf')).toBeInTheDocument();
    await screen.findByRole('application', { name: 'Signaturblock' });
    const after = await mock.view();
    expect(after.document?.doc.id).toBe(first?.doc);
    expect(after.document?.placement).toEqual(placed);
    expect(after.document?.origin).toBe('user');
    // unter „Signieren“ öffnet „Stapel mit 3 Dokumenten anzeigen“ den Umschalter mit allen dreien
    expect(screen.queryByRole('button', { name: 'Zurück zum Stapel' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stapel mit 3 Dokumenten anzeigen' }));
    const list = within(await screen.findByRole('dialog', { name: 'Dokumente im Stapel' })).getByRole('list', { name: 'Dokumente im Stapel' });
    expect(within(list).getByRole('button', { name: 'Vertrag.pdf, geöffnet' })).toBeInTheDocument();
    expect(within(list).getByText('Angebot.pdf')).toBeInTheDocument();
    expect(within(list).getByText('Auftrag.pdf')).toBeInTheDocument();
    // dort fügt die Karte „Neu“ hinzu (der runde Plus-Knopf liegt hinter dem Dialog)
    expect(within(list).getAllByRole('button', { name: 'PDF hinzufügen' })).toHaveLength(1);
    expect(within(list).getByTestId('batch-new')).toBeEnabled();
    await user.keyboard('{Escape}');
    // ohne offenes Dokument (hier: Ereignis des Kerns) dieselben Karten als Seite, mit dem Plan des Eintrags
    await act(async () => {
      await mock.dispatch({ type: 'back_to_batch' });
    });
    expect(await screen.findByRole('heading', { level: 1, name: '3 Dokumente' })).toBeInTheDocument();
    const page = screen.getByRole('list', { name: 'Dokumente im Stapel' });
    const row = within(page)
      .getAllByRole('listitem', { hidden: true })
      .find((r) => within(r).queryByText('Vertrag.pdf'));
    expect(within(row as HTMLElement).getAllByText(/selbst platziert/).length).toBeGreaterThan(0);
    expect(opened(mock.dispatched)).toEqual([{ type: 'open_files', paths: [`${DIR}/Angebot.pdf`, `${DIR}/Auftrag.pdf`], mode: 'add' }]);
    expect(sessions(mock.dispatched)).toEqual([]);
    // die Seite verwaltet nicht (Nachtrag 33): hinzugefügt wird im Dokument (Plus-Knopf) oder im Umschalter (Karte „Neu“)
    expect(screen.queryByRole('button', { name: 'PDF hinzufügen' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('batch-new')).not.toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it('abgebrochene Dateiauswahl sendet nichts', async () => {
    const { mock, user } = renderApp({ view: workspaceView(), pickFilesResult: null });
    await user.click(await fab());
    await waitFor(() => expect(mock.nativeCalls).toContain('pickFiles:multiple'));
    expect(opened(mock.dispatched)).toEqual([]);
  });

  it('Ablegen im Arbeitsbereich fügt hinzu (`mode: add`); Mock-Kern: das neue Dokument öffnet sich', async () => {
    const plain = renderApp({ view: workspaceView() });
    await fab();
    plain.mock.simulateFileDrag({ type: 'enter', paths: ['/x/a.pdf'], x: 500, y: 300 });
    await waitFor(() => expect(document.querySelector('.app')).toHaveAttribute('data-drag'));
    plain.mock.simulateFileDrag({ type: 'drop', paths: ['/x/a.pdf', '/x/b.pdf'], x: 500, y: 300 });
    await waitFor(() => expect(lastEvent(plain.mock)).toEqual({ type: 'open_files', paths: ['/x/a.pdf', '/x/b.pdf'], mode: 'add' }));
    plain.unmount();

    const { mock } = renderApp({ scenario: 'contract' });
    await fab();
    const stay = (await mock.view()).document?.doc.id;
    mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Angebot.pdf`], x: 40, y: 600 });
    expect(await within(header()).findByRole('button', { name: /^Dokument 2 von 2/ })).toBeInTheDocument();
    expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument();
    expect(within(header()).queryByText('Vertrag.pdf')).not.toBeInTheDocument();
    await screen.findByRole('application', { name: 'Signaturblock' });
    const v = await mock.view();
    expect(v.batch?.items.map((i) => i.name)).toEqual(['Vertrag.pdf', 'Angebot.pdf']);
    expect(v.document?.doc.id).toBe(v.batch?.items[1]?.doc);
    expect(v.document?.doc.id).not.toBe(stay);
    expect(stackEvents(mock)).toEqual([
      { type: 'open_files', paths: [`${DIR}/Angebot.pdf`], mode: 'add' },
      { type: 'open_batch_item', doc: v.batch?.items[1]?.doc },
    ]);
  });

  it('kommt kein neues Dokument dazu (schon im Stapel), bleibt das bisherige offen', async () => {
    const { mock } = renderApp({ scenario: 'contract' });
    await fab();
    mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Angebot.pdf`], x: 40, y: 600 });
    expect(await within(header()).findByRole('button', { name: /^Dokument 2 von 2/ })).toBeInTheDocument();
    await screen.findByRole('application', { name: 'Signaturblock' });
    const stay = (await mock.view()).document?.doc.id;
    const before = nav(mock.dispatched);
    // der Mock-Kern nimmt Duplikate wie der Kern nicht an („nur Duplikate → nichts“): Er bleibt im Dokument, es
    // gibt nichts wieder zu öffnen
    await fab();
    act(() => mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Angebot.pdf`, `${DIR}/Verträge/Vertrag.pdf`], x: 40, y: 600 }));
    await waitFor(() => expect(opened(mock.dispatched)).toHaveLength(2));
    expect(await screen.findByText(/2 der gewählten Dokumente sind bereits geöffnet/)).toBeInTheDocument();
    expect(within(header()).getByRole('button', { name: /^Dokument 2 von 2/ })).toBeInTheDocument();
    expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: /Dokumente$/ })).not.toBeInTheDocument();
    expect((await mock.view()).document?.doc.id).toBe(stay);
    expect(nav(mock.dispatched)).toEqual(before);
    // führt das Ereignis den Kern doch in seine Übersicht, ohne dass ein Eintrag dazukam (hier: die Ansicht direkt
    // nach dem Hinzufügen ohne den neuen Eintrag), öffnet die Oberfläche wieder das bisherige Dokument
    const view = mock.view.bind(mock);
    const spy = vi.spyOn(mock, 'view').mockImplementationOnce(async () => {
      const v = structuredClone(await view());
      if (v.batch) v.batch.items = v.batch.items.filter((i) => i.name !== 'Vollmacht.pdf');
      return v;
    });
    act(() => mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Vollmacht.pdf`], x: 40, y: 600 }));
    await waitFor(() => expect(nav(mock.dispatched)).toEqual([...before, { type: 'open_batch_item', doc: stay }]));
    expect(spy).toHaveBeenCalled();
    await screen.findByRole('application', { name: 'Signaturblock' });
    expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument();
    expect((await mock.view()).document?.doc.id).toBe(stay);
    expect(screen.queryByRole('heading', { level: 1, name: /Dokumente$/ })).not.toBeInTheDocument();
  });

  it('lässt sich das neue Dokument nicht öffnen (abgelehnt), öffnet sich wieder das bisherige', async () => {
    const { mock } = renderApp({ scenario: 'contract' });
    await fab();
    const stay = (await mock.view()).document?.doc.id;
    // „Lieferschein_Scan.pdf“ ist kennwortgeschützt: Die Voranalyse des Mock-Kerns lehnt es ab
    mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Lieferschein_Scan.pdf`], x: 40, y: 600 });
    expect(await within(header()).findByRole('button', { name: /^Dokument 1 von 2/ })).toBeInTheDocument();
    expect(within(header()).getByText('Vertrag.pdf')).toBeInTheDocument();
    await screen.findByRole('application', { name: 'Signaturblock' });
    const v = await mock.view();
    expect(v.batch?.items.map((i) => [i.name, i.status.state])).toEqual([
      ['Vertrag.pdf', 'positioned'],
      ['Lieferschein_Scan.pdf', 'rejected'],
    ]);
    expect(v.document?.doc.id).toBe(stay);
    expect(nav(mock.dispatched)).toEqual([{ type: 'open_batch_item', doc: stay }]);
    expect(screen.queryByRole('heading', { level: 1, name: '2 Dokumente' })).not.toBeInTheDocument();
  });
});

describe('Zähler mit Pfeilen in der Kopfzeile', () => {
  it('prüft der Kern das neue Dokument beim Hinzufügen noch, wartet die Oberfläche und öffnet es dann – keine Kartenansicht', async () => {
    const { mock } = renderApp({ scenario: 'contract' });
    await fab();
    // wie auf einem Gerät mit langsamer Voranalyse: direkt nach dem Hinzufügen sind die Einträge noch „Wird geprüft“
    const view = mock.view.bind(mock);
    const spy = vi.spyOn(mock, 'view').mockImplementationOnce(async () => {
      const v = structuredClone(await view());
      for (const item of v.batch?.items ?? []) item.status = { state: 'analyzing' };
      return v;
    });
    mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Angebot.pdf`], x: 40, y: 600 });
    expect(await within(header()).findByRole('button', { name: /^Dokument 2 von 2/ })).toBeInTheDocument();
    expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument();
    expect(spy).toHaveBeenCalled();
    expect(screen.queryByRole('heading', { level: 1, name: '2 Dokumente' })).toBeNull();
    await screen.findByRole('application', { name: 'Signaturblock' });
    // genau ein Öffnen, und zwar das neue Dokument (nicht erst das bisherige)
    const v = await mock.view();
    expect(v.batch?.items.map((i) => i.name)).toEqual(['Vertrag.pdf', 'Angebot.pdf']);
    expect(v.document?.doc.id).toBe(2);
    expect(nav(mock.dispatched)).toEqual([{ type: 'open_batch_item', doc: 2 }]);
    expect(screen.queryByRole('heading', { level: 1, name: '2 Dokumente' })).toBeNull();
  });

  it('native Apps: der Kern antwortet, bevor er die Dateien übernommen hat – das neue Dokument öffnet sich trotzdem', async () => {
    const { mock } = renderApp({ scenario: 'contract' });
    await fab();
    // direkt nach dem Ereignis zeigt der Kern noch das Dokument; der Stapel erscheint erst danach
    const still = structuredClone(await mock.view());
    vi.spyOn(mock, 'view').mockImplementationOnce(async () => still);
    mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Angebot.pdf`], x: 40, y: 600 });
    expect(await within(header()).findByRole('button', { name: /^Dokument 2 von 2/ })).toBeInTheDocument();
    expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: '2 Dokumente' })).toBeNull();
    expect(mock.dispatched.filter((e) => e.type === 'open_batch_item')).toEqual([{ type: 'open_batch_item', doc: 2 }]);
  });

  it('nur Duplikate hinzugefügt: danach führt „Alle signieren“ im Umschalter weiter in die Kartenansicht', async () => {
    const { mock, user } = renderApp({ scenario: 'contract' });
    await fab();
    mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Angebot.pdf`], x: 40, y: 600 });
    await within(header()).findByRole('button', { name: /^Dokument 2 von 2/ });
    // dieselbe Datei noch einmal: der Kern bleibt im Dokument
    mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Angebot.pdf`], x: 40, y: 600 });
    await waitFor(() => expect(mock.dispatched.filter((e) => e.type === 'open_files')).toHaveLength(2));
    await user.click(await screen.findByTestId('stack-count'));
    const dialog = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    const all = within(dialog).getByRole('button', { name: /^Alle signieren/ });
    mock.dispatched.length = 0;
    await user.click(all);
    // ohne offenes Dokument – die Automatik öffnet es nicht wieder
    expect(await screen.findByRole('heading', { level: 1, name: '2 Dokumente', hidden: true })).toBeInTheDocument();
    expect(await screen.findByRole('menu')).toHaveTextContent('ID Austria');
    expect(mock.dispatched.filter((e) => e.type === 'open_batch_item')).toEqual([]);
  });

  it('nur für ein aus dem Stapel geöffnetes Dokument; Pfeile wechseln zum nächsten, das sich öffnen lässt', async () => {
    const { mock, user, unmount } = renderApp({ view: stackView() });
    const group = await within(header()).findByRole('group', { name: 'Dokumente im Stapel' });
    expect(within(group).getByRole('button', { name: 'Dokument 4 von 4 – alle Dokumente anzeigen' })).toHaveTextContent('4 von 4');
    // kein „Zurück zum Stapel“ mehr, weder in der Kopfzeile noch unter „Signieren“
    expect(screen.queryByRole('button', { name: 'Zurück zum Stapel' })).not.toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'Nächstes Dokument' })).toBeDisabled();
    // „Scan.pdf“ (abgelehnt) überspringt der Pfeil
    await user.click(within(group).getByRole('button', { name: 'Voriges Dokument' }));
    await waitFor(() => expect(nav(mock.dispatched)).toEqual([{ type: 'back_to_batch' }, { type: 'open_batch_item', doc: 2 }]));
    await expectNoAxeViolations();
    unmount();

    renderApp({ view: workspaceView() });
    await fab();
    expect(within(header()).queryByRole('group', { name: 'Dokumente im Stapel' })).not.toBeInTheDocument();
  });

  it('Mock-Kern: Pfeil öffnet das nächste Dokument, die Platzierung des vorigen bleibt dessen Plan', async () => {
    const { mock, user } = renderApp({ scenario: 'contract', pickFilesResult: [`${DIR}/Angebot.pdf`, `${DIR}/Auftrag.pdf`] });
    await screen.findByRole('application', { name: 'Signaturblock' });
    await user.click(await fab());
    // „PDF hinzufügen“ hat das erste neue Dokument geöffnet; zurück zum bisherigen mit dem Pfeil
    const group = () => within(header()).findByRole('group', { name: 'Dokumente im Stapel' });
    expect(await within(await group()).findByRole('button', { name: /^Dokument 2 von 3/ })).toBeInTheDocument();
    await screen.findByRole('application', { name: 'Signaturblock' });
    await user.click(within(await group()).getByRole('button', { name: 'Voriges Dokument' }));
    expect(await within(header()).findByRole('button', { name: /^Dokument 1 von 3/ })).toBeInTheDocument();
    expect(within(header()).getByText('Vertrag.pdf')).toBeInTheDocument();
    const sticker = await screen.findByRole('application', { name: 'Signaturblock' });
    fireEvent.keyDown(sticker, { key: 'ArrowUp' });
    await waitFor(() => expect((async () => (await mock.view()).document?.origin)()).resolves.toBe('user'));
    const placed = (await mock.view()).document?.placement;
    await user.click(within(await group()).getByRole('button', { name: 'Nächstes Dokument' }));
    await waitFor(() => expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument());
    expect(await within(header()).findByRole('button', { name: /^Dokument 2 von 3/ })).toBeInTheDocument();
    const v = await mock.view();
    expect(v.batch?.open_item).toBe(v.document?.doc.id);
    expect(v.batch?.items.find((i) => i.name === 'Vertrag.pdf')?.status.state).toBe('positioned');
    expect(nav(mock.dispatched)).toEqual([
      { type: 'open_batch_item', doc: 2 },
      { type: 'back_to_batch' },
      { type: 'open_batch_item', doc: 1 },
      { type: 'back_to_batch' },
      { type: 'open_batch_item', doc: 2 },
    ]);
    // der Plan des vorigen Dokuments ist dessen Platzierung: zurück, und sie steht unverändert da
    await screen.findByRole('application', { name: 'Signaturblock' });
    await user.click(within(await group()).getByRole('button', { name: 'Voriges Dokument' }));
    expect(await within(header()).findByRole('button', { name: /^Dokument 1 von 3/ })).toBeInTheDocument();
    await screen.findByRole('application', { name: 'Signaturblock' });
    const back = await mock.view();
    expect(back.document?.placement).toEqual(placed);
    expect(back.document?.origin).toBe('user');
    expect(sessions(mock.dispatched)).toEqual([]);
  });
});

describe('Umschalter mit Vorschauen', () => {
  const open = async (user: ReturnType<typeof renderApp>['user']) => {
    await user.click(await within(header()).findByRole('button', { name: /^Dokument 4 von 4/ }));
    return screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
  };

  it('Karten je Dokument, das offene markiert und im Fokus; ←/→ und Eingabe wechseln, Esc schließt; axe', async () => {
    const { mock, user } = renderApp({ view: stackView() });
    const dialog = await open(user);
    const current = within(dialog).getByRole('button', { name: 'Vertrag.pdf, geöffnet' });
    expect(current).toHaveAttribute('aria-current', 'true');
    await waitFor(() => expect(current).toHaveFocus());
    // abgelehnt: kein Knopf, nur Status und Grund
    expect(within(dialog).queryByRole('button', { name: /Scan\.pdf“ öffnen/ })).not.toBeInTheDocument();
    const list = within(dialog).getByRole('list', { name: 'Dokumente im Stapel' });
    expect(list).toHaveTextContent('Abgelehnt');
    expect(list).toHaveTextContent('Positioniert');
    // dieselben Angaben wie ohne offenes Dokument: Schätzung, Speicherort, Signiermittel, „Alle signieren“
    expect(within(dialog).getByTestId('batch-estimate')).toHaveTextContent('3 Dokumente · 1 Anmeldung · 3 Bestätigungen');
    expect(within(dialog).getByTestId('batch-output')).toBeInTheDocument();
    expect(within(dialog).getByRole('switch', { name: 'Für diesen Stapel automatisch positionieren' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Alle signieren (3)' })).toBeEnabled();
    await expectNoAxeViolations();
    // ← überspringt die Karte ohne Knopf, → geht bis „Neu“
    await user.keyboard('{ArrowLeft}');
    expect(within(dialog).getByRole('button', { name: '„Auftrag.pdf“ öffnen und positionieren' })).toHaveFocus();
    await user.keyboard('{Home}');
    expect(within(dialog).getByRole('button', { name: '„Angebot.pdf“ öffnen und positionieren' })).toHaveFocus();
    await user.keyboard('{End}');
    expect(within(dialog).getByRole('button', { name: 'PDF hinzufügen' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Dokumente im Stapel' })).not.toBeInTheDocument());
    expect(nav(mock.dispatched)).toEqual([]);

    const again = await open(user);
    await user.keyboard('{ArrowLeft}{Enter}');
    await waitFor(() => expect(nav(mock.dispatched)).toEqual([{ type: 'back_to_batch' }, { type: 'open_batch_item', doc: 2 }]));
    await waitFor(() => expect(again).not.toBeInTheDocument());
  });

  it('das offene Dokument wählen schließt nur; „Neu“ fügt hinzu', async () => {
    const { mock, user } = renderApp({ view: stackView() });
    let dialog = await open(user);
    await user.click(within(dialog).getByRole('button', { name: 'Vertrag.pdf, geöffnet' }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(nav(mock.dispatched)).toEqual([]);
    dialog = await open(user);
    await user.click(within(dialog).getByRole('button', { name: 'PDF hinzufügen' }));
    await waitFor(() => expect(lastEvent(mock)).toMatchObject({ type: 'open_files', mode: 'add' }));
    expect(mock.nativeCalls).toContain('pickFiles:multiple');
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(sessions(mock.dispatched)).toEqual([]);
  });

  // Fester Zustand (der Kern antwortet hier nicht): jede Aktion in einer eigenen Sitzung – während ein Wechsel
  // läuft, nimmt der Umschalter nichts an
  it('Entfernen aus dem Umschalter: Ereignisfolge zurück – Ereignis – wieder öffnen; der Umschalter bleibt offen', async () => {
    const { mock, user } = renderApp({ view: stackView() });
    const dialog = await open(user);
    await user.click(within(dialog).getByRole('button', { name: '„Angebot.pdf“ aus dem Stapel entfernen' }));
    await waitFor(() => expect(stackEvents(mock)).toEqual([{ type: 'back_to_batch' }, { type: 'remove_from_batch', doc: 1 }, { type: 'open_batch_item', doc: DOC.id }]));
    // das Ergebnis soll sichtbar bleiben: kein Schließen
    expect(screen.getByRole('dialog', { name: 'Dokumente im Stapel' })).toBeInTheDocument();
    // solange der Wechsel läuft, ist ein zweiter Klick gesperrt (er wüsste nicht, wohin er zurückkehrt)
    expect(within(dialog).getByRole('button', { name: '„Auftrag.pdf“ aus dem Stapel entfernen' })).toBeDisabled();
    expect(within(dialog).getByRole('switch', { name: 'Für diesen Stapel automatisch positionieren' })).toBeDisabled();
    expect(sessions(mock.dispatched)).toEqual([]);
  });

  it('„automatisch positionieren“ aus dem Umschalter: Ereignisfolge zurück – Ereignis – wieder öffnen; der Umschalter bleibt offen', async () => {
    const { mock, user } = renderApp({ view: stackView() });
    const dialog = await open(user);
    await user.click(within(dialog).getByRole('switch', { name: 'Für diesen Stapel automatisch positionieren' }));
    await waitFor(() =>
      expect(stackEvents(mock)).toEqual([{ type: 'back_to_batch' }, { type: 'set_batch_auto_position', enabled: true, replace_manual: false }, { type: 'open_batch_item', doc: DOC.id }]),
    );
    expect(screen.getByRole('dialog', { name: 'Dokumente im Stapel' })).toBeInTheDocument();
    expect(sessions(mock.dispatched)).toEqual([]);
  });

  it('das offene Dokument aus dem Umschalter entfernt: er bleibt offen, weiter mit dem nächsten, das sich öffnen lässt', async () => {
    const { mock, user } = renderApp({ view: stackView() });
    const dialog = await open(user);
    // hier das vorige, „Auftrag.pdf“
    await user.click(within(dialog).getByRole('button', { name: '„Vertrag.pdf“ aus dem Stapel entfernen' }));
    await waitFor(() => expect(stackEvents(mock)).toEqual([{ type: 'back_to_batch' }, { type: 'remove_from_batch', doc: DOC.id }, { type: 'open_batch_item', doc: 2 }]));
    expect(screen.getByRole('dialog', { name: 'Dokumente im Stapel' })).toBeInTheDocument();
    expect(sessions(mock.dispatched)).toEqual([]);
  });

  it('Mock-Kern: Entfernen verlässt den Umschalter nicht – auch nicht beim offenen Dokument oder mit nur noch einem; erst das letzte führt zur Startseite', async () => {
    const { mock, user } = renderApp({ scenario: 'contract', pickFilesResult: [`${DIR}/Angebot.pdf`, `${DIR}/Auftrag.pdf`] });
    await screen.findByRole('application', { name: 'Signaturblock' });
    await user.click(await fab());
    await user.click(await within(header()).findByRole('button', { name: /^Dokument 2 von 3/ }));
    let dialog = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    // das offene Dokument: weiter mit dem nächsten, der Umschalter bleibt
    await user.click(await within(dialog).findByRole('button', { name: '„Angebot.pdf“ aus dem Stapel entfernen' }));
    await waitFor(async () => expect((await mock.view()).batch?.items.map((i) => i.name)).toEqual(['Vertrag.pdf', 'Auftrag.pdf']));
    dialog = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    expect(await within(dialog).findByRole('button', { name: 'Auftrag.pdf, geöffnet' })).toBeInTheDocument();
    // bis auf eines: der Umschalter bleibt mit dem einen Dokument offen
    const removeVertrag = await within(dialog).findByRole('button', { name: '„Vertrag.pdf“ aus dem Stapel entfernen' });
    await waitFor(() => expect(removeVertrag).toBeEnabled());
    await user.click(removeVertrag);
    await waitFor(async () => expect((await mock.view()).batch?.items.map((i) => i.name)).toEqual(['Auftrag.pdf']));
    await waitFor(async () => expect((await mock.view()).document?.doc.name).toBe('Auftrag.pdf'));
    dialog = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    expect(within(dialog).queryByText('Vertrag.pdf')).not.toBeInTheDocument();
    // das letzte: Startseite
    const removeLast = await within(dialog).findByRole('button', { name: '„Auftrag.pdf“ aus dem Stapel entfernen' });
    await waitFor(() => expect(removeLast).toBeEnabled());
    await user.click(removeLast);
    expect(await screen.findByRole('heading', { level: 1, name: 'Was möchten Sie signieren?' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Dokumente im Stapel' })).not.toBeInTheDocument();
  });

  it('die Karte des offenen Dokuments zeigt dessen Stand aus dem Arbeitsbereich: „Bereit“ bzw. nach eigenem Platzieren „Positioniert“', async () => {
    const base = stackView();
    const auto = renderApp({ view: base });
    let dialog = await open(auto.user);
    let card = within(dialog).getByRole('button', { name: 'Vertrag.pdf, geöffnet' }).closest('li') as HTMLElement;
    expect(within(card).getByText('Bereit')).toBeInTheDocument();
    expect(within(card).getByText('automatisch platziert')).toBeInTheDocument();
    auto.unmount();

    // im Arbeitsbereich von Hand platziert – der Kern führt den Eintrag bis zum Zurücklegen noch als „Bereit“
    const doc = base.document;
    if (!doc) throw new Error('Testzustand ohne Dokument');
    const placed = { ...doc, origin: 'user' as const, detection: doc.detection ? { ...doc.detection, auto_placed: false } : doc.detection };
    const manual = renderApp({ view: { ...base, document: placed } });
    dialog = await open(manual.user);
    card = within(dialog).getByRole('button', { name: 'Vertrag.pdf, geöffnet' }).closest('li') as HTMLElement;
    expect(within(card).getByText('Positioniert')).toBeInTheDocument();
    expect(within(card).getByText(`Seite ${placed.placement.page_index + 1}, selbst platziert`)).toBeInTheDocument();
    expect(within(card).queryByText('Bereit')).toBeNull();
  });

  it('von Hand platziertes offenes Dokument: „automatisch positionieren“ fragt nach, obwohl der Kern es noch nicht zählt', async () => {
    const base = stackView();
    const { mock, user } = renderApp({ view: { ...base, document: base.document ? { ...base.document, origin: 'user', detection: base.document.detection ? { ...base.document.detection, auto_placed: false } : base.document.detection } : base.document } });
    const dialog = await open(user);
    await user.click(within(dialog).getByRole('switch', { name: 'Für diesen Stapel automatisch positionieren' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Eigene Platzierung behalten?' });
    expect(stackEvents(mock)).toEqual([]);
    await user.click(within(ask).getByRole('button', { name: 'Auch dieses automatisch platzieren' }));
    await waitFor(() =>
      expect(stackEvents(mock)).toEqual([{ type: 'back_to_batch' }, { type: 'set_batch_auto_position', enabled: true, replace_manual: true }, { type: 'open_batch_item', doc: DOC.id }]),
    );
  });

  it('Mock-Kern: Entfernen im Umschalter wirkt und bleibt sichtbar; ein zweites Hinzufügen aus dem Stapel öffnet wieder das neue Dokument', async () => {
    const { mock, user } = renderApp({ scenario: 'contract', pickFilesResult: [`${DIR}/Angebot.pdf`, `${DIR}/Auftrag.pdf`] });
    await screen.findByRole('application', { name: 'Signaturblock' });
    await user.click(await fab());
    // das erste neue Dokument ist offen
    await user.click(await within(header()).findByRole('button', { name: /^Dokument 2 von 3/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    expect(within(dialog).getByRole('button', { name: 'Angebot.pdf, geöffnet' })).toBeInTheDocument();
    await user.click(await within(dialog).findByRole('button', { name: '„Auftrag.pdf“ aus dem Stapel entfernen' }));
    await waitFor(async () => expect((await mock.view()).batch?.items.map((i) => i.name)).toEqual(['Vertrag.pdf', 'Angebot.pdf']));
    const still = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    await waitFor(() => expect(within(still).queryByText('Auftrag.pdf')).not.toBeInTheDocument());
    expect(within(still).getByText('Angebot.pdf')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(await within(header()).findByRole('button', { name: /^Dokument 2 von 2/ })).toBeInTheDocument();
    expect(within(header()).getByText('Angebot.pdf')).toBeInTheDocument();
    // noch einmal hinzufügen (jetzt aus einem Dokument des Stapels): das neue Dokument öffnet sich, nie die Kartenansicht
    await fab();
    act(() => mock.simulateFileDrag({ type: 'drop', paths: [`${DIR}/Vollmacht.pdf`], x: 300, y: 300 }));
    expect(await within(header()).findByRole('button', { name: /^Dokument 3 von 3/ })).toBeInTheDocument();
    expect(within(header()).getByText('Vollmacht.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: /Dokumente$/ })).not.toBeInTheDocument();
    const v = await mock.view();
    expect(v.batch?.items.map((i) => i.name)).toEqual(['Vertrag.pdf', 'Angebot.pdf', 'Vollmacht.pdf']);
    expect(v.document?.doc.id).toBe(v.batch?.items[2]?.doc);
    expect(nav(mock.dispatched).at(-1)).toEqual({ type: 'open_batch_item', doc: v.batch?.items[2]?.doc });
  });

  it('Mock-Kern: „Alle signieren“ löst ohne offenes Dokument aus – dieselbe Kartenansicht als Seite, Start wie gewohnt', async () => {
    const { mock, user } = renderApp({ scenario: 'contract', pickFilesResult: [`${DIR}/Angebot.pdf`, `${DIR}/Auftrag.pdf`] });
    await screen.findByRole('application', { name: 'Signaturblock' });
    await user.click(await fab());
    // „PDF hinzufügen“ hat das erste neue Dokument geöffnet
    await user.click(await within(header()).findByRole('button', { name: /^Dokument 2 von 3/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    expect(sessions(mock.dispatched)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: /^Alle signieren \(3\)$/ }));
    expect(await screen.findByRole('heading', { level: 1, name: '3 Dokumente', hidden: true })).toBeInTheDocument();
    // ohne gewähltes Signiermittel: das Menü „Signieren mit“ – die Wahl dort startet (A1)
    expect(await screen.findByRole('menu')).toHaveTextContent('ID Austria');
    expect(sessions(mock.dispatched)).toEqual([]);
  });
});

describe('Im Stapel: Hauptknopf „Alle n signieren“, darunter „Nur dieses signieren“ (Nachtrag 37)', () => {
  it('ohne Stapel bleibt es bei „Signieren“', async () => {
    renderApp({ view: workspaceView() });
    expect(await screen.findByRole('button', { name: /^Signieren/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Nur dieses signieren' })).not.toBeInTheDocument();
  });

  it('der Hauptknopf nennt die Zahl der signierbaren Dokumente; „Nur dieses signieren“ signiert das offene', async () => {
    const { mock, user } = renderApp({ view: stackView() });
    // vier im Stapel, „Scan.pdf“ ist nicht signierbar
    expect(await screen.findByRole('button', { name: /^Alle 3 signieren/ })).toHaveClass('sign-button');
    expect(screen.queryByRole('button', { name: /^Signieren/ })).not.toBeInTheDocument();
    await expectNoAxeViolations();
    await user.click(screen.getByRole('button', { name: 'Nur dieses signieren' }));
    expect(sessions(mock.dispatched).map((e) => e.type)).toEqual(['sign_with']);
    expect(nav(mock.dispatched)).toEqual([]);
  });

  it('Mock-Kern: „Alle 3 signieren“ und ⌘↵ führen in die Kartenansicht und starten dort wie „Alle signieren“', async () => {
    const { mock, user } = renderApp({ scenario: 'contract', pickFilesResult: [`${DIR}/Angebot.pdf`, `${DIR}/Auftrag.pdf`] });
    await screen.findByRole('application', { name: 'Signaturblock' });
    await user.click(await fab());
    await user.click(await screen.findByRole('button', { name: /^Alle 3 signieren/ }));
    expect(await screen.findByRole('heading', { level: 1, name: '3 Dokumente', hidden: true })).toBeInTheDocument();
    // ohne gewähltes Signiermittel: das Menü „Signieren mit“ – die Wahl dort startet
    expect(await screen.findByRole('menu')).toHaveTextContent('ID Austria');
    expect(mock.dispatched.some((e) => e.type === 'sign_with')).toBe(false);
  });
});

describe('Stapel per Palette und ⌘/Strg+B', () => {
  const openPalette = async () => {
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    return screen.findByRole('dialog', { name: 'Befehle' });
  };

  it('Palette: „PDF hinzufügen …“ und „Zum Stapel“ (Strg+B) mit wartenden Dokumenten', async () => {
    const view = workspaceView(documentView(), { actions: editActions({ show_batch: true }) });
    const { mock, user } = renderApp({ view });
    await screen.findByRole('application', { name: 'Signaturblock' });
    let palette = await openPalette();
    const batch = within(palette).getByRole('menuitem', { name: /^Zum Stapel/ });
    expect(batch).toHaveTextContent('StrgB');
    await user.click(batch);
    await waitFor(() => expect(lastEvent(mock)).toEqual({ type: 'show_batch' }));
    palette = await openPalette();
    await user.click(within(palette).getByRole('menuitem', { name: /^PDF hinzufügen …/ }));
    await waitFor(() => expect(lastEvent(mock)).toMatchObject({ type: 'open_files', mode: 'add' }));
  });

  it('Palette: aus dem Stapel geöffnet „Zurück zum Stapel“; ohne Stapel und ohne wartende Dokumente kein Stapelbefehl', async () => {
    const view = workspaceView(documentView(), { batch: batchData({ open_item: DOC.id }) });
    const { mock, user, unmount } = renderApp({ view, isMac: true });
    await screen.findByRole('application', { name: 'Signaturblock' });
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const palette = await screen.findByRole('dialog', { name: 'Befehle' });
    const back = within(palette).getByRole('menuitem', { name: /^Zurück zum Stapel/ });
    expect(back).toHaveTextContent('⌘B');
    expect(within(palette).queryByRole('menuitem', { name: /^Zum Stapel/ })).not.toBeInTheDocument();
    await user.click(back);
    await waitFor(() => expect(lastEvent(mock)).toEqual({ type: 'back_to_batch' }));
    unmount();
    renderApp({ view: workspaceView() });
    await screen.findByRole('application', { name: 'Signaturblock' });
    const plain = await openPalette();
    expect(within(plain).queryByRole('menuitem', { name: /Stapel/ })).not.toBeInTheDocument();
    expect(within(plain).getByRole('menuitem', { name: /^PDF hinzufügen …/ })).toBeInTheDocument();
  });

  it('⌘/Strg+B: „Zum Stapel“ bzw. „Zurück zum Stapel“, sonst ohne Wirkung; nicht über Dialogen', async () => {
    const show = renderApp({ view: workspaceView(documentView(), { actions: editActions({ show_batch: true }) }) });
    await screen.findByRole('application', { name: 'Signaturblock' });
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(lastEvent(show.mock)).toEqual({ type: 'show_batch' });
    // über einer Rückfrage wirkt das Kürzel nicht
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await screen.findByRole('dialog', { name: 'Befehle' });
    const before = show.mock.dispatched.length;
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(show.mock.dispatched.length).toBe(before);
    show.unmount();

    const back = renderApp({ view: workspaceView(documentView(), { batch: batchData({ open_item: DOC.id }) }), isMac: true });
    await screen.findByRole('application', { name: 'Signaturblock' });
    fireEvent.keyDown(window, { key: 'b', metaKey: true });
    expect(lastEvent(back.mock)).toEqual({ type: 'back_to_batch' });
    back.unmount();

    const none = renderApp({ view: workspaceView() });
    await screen.findByRole('application', { name: 'Signaturblock' });
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(none.mock.dispatched.filter((e) => e.type === 'show_batch' || e.type === 'back_to_batch')).toEqual([]);
  });

  it('mit mehreren Dokumenten im Stapel: Palette „Dokument wechseln …“ und ⌘/Strg+B öffnen den Umschalter (⌘/Strg+B schließt ihn auch)', async () => {
    const { mock, user } = renderApp({ view: stackView() });
    await screen.findByRole('application', { name: 'Signaturblock' });
    const palette = await openPalette();
    expect(within(palette).queryByRole('menuitem', { name: /Zurück zum Stapel/ })).not.toBeInTheDocument();
    const cmd = within(palette).getByRole('menuitem', { name: /^Dokument wechseln …/ });
    expect(cmd).toHaveTextContent('StrgB');
    await user.click(cmd);
    const dialog = await screen.findByRole('dialog', { name: 'Dokumente im Stapel' });
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: 'Dokumente im Stapel' })).toBeInTheDocument();
    expect(nav(mock.dispatched)).toEqual([]);
  });

  it('Kürzelübersicht nennt „Zum Stapel“ mit Strg+B', async () => {
    renderApp({ view: workspaceView() });
    await screen.findByRole('application', { name: 'Signaturblock' });
    fireEvent.keyDown(window, { key: '?' });
    const dialog = await screen.findByRole('dialog', { name: 'Tastenkürzel' });
    const row = [...dialog.querySelectorAll<HTMLElement>('.shortcuts-row')].find((r) => r.dataset.shortcut === 'batch');
    expect(row?.querySelector('dt')).toHaveTextContent('Zum Stapel');
    expect([...(row?.querySelectorAll('.kbd') ?? [])].map((k) => k.textContent)).toEqual(['Strg', 'B']);
  });
});

describe('schmale Ansicht und Mobilgeräte', () => {
  it('der Plus-Knopf öffnet die System-Dateiauswahl (mehrere Dateien); der Zähler bleibt, die Pfeile entfallen per CSS; axe', async () => {
    restore = emulateMedia({ narrow: true, coarse: true });
    const { mock, user } = renderApp({ view: onMobile(stackView(), IOS), platform: 'ios' });
    await screen.findByRole('application', { name: 'Signaturblock' });
    await expectNoAxeViolations();
    await user.click(await fab());
    await waitFor(() => expect(lastEvent(mock)).toMatchObject({ type: 'open_files', mode: 'add' }));
    expect(mock.nativeCalls).toContain('pickMobileDocuments:multiple');
    const sent = lastEvent(mock) as Extract<UiEvent, { type: 'open_files' }>;
    expect(sent.paths.every((p) => p.includes('/Library/Caches/import/'))).toBe(true);
    // Miniaturen sind schmal eingeklappt – der Knopf über der Seitenansicht bleibt der Weg
    expect(screen.queryByRole('navigation', { name: 'Seiten' })).not.toBeInTheDocument();
    await user.click(within(header()).getByRole('button', { name: /^Dokument 4 von 4/ }));
    expect(await screen.findByRole('dialog', { name: 'Dokumente im Stapel' })).toBeInTheDocument();
  });
});
