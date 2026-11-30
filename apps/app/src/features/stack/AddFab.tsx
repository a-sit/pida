/**
 * Runder Plus-Knopf „PDF hinzufügen“ (ADR 0004 Nachtrag 32): der eine Ort zum Hinzufügen – schwebend unten rechts
 * über der Seitenansicht des Arbeitsbereichs (`mode: 'add'`, das offene Dokument und die neuen werden zum Stapel)
 * bzw. in der Stapelübersicht. Ersetzt „+ PDF“ der Kopfzeile, die Kachel der Miniaturleiste und den Knopf der
 * Stapelübersicht. Direkt die Dateiauswahl, kein Menü; was daraus folgt, entscheidet der Kern.
 */
import { useEffect, useRef } from 'react';
import { Button as AriaButton, Tooltip, TooltipTrigger } from 'react-aria-components';
import { useApp } from '../../app/context';
import type { OpenFilesMode } from '../../core/types';
import { keyShortcut } from '../../ui/controls';
import { IconPlus } from '../../ui/Icons';
import './stack.css';

export function AddFab({ msg, mode }: { /** Beschriftung samt Zugriffstaste (`.accesskey`) */ msg: string; mode?: OpenFilesMode }) {
  const { t, view, browse, isMac } = useApp();
  const label = t.t(msg);
  const key = t.accessKey(msg);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (key) el.setAttribute('aria-keyshortcuts', keyShortcut(key, isMac));
    else el.removeAttribute('aria-keyshortcuts');
  }, [key, isMac]);
  return (
    <TooltipTrigger delay={500} closeDelay={80}>
      <AriaButton ref={ref} className="add-fab" aria-label={label} onPress={() => void browse(mode)} isDisabled={!view.actions.open_files} data-accesskey={key ?? undefined} data-testid="add-fab">
        <IconPlus size={26} />
      </AriaButton>
      <Tooltip className="tooltip" placement="left" offset={8}>
        {label}
      </Tooltip>
    </TooltipTrigger>
  );
}
