import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X } from 'lucide-react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { useSmartBack } from '../../hooks/useSmartBack';
import { StudioTopBar } from './StudioTopBar';
import { StudioConversationPanel, GENERATION_TIMELINE_STEPS } from './StudioConversationPanel';
import { StudioProgressiveSkeleton } from './StudioProgressiveSkeleton';
import { StudioLivePreview } from './StudioLivePreview';
import ProjectThemePanel from './ProjectThemePanel';
import { CodeWorkspace } from '../code-workspace/CodeWorkspace';
import { VersionHistory } from '../editor/VersionHistory';
import { VisualEditor } from '../visual-editor/VisualEditor';
import { useVisualEditorStore } from '../visual-editor/visualEditorStore';
import { useProjectStore } from '../../store/projectStore';
import { useEditorStore } from '../../store/editorStore';
import { useGenerationJobStore, FAILURE_TITLES } from '../../store/generationJobStore';
import { CloneMorePagesBanner } from './CloneMorePagesBanner';
import VisualReviewPanel from './VisualReviewPanel';
import GenerationNotice from '../../components/dashboard/GenerationNotice';
import { toast } from '../../store/toastStore';
import { useProjectHistoryStore, describeConflicts } from '../../store/projectHistoryStore';

export function StudioWorkspace() {
  const { id } = useParams();
  const [themeOpen, setThemeOpen] = useState(false);
  const navigate = useNavigate();
  const goBack = useSmartBack('/dashboard');

  const { fetchProject, currentProject, setCurrentProject, updateProject } = useProjectStore();
  const { viewMode, setViewMode, previewSize, setPreviewSize, resetEditor, openFile, setActiveFile } = useEditorStore();

  const {
    startJob,
    cancelJob,
    isGenerating: jobIsGenerating,
    progress: jobProgress,
    step: jobStep,
    stepName: jobStepName,
    jobStatus,
    jobResult,
    error: jobError,
    errorCode: jobErrorCode,
    validation: jobValidation,
    fetchConversation,
    rollbackToGeneration,
    conversationId,
    resetJob
  } = useGenerationJobStore();

  const [localGenerating, setLocalGenerating] = useState(false);
  const [localStep, setLocalStep] = useState(0);
  const [localStatusMessage, setLocalStatusMessage] = useState('Understanding your idea...');

  const isGenerating = jobIsGenerating || localGenerating;
  const setIsGenerating = setLocalGenerating;
  const currentStep = jobIsGenerating
    ? Math.min(GENERATION_TIMELINE_STEPS.length - 1, Math.floor(((jobProgress || 10) / 100) * GENERATION_TIMELINE_STEPS.length))
    : localStep;
  const setCurrentStep = setLocalStep;
  const setStatusMessage = setLocalStatusMessage;

  const [userPrompt, setUserPrompt] = useState('');
  const [isFeedOpen, setIsFeedOpen] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewKey, setPreviewKey] = useState(0);
  const [runtimeError, setRuntimeError] = useState(null);
  const runtimeErrorRef = useRef(null);
  const previewIdentity = JSON.stringify([id, previewKey, currentProject?.validation?.status, currentProject?.validation?.sourceHash, currentProject?.validation?.previewUrl, (currentProject?.files || []).map(({ path, content }) => ({ path, content }))]);
  const runtimeErrorMessage = runtimeError?.identity === previewIdentity ? runtimeError.message : '';
  const terminalJobError = jobError || (['failed', 'blocked'].includes(jobStatus) ? `Generation ${jobStatus}.` : '');
  const statusMessage = runtimeErrorMessage ? 'Preview runtime error. Review the error details.'
    : terminalJobError ? `Generation ${jobStatus === 'blocked' ? 'blocked' : 'failed'}. Review the error details.`
    : jobIsGenerating ? (jobStepName || 'AI Generation in progress...') : localStatusMessage;
  const [celebrationVisible, setCelebrationVisible] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const urlMode = searchParams.get('mode');
  // Any ?mode= (visual, editor, preview, screens, code), for example from "Visual Edit" on a Recents card, opens the
  // main Visual Editor with the full inspector (typography, colors, layout, spacing, border) and the layers panel.
  const isVisualEditorUrlMode = ['visual', 'editor', 'preview', 'screens', 'code'].includes(urlMode);
  const [sidePane, setSidePane] = useState('studio');
  const [mentionRequest, setMentionRequest] = useState(null);
  const [clearSelectionToken, setClearSelectionToken] = useState(0);
  const [selectedPreviewElement, setSelectedPreviewElement] = useState(null);
  const [visualEditorOpen, setVisualEditorOpen] = useState(() => {
    // Start the editor on the mode named in the URL. Without this the editor begins in Visual Edit and overwrites
    // ?mode=screens (or preview / code) in the address bar before it can read it, so those links never worked.
    if (isVisualEditorUrlMode) {
      useVisualEditorStore.getState().setActiveMode(urlMode === 'visual' ? 'editor' : urlMode);
    }
    return isVisualEditorUrlMode || viewMode === 'visual';
  });
  const [isOpeningVisualEditor, setIsOpeningVisualEditor] = useState(false);

  const handleOpenVisualEditor = (requestedMode = 'editor') => {
    // Used directly as an onClick handler in places, which passes the click event; only a known mode name is accepted.
    const targetMode = ['editor', 'preview', 'screens', 'code'].includes(requestedMode) ? requestedMode : 'editor';
    if (useVisualEditorStore?.getState?.()?.setActiveMode) {
      useVisualEditorStore.getState().setActiveMode(targetMode);
    }
    setIsOpeningVisualEditor(true);
    setVisualEditorOpen(true);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('mode', targetMode === 'editor' ? 'visual' : targetMode);
      window.history.replaceState(null, '', url.toString());
    } catch (e) {}
  };

  useEffect(() => {
    const handlePopState = () => {
      const mode = new URLSearchParams(window.location.search).get('mode');
      if (['visual', 'editor', 'preview', 'screens', 'code'].includes(mode)) {
        setVisualEditorOpen(true);
      } else {
        setVisualEditorOpen(false);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const abortControllerRef = useRef(null);

  useEffect(() => {
    setCelebrationVisible(false);
  }, [previewIdentity, isGenerating, terminalJobError]);

  useEffect(() => {
    if (!celebrationVisible) return;
    const timer = setTimeout(() => setCelebrationVisible(false), 4000);
    return () => clearTimeout(timer);
  }, [celebrationVisible]);

  // Load project on mount or parameter change
  useEffect(() => {
    if (id) {
      resetEditor();
      fetchProject(id)
        .then((project) => {
          if (project?.description) {
            setUserPrompt(project.description);
          }
          // If the project was just created and has files, show completed status
          setCurrentStep(GENERATION_TIMELINE_STEPS.length);
          setStatusMessage('Project loaded. Preparing preview...');
          if (project?.files && project.files.length > 0) {
            const defaultFile = project.files.find(f => f.path.endsWith('App.jsx')) || project.files[0];
            if (defaultFile) {
              setActiveFile(defaultFile.path);
              openFile(defaultFile);
            }
          }
        })
        .catch((err) => {
          console.error('Failed to load project in studio:', err);
          // Without the project nothing can be edited: say why, instead of leaving a prompt box that does nothing.
          const reason = err?.response?.data?.error?.message || err?.message || 'The project could not be loaded.';
          setStatusMessage(`This project could not be loaded: ${reason}`);
          toast.error(`This project could not be loaded. ${reason}`);
        });

      // Fetch stateful conversation history & generation lineage from backend
      fetchConversation(id);
    }
  }, [id, fetchProject, resetEditor, fetchConversation]);

  // Rollback to previous version (Undo)
  // Undo / redo of saved changes: one step of the project's unified history (AI edits, manual and visual saves, themes, restores alike).
  // Refused while an AI change is running (it would overwrite the step or fail late); a second click while a step is on its way does
  // nothing; a refusal says which files and lines overlapped, and nothing was changed.
  const historyStep = useProjectHistoryStore((state) => state.step);
  const historyStatus = useProjectHistoryStore((state) => state.status);
  const historyBusy = useProjectHistoryStore((state) => state.busy);
  const runHistoryStep = async (direction) => {
    if (!id) return;
    setCelebrationVisible(false);
    setStatusMessage(direction === 'undo' ? 'Undoing the last change...' : 'Redoing the change...');
    const res = await historyStep(id, direction, { blockedReason: isGenerating ? 'An AI change is running. Wait for it to finish, or stop it, before using undo or redo.' : null });
    if (res.skipped) return;
    if (res.ok && res.project) {
      setCurrentProject(res.project);
      setPreviewKey((k) => k + 1);
      setStatusMessage(`${direction === 'undo' ? 'Undid' : 'Redid'}: ${res.reversed?.label || 'the last change'}.`);
      if (conversationId) fetchConversation(conversationId);
      return;
    }
    const where = res.code === 'HISTORY_CONFLICT' ? describeConflicts(res.details) : '';
    setStatusMessage(`${res.message}${where ? ` (${where})` : ''}`);
  };
  const handleUndoLastChange = () => runHistoryStep('undo');
  const handleRedoLastChange = () => runHistoryStep('redo');

  // The history follows the open project: reset when another project opens, refreshed whenever its saved revision changes.
  const historyRefresh = useProjectHistoryStore((state) => state.refresh);
  const historyReset = useProjectHistoryStore((state) => state.reset);
  useEffect(() => { historyReset(id || null); }, [id, historyReset]);
  useEffect(() => { if (id) historyRefresh(id); }, [id, currentProject?.revision, jobStatus, historyRefresh]);

  // Rollback to a specific generation in history
  const handleRollbackGeneration = async (genId) => {
    if (!id || !genId) return;
    setCelebrationVisible(false);
    setLocalGenerating(true);
    setStatusMessage('Rolling back...');
    try {
      const res = await rollbackToGeneration(id, genId);
      if (res?.project) {
        setCurrentProject(res.project);
        setPreviewKey((k) => k + 1);
        setStatusMessage('Checkpoint restored.');
      } else {
        setStatusMessage(res?.error ? `Restore failed: ${res.error}` : 'Restore failed. Please try again.');
      }
    } catch (e) {
      console.warn('Rollback failed:', e);
      setStatusMessage('Rollback failed. Please try again.');
    } finally {
      setLocalGenerating(false);
    }
  };

  // React to background job completion when inside the editor
  useEffect(() => {
    if (jobStatus === 'completed' && jobResult?.project) {
      const p = jobResult.project;
      if (p._id === id || !id) {
        fetchProject(p._id).then(() => {
          setPreviewKey((k) => k + 1);
          setStatusMessage('Generation saved. Preparing preview...');
          setCelebrationVisible(false);
        }).catch(() => setStatusMessage('Generation saved. Refresh to load the latest project.'));
      }
    }
  }, [jobStatus, jobResult, id, fetchProject]);

  // Check if there was a pending prompt passed via session / navigation state
  useEffect(() => {
    const pendingPrompt = sessionStorage.getItem('veave_pending_prompt');
    if (pendingPrompt && currentProject) {
      sessionStorage.removeItem('veave_pending_prompt');
      setUserPrompt(pendingPrompt);
      if (!jobIsGenerating) {
        setCurrentStep(GENERATION_TIMELINE_STEPS.length);
        setStatusMessage('Project loaded. Preparing preview...');
      }
    }
  }, [currentProject, jobIsGenerating]);

  const handleStopGeneration = async () => {
    const cancelled = await cancelJob();
    if (cancelled === false) return;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setLocalGenerating(false);
    setStatusMessage('Generation stopped by user.');
  };

  // Natural language modification submission (Voice or Text) using persistent job
  const handleModificationSubmit = async (modificationText, chosenModel = 'Veave AI', uploadedFiles = [], options = {}) => {
    if (!modificationText.trim()) return;
    if (!currentProject?._id) {
      toast.error('The project is not loaded, so the AI cannot edit it. Reload the page; if it keeps failing, the project\'s files may be missing from storage.');
      return;
    }

    setCelebrationVisible(false);
    setStatusMessage(`Applying modification: "${modificationText.slice(0, 35)}..."`);

    try {
      const selectedElement = useVisualEditorStore.getState().selectedElement;
      // The part of the page the user selected is where an attached image goes, so the selection is always kept. It carries the project
      // revision the preview shows, so the server can tell when the project changed since the element was selected (Phase 3).
      const contextualSelection = selectedElement ? { ...selectedElement, revision: currentProject.revision ?? undefined } : selectedElement;
      await startJob({
        type: 'modify',
        projectId: currentProject._id,
        conversationId,
        prompt: modificationText.trim(),
        designSystem: currentProject.settings?.designSystem || 'Modern',
        model: chosenModel,
        uploadedFiles,
        viewingRoute: options?.viewingRoute,
        selectedElement: contextualSelection,
      });
    } catch (err) {
      console.error('Modification failed to start:', err);
      setStatusMessage('Failed to apply modification. Please try again.');
    }
  };

  // "Clone the next pages": a re-crawl job on THIS project. The server builds only the pages the project lacks and adds them.
  const handleCloneMorePages = async (count) => {
    if (!currentProject?._id) return;
    setCelebrationVisible(false);
    setStatusMessage(`Cloning the next ${count} page(s) from the real website...`);
    try {
      await startJob({
        type: 'modify',
        projectId: currentProject._id,
        conversationId,
        prompt: `Clone the next ${count} pages from the real website and add them to this project.`,
        designSystem: currentProject.settings?.designSystem || 'Modern',
        model: 'Veave AI',
        recrawlSite: true,
        recrawlMaxPages: count,
      });
    } catch (err) {
      console.error('Cloning more pages failed to start:', err);
      setStatusMessage('Failed to start cloning the next pages. Please try again.');
    }
  };

  const handlePreviewError = useCallback((previewError) => {
    if (previewError?.previewKey !== previewKey) return;
    const message = String(previewError?.message || 'Unknown preview runtime error');
    runtimeErrorRef.current = previewIdentity;
    setRuntimeError({ identity: previewIdentity, message });
    setCelebrationVisible(false);
    setStatusMessage('Preview runtime error. Review the error details.');
  }, [previewIdentity, previewKey]);

  const handlePreviewRendered = useCallback(() => {
    if (runtimeErrorRef.current === previewIdentity || terminalJobError || isGenerating) return;
    setStatusMessage('Preview rendered.');
    if (jobStatus === 'completed') setCelebrationVisible(true);
  }, [previewIdentity, terminalJobError, isGenerating, jobStatus]);

  const handleClarificationStyle = async (styleName) => {
    handleModificationSubmit(`Adopt a ${styleName.toLowerCase()} visual style with appropriate typography and spacing.`);
  };

  const handleDirectTextUpdate = async (oldText, newText) => {
    if (!currentProject?.files || !oldText || !newText || oldText === newText) return;
    const updatedFiles = currentProject.files.map((f) => {
      if (f.path.endsWith('App.jsx') && f.content && f.content.includes(oldText)) {
        return { ...f, content: f.content.replace(oldText, newText) };
      }
      return f;
    });
    try {
      if (updateProject && currentProject._id) {
        await updateProject(currentProject._id, { files: updatedFiles });
      }
      setCurrentProject({ ...currentProject, files: updatedFiles });
      setPreviewKey((k) => k + 1);
    } catch (e) {
      console.warn('Failed to persist direct text edit:', e);
    }
  };

  // An element was clicked (or deselected) in the preview while the Visual Edit tab is active: remember it as the
  // selection sent with the next request and mention it in the prompt box.
  const handleElementSelected = useCallback((element) => {
    try {
      useVisualEditorStore.getState().setSelectedElement(element ? { ...element, tag: element.tagName } : null);
    } catch (e) {}
    setSelectedPreviewElement(element || null);
    if (element) {
      const text = String(element.text || '').replace(/\s+/g, ' ').trim();
      const label = text ? ` "${text.length > 40 ? `${text.slice(0, 40)}...` : text}"` : '';
      setMentionRequest({ id: Date.now(), text: `[<${element.tagName}>${label}] ` });
      setIsFeedOpen(true);
    } else {
      setMentionRequest({ id: Date.now(), text: '' });
    }
  }, []);

  const handleSidePaneChange = (pane) => {
    setSidePane(pane);
    if (pane !== 'visual') { setClearSelectionToken((t) => t + 1); handleElementSelected(null); }
  };

  const handleVisualElementAiPrompt = (promptText) => {
    setUserPrompt(promptText);
    setIsFeedOpen(true);
  };

  const handleOpenFile = (filePath) => {
    if (!filePath) return;
    const file = currentProject?.files?.find((f) => f.path === filePath) || { path: filePath };
    setActiveFile(filePath);
    openFile(file);
    if (viewMode === 'preview') {
      setViewMode('split');
    }
  };

  const files = currentProject?.files || [];
  const tokensFile = files.find((f) => f.path.endsWith('tokens.json'));
  let tokens = null;
  try {
    if (tokensFile) tokens = JSON.parse(tokensFile.content);
  } catch (e) {}

  if (visualEditorOpen) {
    return (
      <VisualEditor
        project={currentProject}
        onBack={() => {
          setIsOpeningVisualEditor(false);
          setVisualEditorOpen(false);
          try {
            const url = new URL(window.location.href);
            url.searchParams.delete('mode');
            window.history.replaceState(null, '', url.toString());
          } catch (e) {}
          goBack();
        }}
      />
    );
  }

  return (
    <div className="h-screen w-screen overflow-hidden bg-white flex flex-col font-sans">
      {/* 1. Main Studio Top Bar */}
      <StudioTopBar
        previewSize={previewSize}
        setPreviewSize={setPreviewSize}
        viewMode={viewMode}
        setViewMode={setViewMode}
        onRefresh={() => setPreviewKey((k) => k + 1)}
        onOpenHistory={() => setHistoryOpen(true)}
        isGenerating={isGenerating}
        themeOpen={themeOpen}
        onToggleTheme={() => { if (!themeOpen) setIsFeedOpen(false); setThemeOpen((open) => !open); }}
      />

      <GenerationNotice />

      {(runtimeErrorMessage || terminalJobError) && (
        <section aria-label="Studio validation and errors" className="shrink-0 max-h-52 overflow-auto border-b border-zinc-200 bg-zinc-50 px-4 py-3 text-xs select-text">
          <div role="alert" className="relative rounded-lg border border-red-200 bg-red-50 p-3 pr-9 text-red-800">
            <button
              type="button"
              onClick={() => { setRuntimeError(null); if (terminalJobError) resetJob(); }}
              className="absolute top-2 right-2 p-1 rounded-md text-red-400 hover:text-red-700 hover:bg-red-100 cursor-pointer"
              title="Dismiss"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
            {terminalJobError && <><p className="font-semibold">{FAILURE_TITLES[jobErrorCode] || `Generation ${jobStatus === 'blocked' ? 'blocked' : 'failed'}`}</p><pre className="whitespace-pre-wrap break-words font-mono mt-1">{typeof terminalJobError === 'string' ? terminalJobError : JSON.stringify(terminalJobError, null, 2)}</pre></>}
            {runtimeErrorMessage && <><p className="font-semibold mt-1">Preview runtime error</p><pre className="whitespace-pre-wrap break-words font-mono mt-1">{runtimeErrorMessage}</pre></>}
          </div>
        </section>
      )}

      {/* 2. Middle Content Area: Canvas on Left/Center + Prompt Agent Panel on Right */}
      <div className="flex-1 flex overflow-hidden min-h-0 relative">
        {/* Central Workspace Canvas */}
        <div className="flex-1 flex overflow-hidden min-w-0 bg-[#FAFBFD] relative">
          {/* Progressive Skeleton when actively generating new layout */}
          {isGenerating && files.length === 0 ? (
            <StudioProgressiveSkeleton
              progress={jobProgress}
              currentStepName={statusMessage}
            />
          ) : viewMode === 'split' ? (
            <div className="flex-1 flex h-full overflow-hidden">
              <div className="flex-1 h-full min-w-0">
                <StudioLivePreview
                  files={files}
                  validation={currentProject?.validation}
                  previewSize={previewSize}
                  onTextUpdate={handleDirectTextUpdate}
                  onAskAiForElement={handleVisualElementAiPrompt}
                  onOpenVisualEdit={handleOpenVisualEditor}
                  onPreviewError={handlePreviewError}
                  onPreviewRendered={handlePreviewRendered}
                  isOpeningVisualEditor={isOpeningVisualEditor}
                  isGenerating={isGenerating}
                  previewKey={previewKey}
                  projectId={currentProject?._id}
                  inspectionEnabled={sidePane === 'visual'}
                  onElementSelected={handleElementSelected}
                clearSelectionToken={clearSelectionToken}
                />
              </div>
              <div className="w-1 bg-zinc-200 cursor-col-resize shrink-0" />
              <div className="flex-1 flex h-full min-w-0 bg-white overflow-hidden">
                <CodeWorkspace
                  showToolbar={false}
                  embedded={true}
                  projectId={currentProject?._id || id}
                  project={currentProject}
                  onBack={() => setViewMode('preview')}
                  onSwitchMode={(mode) => {
                    if (mode === 'editor') handleOpenVisualEditor();
                    else setViewMode(mode);
                  }}
                  initialFiles={files}
                  projectName={currentProject?.name}
                  onFilesChange={(newFiles) => {
                    if (setCurrentProject && currentProject) {
                      setCurrentProject({ ...currentProject, files: newFiles });
                    }
                  }}
                />
              </div>
            </div>
          ) : viewMode === 'code' ? (
            <div className="flex-1 h-full min-w-0 bg-[#FAFBFD] overflow-hidden">
              <CodeWorkspace
                showToolbar={false}
                embedded={true}
                projectId={currentProject?._id || id}
                project={currentProject}
                onBack={() => setViewMode('preview')}
                onSwitchMode={(mode) => {
                  if (mode === 'editor' || mode === 'screens') {
                    handleOpenVisualEditor(mode);
                  } else {
                    setViewMode(mode);
                  }
                }}
                initialFiles={files}
                projectName={currentProject?.name}
                onFilesChange={(newFiles) => {
                  if (setCurrentProject && currentProject) {
                    setCurrentProject({ ...currentProject, files: newFiles });
                  }
                }}
              />
            </div>
          ) : (
            <div className="flex-1 h-full min-w-0">
              <StudioLivePreview
                files={files}
                validation={currentProject?.validation}
                previewSize={previewSize}
                onTextUpdate={handleDirectTextUpdate}
                onAskAiForElement={handleVisualElementAiPrompt}
                onOpenVisualEdit={handleOpenVisualEditor}
                onPreviewError={handlePreviewError}
                onPreviewRendered={handlePreviewRendered}
                isOpeningVisualEditor={isOpeningVisualEditor}
                isGenerating={isGenerating}
                previewKey={previewKey}
                projectId={currentProject?._id}
                inspectionEnabled={sidePane === 'visual'}
                onElementSelected={handleElementSelected}
                clearSelectionToken={clearSelectionToken}
              />
            </div>
          )}

          <CloneMorePagesBanner projectId={currentProject?._id} isGenerating={isGenerating} onConfirm={handleCloneMorePages} />

          {/* Celebration Toast when Generation Completes */}
          {celebrationVisible && !runtimeErrorMessage && !terminalJobError && !isGenerating && (
            <div className="absolute top-6 left-1/2 -translate-x-1/2 z-40 bg-zinc-900 text-white px-5 py-2.5 rounded-full shadow-2xl border border-white/20 flex items-center gap-2.5 text-xs font-bold animate-in fade-in zoom-in-95 duration-300">
              <span className="text-base">🎉</span>
              <span>Your interface is ready. Try scrolling and clicking components!</span>
            </div>
          )}
        </div>

        {/* Theme panel: takes its own column, so the preview shrinks instead of being covered */}
        {themeOpen && currentProject?._id && !isGenerating ? <ProjectThemePanel projectId={currentProject._id} onClose={() => setThemeOpen(false)} /> : null}

        {/* An edit held unsaved by the visual check waits for the owner's decision (renders nothing otherwise) */}
        <VisualReviewPanel />

        {/* Right AI Designer & Prompt Agent Panel (Conversation Feed + Integrated Prompt Bar) */}
        <StudioConversationPanel
          prompt={userPrompt}
          isGenerating={isGenerating}
          currentStep={currentStep}
          statusMessage={statusMessage}
          onSelectClarification={handleClarificationStyle}
          components={files.filter((f) => f.path.endsWith('.jsx'))}
          files={files}
          tokens={tokens}
          isOpen={isFeedOpen}
          setIsOpen={setIsFeedOpen}
          onSubmitPrompt={handleModificationSubmit}
          onStopGeneration={handleStopGeneration}
          onUndo={handleUndoLastChange}
          onRedo={handleRedoLastChange}
          history={{ canUndo: Boolean(historyStatus?.canUndo), canRedo: Boolean(historyStatus?.canRedo), busy: historyBusy, blocked: isGenerating, undoLabel: historyStatus?.undo?.label || '', redoLabel: historyStatus?.redo?.label || '' }}
          onRollback={handleRollbackGeneration}
          onOpenFile={handleOpenFile}
          sidePane={sidePane}
          onSidePaneChange={handleSidePaneChange}
          selectedElement={selectedPreviewElement}
          mentionRequest={mentionRequest}
          onOpenFullEditor={() => handleOpenVisualEditor('editor')}
        />
      </div>

      {/* Version History Modal */}
      {currentProject?._id && (
        <VersionHistory
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          projectId={currentProject._id}
        />
      )}
    </div>
  );
}

export default StudioWorkspace;
