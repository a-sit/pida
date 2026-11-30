/**
 * Update in der App (ADR 0004 Nachtrag 34, `ViewState::update_install`): „Jetzt aktualisieren“ auf der Startseite und
 * unter „Über PIDA“ – nur, wenn der Kern es anbietet (Windows mit Setup-Programm, macOS; signiertes Paket beim
 * Release). Ein Klick sendet `install_update`: Der Kern lädt das Paket, prüft die Signatur und installiert; PIDA
 * startet danach neu. Kein Dialog – der Hinweis steht daneben (auch, dass offene Dokumente geschlossen werden).
 * Nach einem Fehler der Grund und „Erneut versuchen“; der Link auf die Release-Seite bleibt daneben stehen.
 */
import { useApp } from '../../app/context';
import { Button, Spinner } from '../../ui/controls';
import { IconDownload } from '../../ui/Icons';

export function UpdateInstall() {
  const { t, view, dispatch } = useApp();
  const install = view.update_install;
  if (!install) return null;
  const openWork = !!view.document || !!view.batch || !!view.parked;
  const busy = install.state === 'downloading' || install.state === 'installing';
  return (
    <div className="update-install" data-testid="update-install" data-state={install.state}>
      {busy ? (
        <p className="update-install-status" role="status" aria-live="polite">
          <Spinner size={15} />
          {t.t(install.state === 'downloading' ? 'ng-ui-update-install-downloading' : 'ng-ui-update-install-installing', { version: install.version })}
        </p>
      ) : (
        <>
          {install.state === 'failed' ? (
            <p className="update-install-error" role="status" aria-live="polite">
              {t.t('ng-ui-update-install-failed', { reason: install.reason ? t.code(install.reason) : '' })}
            </p>
          ) : null}
          <Button variant="primary" size="sm" onPress={() => void dispatch({ type: 'install_update' })} isDisabled={view.step.step === 'signing'}>
            <IconDownload size={15} />
            {t.t(install.state === 'failed' ? 'ng-ui-update-install-retry' : 'ng-ui-update-install-now')}
          </Button>
          <p className="update-install-note">
            {t.t('ng-ui-update-install-note')}
            {openWork ? ` ${t.t('ng-ui-update-install-note-open')}` : ''}
          </p>
        </>
      )}
    </div>
  );
}
