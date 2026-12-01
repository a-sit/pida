/** Rendert die App mit dem Mock-Kern (ohne Verzögerung, ohne automatische App-Bestätigung). */
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../app/App';
import { MockCore, type MockOptions } from '../core/mock';
import type { ViewState } from '../core/types';

/**
 * `openStackOnStart` (Standard hier: aus): Die App öffnet sonst aus einem Stapel, mit dem sie startet, gleich das erste
 * Dokument – die Tests der Kartenansicht (Szenario `batch`, feste Ansichten) brauchen sie als Seite.
 */
export function renderApp(options: MockOptions & { view?: ViewState; isMac?: boolean; openStackOnStart?: boolean } = {}) {
  const { view, isMac, openStackOnStart, ...mockOptions } = options;
  const mock = new MockCore({ delayMs: 0, autoCompleteApp: false, ...mockOptions, initialView: view });
  const user = userEvent.setup();
  const utils = render(<App bridge={mock} isMac={isMac ?? false} openStackOnStart={openStackOnStart ?? false} />);
  return { mock, user, ...utils };
}

/**
 * Letztes gesendetes Ereignis einer Bedienung. `inspect_pages` meldet der Arbeitsbereich zeitversetzt im
 * Hintergrund (sichtbare Seiten, entprellt); es zählt nicht als Bedienung, sonst hinge das Ergebnis vom Timing ab.
 */
export function lastEvent(mock: MockCore) {
  return mock.dispatched.filter((e) => e.type !== 'inspect_pages').at(-1);
}

/**
 * Schmale Ansicht (< 760 px) bzw. Fingerbedienung für `useNarrow`/`useMediaQuery` (jsdom kennt kein
 * `matchMedia`); liefert die Rücknahme.
 */
export function emulateMedia(queries: { narrow?: boolean; coarse?: boolean } = { narrow: true }): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => {
    const matches = (queries.narrow === true && query.includes('max-width: 760px')) || (queries.coarse === true && query.includes('pointer: coarse'));
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    } as unknown as MediaQueryList;
  }) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}
