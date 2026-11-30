/**
 * Zähler mit Pfeilen in der Kopfzeile (ADR 0004 Nachtrag 32): „‹ 2 von 3 ›“ für ein aus dem Stapel geöffnetes
 * Dokument. Die Pfeile wechseln direkt zum vorigen bzw. nächsten Dokument, das sich öffnen lässt; der Zähler
 * öffnet den Umschalter mit den Vorschauen (`StackSwitcher`). Telefonbreite: nur der Zähler („2/3“).
 */
import { Button as AriaButton, Tooltip, TooltipTrigger } from 'react-aria-components';
import { useApp } from '../../app/context';
import { IconButton } from '../../ui/controls';
import { IconChevronLeft, IconChevronRight, IconLayers } from '../../ui/Icons';
import type { StackInfo } from './stack';
import './stack.css';

export function StackCounter({ stack }: { stack: StackInfo }) {
  const { t, switchDoc, setOverlay } = useApp();
  const n = stack.index + 1;
  const total = stack.items.length;
  const long = t.t('ng-ui-stack-count-long', { n, total });
  return (
    <div className="stack-nav" role="group" aria-label={t.t('ng-ui-stack-nav')} data-testid="stack-nav">
      <IconButton size="sm" className="stack-arrow" label={t.t('ng-ui-stack-prev')} isDisabled={stack.prev === null} onPress={() => stack.prev !== null && void switchDoc(stack.prev)}>
        <IconChevronLeft size={18} />
      </IconButton>
      <TooltipTrigger delay={500} closeDelay={80}>
        <AriaButton className="stack-count" aria-label={long} aria-haspopup="dialog" onPress={() => setOverlay('stack')} data-testid="stack-count">
          <IconLayers size={15} className="stack-count-icon" />
          <span className="stack-count-long" aria-hidden="true">
            {t.t('ng-ui-stack-count', { n, total })}
          </span>
          <span className="stack-count-short" aria-hidden="true">
            {n}/{total}
          </span>
        </AriaButton>
        <Tooltip className="tooltip" offset={6}>
          {t.t('ng-ui-stack-title')}
        </Tooltip>
      </TooltipTrigger>
      <IconButton size="sm" className="stack-arrow" label={t.t('ng-ui-stack-next')} isDisabled={stack.next === null} onPress={() => stack.next !== null && void switchDoc(stack.next)}>
        <IconChevronRight size={18} />
      </IconButton>
    </div>
  );
}
