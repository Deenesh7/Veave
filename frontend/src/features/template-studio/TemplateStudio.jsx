import React, { useEffect, useRef, useState } from 'react';
import { X, History, Globe } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useTemplateStudioStore, readUi, writeUi } from '../../store/templateStudioStore';
import PagesPanel from './PagesPanel';
import ContentEditorPanel from './ContentEditorPanel';
import SitePreviewPanel from './SitePreviewPanel';
import VersionHistory from './VersionHistory';
import VersionCompare from './VersionCompare';
import PublishModal from './PublishModal';
import DriveMediaSettings from './DriveMediaSettings';
import TemplateImageReview from './TemplateImageReview';
import { ink, muted, line, ConfirmModal } from './ui';
import GenerationProgressModal from './GenerationProgressModal';

const TABS = [['pages', 'Pages'], ['content', 'Content'], ['preview', 'Preview']];

/** Template workspace inside the app shell: My Sites live in the sidebar's Template Studio view; this page holds Pages | Content | live Preview. */
export default function TemplateStudio() {
  const { init, toast, dismissToast, site, stopPolling } = useTemplateStudioStore();
  const openVersions = useTemplateStudioStore((state) => state.openVersions);
  const { cancelPrompt, dismissCancelPrompt, confirmCancelJob, busy } = useTemplateStudioStore();
  const [publishOpen, setPublishOpen] = useState(false);
  const [tab, setTabState] = useState(() => (TABS.some(([id]) => id === readUi().tab) ? readUi().tab : 'preview'));
  const setTab = (id) => { writeUi({ tab: id }); setTabState(id); };

  // The root administrator opens someone else's site with /template-studio?site=<id>; the server decides whether that is allowed.
  const [searchParams] = useSearchParams();
  const requestedSite = searchParams.get('site');
  useEffect(() => {
    const store = useTemplateStudioStore.getState();
    if (requestedSite) {
      store.loadSites().then(() => store.selectSite(requestedSite));
    } else if (!store.sitesLoaded) init();
    return () => stopPolling();
  }, [init, stopPolling, requestedSite]);

  // While the AI is working on the site, the app's menu sidebar folds away so the preview gets the room. It is opened again afterwards,
  // but only if this closed it: a sidebar the owner closed themselves stays closed.
  const working = useTemplateStudioStore((state) => Boolean(state.job && !['completed', 'failed', 'cancelled'].includes(state.job.status)));
  const autoClosed = useRef(false);
  useEffect(() => {
    const store = useTemplateStudioStore.getState();
    if (working) {
      autoClosed.current = !store.appSidebarHidden;
      if (autoClosed.current) store.setAppSidebarHidden(true);
    } else if (autoClosed.current) {
      store.setAppSidebarHidden(false);
      autoClosed.current = false;
    }
  }, [working]);

  const show = (name) => (tab === name ? 'flex' : 'hidden lg:flex');

  return (
    <div className={`flex h-full min-h-0 flex-col overflow-hidden ${ink}`}>
      <header className={`flex shrink-0 items-center justify-between border-b ${line} px-4 py-2.5`}>
        <div className="flex items-center gap-2">
          <h1 className="truncate font-serif text-lg">{site ? site.name : 'Template Studio'}</h1>
        </div>
        <div className="flex items-center gap-3">
          {site?.branchOf ? <span className={`hidden items-center gap-1 rounded-full border ${line} bg-[#F3EFE5] px-2.5 py-0.5 text-[11px] sm:flex`}>Branch · {site.branchOf.name}</span> : null}
          <DriveMediaSettings />
          {site ? <button type="button" onClick={openVersions} className={`inline-flex items-center gap-1.5 rounded-md border ${line} bg-white px-2.5 py-1 text-xs ${ink} transition hover:bg-[#EFEBE1]`}><History className="h-3.5 w-3.5" />Version history</button> : null}
          {site ? <button type="button" onClick={() => setPublishOpen(true)} className="inline-flex items-center gap-1.5 rounded-md bg-[#5E7B5F] px-3 py-1 text-xs font-medium text-white transition hover:bg-[#4F6A50] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] focus-visible:ring-offset-1"><Globe className="h-3.5 w-3.5" />Publish</button> : null}
          {!site ? <span className={`hidden shrink-0 text-xs sm:block ${muted}`}>Pick a site from the sidebar</span> : null}
        </div>
      </header>

      <nav aria-label="Panels" className={`flex shrink-0 border-b ${line} lg:hidden`}>
        {TABS.map(([id, label]) => (
          <button key={id} type="button" onClick={() => setTab(id)} aria-pressed={tab === id} className={`flex-1 py-2 text-xs font-medium ${tab === id ? 'border-b-2 border-[#5E7B5F] text-[#2B2823]' : muted}`}>{label}</button>
        ))}
      </nav>

      <main className="flex min-h-0 flex-1">
        <PagesPanel className={show('pages')} />
        <ContentEditorPanel className={show('content')} />
        <SitePreviewPanel className={show('preview')} />
      </main>

      <VersionHistory />
      <VersionCompare />

      {toast ? (
        <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-5 z-[60] flex justify-center px-4">
          <div className={`pointer-events-auto flex max-w-md items-start gap-3 rounded-md border px-4 py-3 text-sm shadow-lg ${toast.type === 'error' ? 'border-[#E2DCCF] bg-[#FBF9F4] text-[#2B2823]' : toast.type === 'success' ? 'border-[#B8CBB9] bg-[#E8F0E8] text-[#33503A]' : `${line} bg-[#FBF9F4] ${ink}`}`}>
            <span className="min-w-0 break-words">{toast.message}</span>
            <button type="button" onClick={dismissToast} aria-label="Dismiss" className="shrink-0 opacity-60 hover:opacity-100"><X className="h-4 w-4" /></button>
          </div>
        </div>
      ) : null}
      <TemplateImageReview />
      {publishOpen && site ? <PublishModal site={site} working={working} onClose={() => { setPublishOpen(false); useTemplateStudioStore.getState().loadSites(); }} /> : null}
      <ConfirmModal
        open={cancelPrompt} danger zClass="z-[100]" busy={Boolean(busy?.cancel)} title="Stop this generation?" confirmLabel="Stop generation"
        message="Your website stays exactly as it is now. Nothing from this run will be saved."
        onClose={dismissCancelPrompt} onConfirm={confirmCancelJob}
      />
      <GenerationProgressModal />
    </div>
  );
}
