/**
 * Runder Plus-Knopf „PDF hinzufügen“ (ADR 0004 Nachtrag 32): der eine Ort zum Hinzufügen im Arbeitsbereich –
 * schwebend unten rechts über der Seitenansicht. Ersetzt „+ PDF“ der Kopfzeile und die Kachel der Miniaturleiste.
 * Direkt die Dateiauswahl, kein Menü (`open_files { mode: 'add' }`); das offene Dokument und die neuen werden zum
 * Stapel, das Dokument bleibt offen (Shell). In der Kartenansicht des Stapels fügt die Karte „Neu“ hinzu.
 */
import { Button as AriaButton, Tooltip, TooltipTrigger } from 'react-aria-components';
import { useApp } from '../../app/context';
import { IconPlus } from '../../ui/Icons';
import './stack.css';

export function AddFab() {
  const { t, view, browse } = useApp();
  const label = t.t('ng-ui-ws-add');
  return (
    <TooltipTrigger delay={500} closeDelay={80}>
      <AriaButton className="add-fab" aria-label={label} onPress={() => void browse('add')} isDisabled={!view.actions.open_files} data-testid="add-fab">
        <IconPlus size={26} />
      </AriaButton>
      <Tooltip className="tooltip" placement="left" offset={8}>
        {label}
      </Tooltip>
    </TooltipTrigger>
  );
}
