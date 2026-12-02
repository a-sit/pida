/**
 * Web-Variante, Übergabe aus einer fremden Seite (`core/embed.ts`, Prototyp): Hinweis ganz oben, von welcher Seite
 * die Dokumente kommen und dass die signierten PDFs dorthin zurückgehen. Ohne Übergabe steht dort `fallback`
 * (Download-Banner). Kein Dialog, keine Rückfrage – nur der Hinweis.
 */
import { useSyncExternalStore, type ReactNode } from 'react';
import { embedCaller, subscribeCaller } from '../core/embed';
import { useApp } from './context';
import './download.css';

export function CallerBanner({ fallback }: { fallback: ReactNode }) {
  const { t } = useApp();
  const caller = useSyncExternalStore(subscribeCaller, embedCaller);
  if (!caller) return <>{fallback}</>;
  // die Herkunft hervorgehoben: Sie ist die Angabe, auf die es ankommt
  const [before, after] = t.t('ng-ui-shell-embed-banner', { count: caller.count, origin: '\u0000' }).split('\u0000');
  return (
    <div className="dl-banner embed-banner" role="region" aria-label={t.t('ng-ui-shell-embed-region')} data-testid="embed-banner">
      <span>
        {before}
        <strong>{caller.origin}</strong>
        {after}
      </span>
      {caller.returned > 0 ? (
        <span className="embed-banner-count" role="status">
          {t.t('ng-ui-shell-embed-returned', { returned: caller.returned, count: caller.count })}
        </span>
      ) : null}
    </div>
  );
}
