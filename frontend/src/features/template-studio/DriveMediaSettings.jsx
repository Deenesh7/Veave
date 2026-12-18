import React, { useCallback, useEffect, useState } from 'react';
import { HardDrive } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { templateSiteService, apiMessage } from '../../services/templateSiteService';
import { Modal, PrimaryButton, GhostButton, Spinner, Skeleton, ink, muted, line } from './ui';

const Row = ({ label, value }) => <div className="flex items-center justify-between gap-3 text-xs"><dt className={muted}>{label}</dt><dd className={`text-right font-medium ${ink}`}>{value}</dd></div>;

/**
 * The media source settings: connect or disconnect Google Drive, and the "Use Google Drive Media" switch. The switch is saved on the
 * server, so it is remembered for every later generation; the page only ever sees the connected account's e-mail address.
 */
export default function DriveMediaSettings() {
  const flash = useTemplateStudioStore((state) => state.flash);
  const [open, setOpen] = useState(false);
  const [drive, setDrive] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    try { setDrive((await templateSiteService.driveStatus()).data.drive); setError(null); }
    catch (e) { setError(apiMessage(e, 'Google Drive could not be checked.')); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  // Google sends the browser back here (?drive=connected or ?drive=error&message=...).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('drive');
    if (!result) return;
    if (result === 'connected') { flash('success', 'Google Drive is connected. Turn on "Use Google Drive Media" to let the AI use your files.'); setOpen(true); refresh(); }
    else flash('error', params.get('message') || 'Google Drive could not be connected.');
    params.delete('drive'); params.delete('message');
    const rest = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`);
  }, [flash, refresh]);

  const connect = async () => {
    setBusy('connect'); setError(null);
    try { window.location.assign((await templateSiteService.driveConnect()).data.url); }
    catch (e) { setError(apiMessage(e, 'Google Drive could not be connected.')); setBusy(''); }
  };
  const disconnect = async () => {
    setBusy('disconnect');
    try { setDrive((await templateSiteService.driveDisconnect()).data.drive); flash('info', 'Google Drive was disconnected. Pictures and videos already added to your websites stay.'); }
    catch (e) { setError(apiMessage(e, 'Google Drive could not be disconnected.')); }
    finally { setBusy(''); }
  };
  const toggle = async () => {
    if (!drive || busy) return;
    setBusy('toggle'); setError(null);
    try { setDrive((await templateSiteService.driveSettings(!drive.useDriveMedia)).data.drive); }
    catch (e) { setError(apiMessage(e, 'The setting could not be saved.')); }
    finally { setBusy(''); }
  };

  const on = Boolean(drive?.useDriveMedia);
  const needsReconnect = drive && (drive.status === 'needs-reconnect' || (on && !drive.connected));
  return (
    <>
      <button type="button" onClick={() => { setOpen(true); refresh(); }} className={`inline-flex items-center gap-1.5 rounded-md border ${line} bg-white px-2.5 py-1 text-xs ${ink} transition hover:bg-[#EFEBE1]`}>
        <HardDrive className="h-3.5 w-3.5" />Media{on ? <span className="rounded bg-[#5E7B5F] px-1 text-[9px] font-medium text-white">Drive</span> : null}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="Media source">
        <div className="space-y-4">
          {!drive && !error ? <Skeleton className="h-32" /> : null}
          {error ? <p role="alert" className="rounded-md border border-[#E2DCCF] bg-[#FBF9F4] p-2 text-xs text-[#A4493A]">{error}</p> : null}
          {drive ? (
            <>
              <div className={`flex items-start justify-between gap-3 rounded-md border ${line} bg-white p-3`}>
                <div className="min-w-0">
                  <p className={`text-sm font-medium ${ink}`}>Use Google Drive Media</p>
                  <p className={`mt-0.5 text-xs leading-snug ${muted}`}>The AI searches your Drive for the pictures and videos each section needs and puts the best ones in. It does not search the web or make pictures instead.</p>
                </div>
                <button type="button" role="switch" aria-checked={on} aria-label="Use Google Drive Media" disabled={Boolean(busy) || (!drive.connected && !on)} onClick={toggle}
                  className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:cursor-not-allowed disabled:opacity-60 ${on ? 'border-[#5E7B5F] bg-[#5E7B5F]' : 'border-[#CFC8B6] bg-[#D9D4C7]'}`}>
                  <span className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white shadow transition-transform ${on ? 'translate-x-[18px]' : 'translate-x-[2px]'}`}>{busy === 'toggle' ? <Spinner className="h-2.5 w-2.5 text-[#5E7B5F]" /> : null}</span>
                </button>
              </div>

              {!drive.configured ? <p className={`rounded-md border ${line} bg-white p-3 text-xs ${muted}`}>Google Drive is not set up on this server yet. Ask the administrator to enable it.</p> : (
                <div className={`space-y-2 rounded-md border ${line} bg-white p-3`}>
                  <dl className="space-y-1.5">
                    <Row label="Connected account" value={drive.connected ? (drive.email || 'Google account') : 'Not connected'} />
                    <Row label="Media source" value={on ? 'Google Drive' : 'Veave sources (web research, stock, AI)'} />
                    <Row label="Automatic selection" value={on ? 'Enabled' : 'Off'} />
                    <Row label="Image selection" value={on ? 'Automatic' : '—'} />
                    <Row label="Video selection" value={on ? 'Automatic' : '—'} />
                  </dl>
                  {needsReconnect ? <p role="alert" className="rounded bg-[#FBF1DC] p-2 text-xs text-[#7A5A1E]">{drive.status === 'needs-reconnect' ? 'Your Google Drive connection expired or was revoked.' : 'Google Drive is switched on for media but is not connected.'} Reconnect it so the AI can use your files.</p> : null}
                  <div className="flex flex-wrap gap-2 pt-1">
                    {drive.connected ? (
                      <>
                        <GhostButton disabled={Boolean(busy)} onClick={connect}>Reconnect</GhostButton>
                        <GhostButton disabled={Boolean(busy)} onClick={disconnect} className="!text-[#A4493A]">{busy === 'disconnect' ? <Spinner className="h-3 w-3" /> : null}Disconnect</GhostButton>
                      </>
                    ) : <PrimaryButton disabled={Boolean(busy)} onClick={connect}>{busy === 'connect' ? <Spinner className="h-4 w-4" /> : null}{drive.status === 'needs-reconnect' ? 'Reconnect Google Drive' : 'Connect Google Drive'}</PrimaryButton>}
                  </div>
                  <p className={`text-[11px] leading-snug ${muted}`}>Veave asks Google for read-only access to your Drive files. It cannot change or delete anything. Pictures and videos the AI uses are copied into your website's own storage, so they keep working if you disconnect.</p>
                </div>
              )}
            </>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
