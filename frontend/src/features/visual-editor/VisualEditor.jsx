import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useSmartBack } from '../../hooks/useSmartBack';
import { usePreview } from '../../hooks/usePreview';
import { guardWindowMessages, framesOfThisPage } from '../../utils/frameSecurity';
import { useVisualEditorStore } from './visualEditorStore';
import { EditorToolbar } from './EditorToolbar';
import { PreviewCanvas } from './PreviewCanvas';
import { InspectorPanel } from './InspectorPanel';
import { ElementSelector } from './ElementSelector';
import { PreviewMode } from './PreviewMode';
import { ScreensMode } from './ScreensMode';
import { CodeWorkspace } from '../code-workspace/CodeWorkspace';
import { ShareModal } from '../share/ShareModal';
import { projectService } from '../../services/projectService';
import { useProjectStore } from '../../store/projectStore';

function getFilesFingerprint(files) {
  return JSON.stringify(
    (files || [])
      .map(({ path, content }) => ({ path, content: content || '' }))
      .sort((a, b) => a.path.localeCompare(b.path))
  );
}

export function VisualEditor({ project, onBack }) {
  const goBack = useSmartBack('/dashboard');
  const iframeRef = useRef(null);
  const { currentProject, setCurrentProject, updateProject } = useProjectStore();
  // Use the server-precompiled preview when it matches the saved source (fast open); it carries the same selection
  // script as a browser compile. Never the built bundle, which cannot be inspected. Unsaved edits compile locally.
  const { previewHtml, buildPreview } = usePreview({ projectId: (project || currentProject)?._id || null, skipBuiltPreview: true });

  // Leaving the editor first saves anything still unsaved (and waits for it), so the last change is never lost.
  const flushUnsavedRef = useRef(async () => {});
  const handleBack = useCallback(async () => {
    try {
      await flushUnsavedRef.current();
    } catch (err) {
      console.warn('Saving before leaving failed:', err);
    }
    if (onBack) {
      onBack();
    } else {
      goBack();
    }
  }, [onBack, goBack]);

  const activeProject = project || currentProject;
  const files = activeProject?.files || [];

  const {
    activeMode,
    setActiveMode,
    selectedElement,
    setSelectedElement,
    setSaveStatus,
    resetDirty,
  } = useVisualEditorStore();

  const [isBuilding, setIsBuilding] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // Code mode: the embedded code workspace reports whether it has unsaved edits and exposes a save function.
  const [codeStatus, setCodeStatus] = useState({ isDirty: false, isSaving: false });
  const [codeSavedOnce, setCodeSavedOnce] = useState(false);
  const codeSaveRef = useRef(null);
  const codeDirtyRef = useRef(false);
  const handleCodeStatus = useCallback((status) => {
    codeDirtyRef.current = status.isDirty;
    setCodeStatus(status);
    if (status.isSaving) setCodeSavedOnce(true);
  }, []);
  const handleSaveCode = useCallback(() => codeSaveRef.current?.save(), []);
  const [shareOpen, setShareOpen] = useState(false);
  const [publishSuccessOpen, setPublishSuccessOpen] = useState(false);

  // Synchronize activeMode with browser URL ?mode= parameter smoothly
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      const targetParam = activeMode === 'editor' ? 'visual' : activeMode;
      if (url.searchParams.get('mode') !== targetParam) {
        url.searchParams.set('mode', targetParam);
        window.history.replaceState(null, '', url.toString());
      }
    } catch (e) {}
  }, [activeMode]);

  // Initialize activeMode from URL on mount and handle browser back/forward buttons
  useEffect(() => {
    const syncFromUrl = () => {
      try {
        const url = new URL(window.location.href);
        const modeParam = url.searchParams.get('mode');
        if (modeParam) {
          const mappedMode = modeParam === 'visual' ? 'editor' : modeParam;
          if (['editor', 'preview', 'screens', 'code'].includes(mappedMode)) {
            setActiveMode(mappedMode);
          }
        }
      } catch (e) {}
    };

    syncFromUrl();
    window.addEventListener('popstate', syncFromUrl);
    return () => window.removeEventListener('popstate', syncFromUrl);
  }, [setActiveMode]);

  // Track pending text and style modifications to persist to files
  const pendingEditsRef = useRef([]);
  const handleSaveRef = useRef(null);
  const autoSaveTimerRef = useRef(null);
  const deferredPreviewBuildRef = useRef(false);

  // Edits are NOT saved on a timer: the change stays "unsaved" until the user clicks Save (or presses Ctrl+S). It is
  // still saved when they leave the editor or switch mode, so nothing is lost. Kept as a hook point for the edit handlers.
  const triggerVisualAutoSave = useCallback(() => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }, []);

  // Listen for iframe readiness messages
  useEffect(() => {
    const handleWindowMessage = (e) => {
      if (!e.data) return;
      if (e.data.type === 'preview-rendered' || e.data.type === 'dom-tree-ready') {
        setIsBuilding(false);
      }
    };
    return guardWindowMessages(framesOfThisPage, handleWindowMessage);
  }, []);

  // Compile preview HTML on initial load or files change
  const filesFingerprint = React.useMemo(
    () => getFilesFingerprint(files),
    [files]
  );

  useEffect(() => {
    if (!files || files.length === 0) return;

    // Visual edits are already applied to the live iframe. Replacing srcDoc here
    // would reset the whole site, including its route, scroll, and selected element.
    if (activeMode === 'editor' && previewHtml) {
      deferredPreviewBuildRef.current = true;
      setIsBuilding(false);
      return;
    }

    setIsBuilding(true);
    const timer = setTimeout(() => {
      buildPreview(files);
    }, 60);

    // Timeout safety fallback to ensure canvas unlocks smoothly
    const safetyTimer = setTimeout(() => {
      setIsBuilding(false);
    }, 1200);

    return () => {
      clearTimeout(timer);
      clearTimeout(safetyTimer);
    };
  }, [filesFingerprint]);

  // Ensure preview is built when switching to preview or screens mode
  useEffect(() => {
    const isReadOnlyPreview = activeMode === 'preview' || activeMode === 'screens';
    if (isReadOnlyPreview && files.length > 0 && (!previewHtml || deferredPreviewBuildRef.current)) {
      deferredPreviewBuildRef.current = false;
      setIsBuilding(true);
      buildPreview(files);
    }
  }, [activeMode, files, previewHtml, buildPreview]);

  // Handle postMessage to iframe helper
  const postToIframe = useCallback((msg) => {
    if (iframeRef.current?.contentWindow) {
      iframeRef.current.contentWindow.postMessage(msg, '*');
    }
  }, []);

  // Listen for iframe ready ref
  const handleIframeReady = useCallback((iframeEl) => {
    iframeRef.current = iframeEl;
  }, []);

  // Visual modification dispatchers
  const handleApplyStyle = (property, value) => {
    postToIframe({
      type: 'apply-visual-style',
      elementId: selectedElement?.elementId,
      property,
      value,
    });
    pendingEditsRef.current.push({
      type: 'style',
      selector: selectedElement?.selector,
      property,
      value,
    });
    useVisualEditorStore.getState().updateElementStyle(property, value);
    triggerVisualAutoSave();
  };

  const handleApplyText = (newText) => {
    postToIframe({
      type: 'apply-visual-text',
      elementId: selectedElement?.elementId,
      text: newText,
    });
    if (selectedElement?.text) {
      pendingEditsRef.current.push({
        type: 'text',
        oldText: selectedElement.text,
        newText,
        sourceFile: selectedElement.sourceExact ? selectedElement.sourceFile : undefined,
      });
    }
    useVisualEditorStore.getState().updateElementText(newText);
    triggerVisualAutoSave();
  };

  const handleApplyAttribute = (attr, value) => {
    const oldVal = selectedElement?.attributes?.[attr] || '';
    postToIframe({
      type: 'apply-visual-attribute',
      elementId: selectedElement?.elementId,
      attr,
      value,
    });
    if (oldVal && oldVal !== value) {
      pendingEditsRef.current.push({
        type: 'attribute',
        attr,
        oldVal,
        newVal: value,
        sourceFile: selectedElement?.sourceFile,
        sourceLine: selectedElement?.sourceLine,
      });
    }
    useVisualEditorStore.getState().updateElementAttribute(attr, value);
    triggerVisualAutoSave();
  };

  const handleDeleteElement = () => {
    if (selectedElement) {
      const elId = selectedElement.elementId;
      postToIframe({
        type: 'delete-visual-element',
        elementId: elId,
      });
      useVisualEditorStore.getState().recordAction({
        type: 'delete',
        elementId: elId,
        tag: selectedElement.tagName,
        text: selectedElement.text,
        selector: selectedElement.selector,
      });
      setSelectedElement(null);
      triggerVisualAutoSave();
    }
  };

  const handleDuplicateElement = () => {
    postToIframe({
      type: 'duplicate-visual-element',
      elementId: selectedElement?.elementId,
    });
    triggerVisualAutoSave();
  };

  const handleSelectParent = () => {
    postToIframe({ type: 'select-parent-element' });
  };

  // Select a whole component / section by its stable ID, or the component around the current selection.
  const handleSelectComponent = (componentId) => {
    if (componentId) postToIframe({ type: 'select-component', componentId });
  };

  const handleSelectParentComponent = () => {
    postToIframe({ type: 'select-parent-component' });
  };

  const handleSelectAncestor = (item) => {
    if (item && item !== '...') {
      postToIframe({ type: 'select-ancestor-tag', tag: item });
    } else {
      handleSelectParent();
    }
  };

  const handleUndo = useCallback((action) => {
    if (!action) return;
    if (action.type === 'style') {
      postToIframe({
        type: 'apply-visual-style',
        elementId: action.elementId,
        property: action.property,
        value: action.prevVal !== undefined ? action.prevVal : '',
      });
    } else if (action.type === 'text') {
      postToIframe({
        type: 'apply-visual-text',
        elementId: action.elementId,
        text: action.prevVal || '',
      });
    } else if (action.type === 'attribute') {
      postToIframe({
        type: 'apply-visual-attribute',
        elementId: action.elementId,
        attr: action.attribute,
        value: action.prevVal || '',
      });
    } else if (action.type === 'delete') {
      postToIframe({
        type: 'restore-visual-element',
        elementId: action.elementId,
      });
    } else if (action.type === 'badge') {
      postToIframe({
        type: 'delete-visual-element',
        elementId: action.badgeElementId,
      });
      if (selectedElement?.elementId === action.badgeElementId) {
        setSelectedElement(null);
      }
    }
  }, [postToIframe, selectedElement, setSelectedElement]);

  const handleRedo = useCallback((action) => {
    if (!action) return;
    if (action.type === 'style') {
      postToIframe({
        type: 'apply-visual-style',
        elementId: action.elementId,
        property: action.property,
        value: action.newVal,
      });
    } else if (action.type === 'text') {
      postToIframe({
        type: 'apply-visual-text',
        elementId: action.elementId,
        text: action.newVal,
      });
    } else if (action.type === 'attribute') {
      postToIframe({
        type: 'apply-visual-attribute',
        elementId: action.elementId,
        attr: action.attribute,
        value: action.newVal,
      });
    } else if (action.type === 'delete') {
      postToIframe({
        type: 'delete-visual-element',
        elementId: action.elementId,
      });
      if (selectedElement?.elementId === action.elementId) {
        setSelectedElement(null);
      }
    } else if (action.type === 'badge') {
      postToIframe({
        type: 'restore-visual-element',
        elementId: action.badgeElementId,
      });
    }
  }, [postToIframe, selectedElement, setSelectedElement]);

  const handleUndoTrigger = useCallback(() => {
    const action = useVisualEditorStore.getState().undo();
    if (action) handleUndo(action);
    triggerVisualAutoSave();
  }, [handleUndo, triggerVisualAutoSave]);

  const handleRedoTrigger = useCallback(() => {
    const action = useVisualEditorStore.getState().redo();
    if (action) handleRedo(action);
    triggerVisualAutoSave();
  }, [handleRedo, triggerVisualAutoSave]);

  // Persist visual changes directly to backend database (MongoDB Project & ProjectFile)
  const handleSave = useCallback(async () => {
    if (!activeProject?._id) return;
    setIsSaving(true);
    setSaveStatus('saving');

    try {
      const baseFiles = (currentProject?.files && currentProject.files.length > 0) ? currentProject.files : files;
      let updatedFiles = [...baseFiles];

      // Retrieve currently active history slice
      const { history, historyIndex } = useVisualEditorStore.getState();
      const activeHistory = history.slice(0, historyIndex + 1);

      // 1. Group style edits by selector and append to index.css
      const styleEditsBySelector = {};
      activeHistory.forEach((action) => {
        if (action.type === 'style' && action.selector && action.property && action.newVal !== undefined) {
          if (!styleEditsBySelector[action.selector]) {
            styleEditsBySelector[action.selector] = {};
          }
          const kebab = action.property.replace(/([A-Z])/g, '-$1').toLowerCase();
          styleEditsBySelector[action.selector][kebab] = action.newVal;
        }
      });
      pendingEditsRef.current.forEach((edit) => {
        if (edit.type === 'style' && edit.selector && edit.property && edit.value !== undefined) {
          if (!styleEditsBySelector[edit.selector]) {
            styleEditsBySelector[edit.selector] = {};
          }
          const kebab = edit.property.replace(/([A-Z])/g, '-$1').toLowerCase();
          styleEditsBySelector[edit.selector][kebab] = edit.value;
        }
      });

      const selectorKeys = Object.keys(styleEditsBySelector);
      if (selectorKeys.length > 0) {
        let cssRules = '/* [VEAVE Visual Editor Overrides] */\n';
        selectorKeys.forEach((sel) => {
          cssRules += `${sel} {\n`;
          Object.entries(styleEditsBySelector[sel]).forEach(([prop, val]) => {
            cssRules += `  ${prop}: ${val} !important;\n`;
          });
          cssRules += '}\n';
        });

        const overrideHeader = '/* [VEAVE Visual Editor Overrides] */';
        let foundCss = false;
        updatedFiles = updatedFiles.map((f) => {
          if (f.path.endsWith('index.css') || f.path.endsWith('App.css')) {
            foundCss = true;
            const originalWithoutOverrides = (f.content || '').split(overrideHeader)[0].trimEnd();
            return {
              ...f,
              content: originalWithoutOverrides ? `${originalWithoutOverrides}\n\n${cssRules}` : cssRules
            };
          }
          return f;
        });
        if (!foundCss) {
          updatedFiles.push({
            path: 'src/index.css',
            content: cssRules
          });
        }
      }

      // 2. Insert badges near their target elements in source files
      const allBadgeEdits = [
        ...activeHistory.filter(a => a.type === 'badge'),
        ...pendingEditsRef.current.filter(p => p.type === 'badge')
      ];
      allBadgeEdits.forEach((edit) => {
        if (edit.text) {
          const colorClasses = {
            indigo: 'bg-[#6366F1]/20 text-[#818cf8] border border-[#6366F1]/40',
            emerald: 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40',
            amber: 'bg-amber-500/20 text-amber-400 border border-amber-500/40',
            rose: 'bg-rose-500/20 text-rose-400 border border-rose-500/40',
            zinc: 'bg-zinc-800 text-zinc-300 border border-zinc-700'
          };
          const cls = colorClasses[edit.color] || colorClasses.indigo;
          const badgeJSX = `<span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold tracking-wide select-none ${cls}">${edit.text}</span>`;

          if (edit.targetText) {
            let badgeInserted = false;
            updatedFiles = updatedFiles.map((f) => {
              if (!badgeInserted && f.content && f.content.includes(edit.targetText)) {
                badgeInserted = true;
                return { ...f, content: f.content.replace(edit.targetText, `${edit.targetText} ${badgeJSX}`) };
              }
              return f;
            });
          }
        }
      });

      // 3. Apply text replacements or deletions to the source files
      const allTextEdits = [
        ...activeHistory.filter(a => a.type === 'text'),
        ...pendingEditsRef.current.filter(p => p.type === 'text')
      ];
      allTextEdits.forEach((edit) => {
        const oldT = edit.prevVal || edit.oldText;
        const newT = edit.newVal || edit.newText;
        if (oldT && newT && oldT !== newT) {
          let replaced = false;
          // The element's own file (known exactly from the component identity) first, then any file with the text.
          const owner = edit.sourceFile && updatedFiles.find((f) => f.path === edit.sourceFile && f.content && f.content.includes(oldT));
          if (owner) {
            replaced = true;
            updatedFiles = updatedFiles.map((f) => (f.path === owner.path ? { ...f, content: f.content.replace(oldT, newT) } : f));
          }
          updatedFiles = updatedFiles.map((f) => {
            if (!replaced && f.content && f.content.includes(oldT)) {
              replaced = true;
              return { ...f, content: f.content.replace(oldT, newT) };
            }
            return f;
          });
        }
      });

      const allDeleteEdits = [
        ...activeHistory.filter(a => a.type === 'delete'),
        ...pendingEditsRef.current.filter(p => p.type === 'delete')
      ];
      allDeleteEdits.forEach((edit) => {
        const textToRemove = (edit.text || '').trim();
        if (textToRemove && textToRemove.length > 1) {
          updatedFiles = updatedFiles.map((f) => {
            if (f.content && f.content.includes(textToRemove)) {
              const lines = f.content.split('\n');
              const filtered = lines.filter(l => !l.includes(textToRemove));
              return { ...f, content: filtered.join('\n') };
            }
            return f;
          });
        }
      });

      // 4. Apply attribute changes (e.g. image src, button href, alt) to project files
      const allAttrEdits = [
        ...activeHistory.filter(a => a.type === 'attribute'),
        ...pendingEditsRef.current.filter(p => p.type === 'attribute')
      ];
      allAttrEdits.forEach((edit) => {
        const oldV = edit.oldVal || edit.prevVal;
        const newV = edit.newVal;
        if (oldV && newV && oldV !== newV) {
          // The selected element's source file is a guess (components outside a short list resolve to src/App.jsx), so
          // try the declared file first and then any source file that really contains the old value.
          const isSource = (f) => f.content && f.encoding !== 'base64' && f.content.includes(oldV);
          const declared = updatedFiles.find((f) => edit.sourceFile && f.path === edit.sourceFile && isSource(f));
          const target = declared || updatedFiles.find((f) => /^src\//.test(f.path) && isSource(f)) || updatedFiles.find(isSource);
          if (target) {
            updatedFiles = updatedFiles.map((f) => (f.path === target.path ? { ...f, content: f.content.replace(oldV, newV) } : f));
          }
        }
      });

      // Persist directly to backend database (auto-creates a version snapshot)
      if (updateProject) {
        await updateProject(activeProject._id, { files: updatedFiles, versionLabel: 'Visual Editor Auto-save' });
      } else {
        await projectService.updateProject(activeProject._id, { files: updatedFiles, versionLabel: 'Visual Editor Auto-save' });
        if (setCurrentProject) {
          setCurrentProject({ ...activeProject, files: updatedFiles });
        }
      }

      setSaveStatus('saved');
      pendingEditsRef.current = [];
      resetDirty();
    } catch (err) {
      console.error('Failed to save visual edits to database:', err);
      setSaveStatus('idle');
    } finally {
      setIsSaving(false);
    }
  }, [activeProject, currentProject, files, updateProject, setCurrentProject, setSaveStatus, resetDirty]);

  handleSaveRef.current = handleSave;

  // Save whatever is pending, in whichever mode the user is in: Visual Edit changes, or edited code files.
  flushUnsavedRef.current = async () => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    const visualDirty = useVisualEditorStore.getState().isDirty || pendingEditsRef.current.length > 0;
    if (visualDirty && handleSaveRef.current) await handleSaveRef.current();
    await codeSaveRef.current?.save();
  };

  // Closing the tab or reloading: start a save right away and let the browser ask before leaving while changes are unsaved.
  useEffect(() => {
    const onBeforeUnload = (e) => {
      const visualDirty = useVisualEditorStore.getState().isDirty || pendingEditsRef.current.length > 0;
      if (!visualDirty && !codeDirtyRef.current) return;
      flushUnsavedRef.current().catch(() => {});
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Automatically flush any unsaved visual edits when leaving Visual mode or unmounting
  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
      const { isDirty: dirtyNow } = useVisualEditorStore.getState();
      if ((dirtyNow || pendingEditsRef.current.length > 0) && activeProject?._id) {
        if (handleSaveRef.current) {
          handleSaveRef.current();
        }
      }
    };
  }, [activeMode, activeProject?._id]);

  // Global Keyboard shortcuts for Visual Edit mode (Undo: Ctrl+Z, Redo: Ctrl+Shift+Z / Ctrl+Y, Save: Ctrl+S)
  useEffect(() => {
    if (activeMode !== 'editor') return;

    const handleKeyDown = (e) => {
      const activeTag = document.activeElement?.tagName?.toLowerCase();
      const isInput = ['input', 'textarea', 'select'].includes(activeTag) || document.activeElement?.isContentEditable;
      if (isInput) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedoTrigger();
        } else {
          handleUndoTrigger();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedoTrigger();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSave();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeMode, handleUndoTrigger, handleRedoTrigger, handleSave]);

  const handlePublish = () => {
    setPublishSuccessOpen(true);
  };

  return (
    <div className="h-screen w-screen overflow-hidden bg-white flex flex-col font-sans select-none relative">
      {/* 1. Top Editor Toolbar */}
      <EditorToolbar
        projectName={activeProject?.name || 'My Website'}
        onBack={handleBack}
        onSave={handleSave}
        onShare={() => setShareOpen(true)}
        onPublish={handlePublish}
        onUndo={handleUndoTrigger}
        onRedo={handleRedoTrigger}
        isSaving={isSaving}
        codeSave={{ isDirty: codeStatus.isDirty, isSaving: codeStatus.isSaving, saved: codeSavedOnce, onSave: handleSaveCode }}
      />

      {/* 2. Middle Content Workspace Area */}
      <div className="flex-1 flex overflow-hidden min-h-0 relative">
        {activeMode === 'preview' ? (
          /* Preview Mode */
          <PreviewMode
            previewHtml={previewHtml}
            isBuilding={isBuilding}
          />
        ) : activeMode === 'screens' ? (
          /* Screens Mode */
          <ScreensMode
            previewHtml={previewHtml}
          />
        ) : activeMode === 'code' ? (
          /* Code Mode (Interactive IDE embedded directly into the workspace) */
          <CodeWorkspace
            showToolbar={false}
            embedded={true}
            projectId={activeProject?._id}
            project={activeProject}
            initialFiles={files}
            projectName={activeProject?.name}
            onBack={handleBack}
            onSaveStateChange={handleCodeStatus}
            saveHandleRef={codeSaveRef}
            onSwitchMode={(mode) => setActiveMode(mode)}
            onFilesChange={(newFiles) => {
              if (setCurrentProject) {
                setCurrentProject({ ...activeProject, files: newFiles });
              }
            }}
          />
        ) : (
          /* Visual Edit Mode (Canvas + Inspector) */
          <>
            {/* Center Website Canvas */}
            <PreviewCanvas
              previewHtml={previewHtml}
              isBuilding={isBuilding}
              onIframeReady={handleIframeReady}
              onTextEdited={handleApplyText}
            />

            {/* Right Fixed Visual Editor Inspector Panel (350-400px) */}
            <InspectorPanel
              files={files}
              onApplyStyle={handleApplyStyle}
              onApplyText={handleApplyText}
              onApplyAttribute={handleApplyAttribute}
              onDeleteElement={handleDeleteElement}
              onDuplicateElement={handleDuplicateElement}
              onSelectParent={handleSelectParent}
              onSelectAncestor={handleSelectAncestor}
              onSelectComponent={handleSelectComponent}
            />
          </>
        )}
      </div>

      {/* Keyboard Shortcuts and Event Interceptor (Active only in Visual Edit mode) */}
      {activeMode === 'editor' && (
        <ElementSelector
          onSelectParent={handleSelectParent}
          onSelectParentComponent={handleSelectParentComponent}
          onDeleteSelected={handleDeleteElement}
          onDuplicateSelected={handleDuplicateElement}
          onUndo={handleUndoTrigger}
          onRedo={handleRedoTrigger}
        />
      )}

      {/* Share Modal */}
      <ShareModal
        isOpen={shareOpen}
        onClose={() => setShareOpen(false)}
        project={activeProject}
      />

      {/* Publish Success Modal */}
      {publishSuccessOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-2xs flex items-center justify-center p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-md w-full shadow-2xl border border-zinc-200 text-center animate-in zoom-in-95 duration-200">
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center mx-auto mb-4 shadow-sm">
              <span className="text-xl">🚀</span>
            </div>
            <h3 className="text-lg font-bold text-zinc-900 mb-1">
              Website Ready to Deploy!
            </h3>
            <p className="text-xs text-zinc-500 mb-6 leading-relaxed">
              Your modifications are staged. Your live prototype URL is active and ready to share with stakeholders.
            </p>
            <div className="p-2.5 rounded-xl bg-zinc-50 border border-zinc-200 text-xs font-mono text-zinc-700 truncate mb-6">
              https://veave.app/p/{activeProject?._id || 'demo'}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPublishSuccessOpen(false)}
                className="flex-1 py-2.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-800 text-xs font-bold transition-colors cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(`https://veave.app/p/${activeProject?._id || 'demo'}`);
                  setPublishSuccessOpen(false);
                }}
                className="flex-1 py-2.5 rounded-xl bg-zinc-600 hover:bg-zinc-700 text-white text-xs font-bold transition-all shadow-sm cursor-pointer"
              >
                Copy Live Link
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default VisualEditor;
