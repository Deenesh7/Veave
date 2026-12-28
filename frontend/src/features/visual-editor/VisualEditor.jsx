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
import { getKnownRevision } from '../../utils/projectRevisions';
import { useProjectStore } from '../../store/projectStore';
import { useProjectHistoryStore, describeConflicts } from '../../store/projectHistoryStore';
import { useGenerationJobStore } from '../../store/generationJobStore';
import { applyStyleOverrides, applyDeletes, styleEditsOf } from './visualSaveOps';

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
  // Why changes of the last save were not written (the element moved or is ambiguous, or the project changed meanwhile).
  const [saveProblems, setSaveProblems] = useState([]);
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

  // The unsaved changes are the editor store's history (up to its undo position): one record, so an undone change is never saved.
  const handleSaveRef = useRef(null);
  const autoSaveTimerRef = useRef(null);
  const deferredPreviewBuildRef = useRef(false);
  // The project the preview was built for, and whether the files changed under the editor (a saved-history undo / redo): then the
  // preview is rebuilt from the files, since the live frame only holds the editor's own edits.
  const previewProjectRef = useRef(null);
  const rebuildPreviewRef = useRef(false);
  const openIdForPreviewRef = useRef(null);
  openIdForPreviewRef.current = activeProject?._id || null;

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
    const otherProject = previewProjectRef.current !== openIdForPreviewRef.current;
    previewProjectRef.current = openIdForPreviewRef.current;
    const forced = rebuildPreviewRef.current || otherProject;
    rebuildPreviewRef.current = false;
    if (activeMode === 'editor' && previewHtml && !forced) {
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
    useVisualEditorStore.getState().updateElementStyle(property, value);
    triggerVisualAutoSave();
  };

  const handleApplyText = (newText) => {
    postToIframe({
      type: 'apply-visual-text',
      elementId: selectedElement?.elementId,
      text: newText,
    });
    useVisualEditorStore.getState().updateElementText(newText);
    triggerVisualAutoSave();
  };

  const handleApplyAttribute = (attr, value) => {
    postToIframe({
      type: 'apply-visual-attribute',
      elementId: selectedElement?.elementId,
      attr,
      value,
    });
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
        // Where the element is in the code, so its deletion is written there and nowhere else.
        sourceFile: selectedElement.sourceExact ? selectedElement.sourceFile : undefined,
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

  // One undo / redo for the whole editor: an unsaved visual change is stepped first (in the preview); with none left, the step goes to the
  // project's saved history (the same unified history every other undo uses). Nothing happens while a save or a step is on its way, and
  // a saved change is not undone while an AI change runs or while unsaved changes are waiting (they would be lost or misplaced).
  const projectHistoryStep = useProjectHistoryStore((state) => state.step);
  const projectHistoryBusy = useProjectHistoryStore((state) => state.busy);
  const projectHistoryStatus = useProjectHistoryStore((state) => state.status);
  const projectHistoryRefresh = useProjectHistoryStore((state) => state.refresh);
  const jobRunning = useGenerationJobStore((state) => state.isGenerating);
  const localCanUndo = useVisualEditorStore((state) => state.historyIndex >= 0);
  const localCanRedo = useVisualEditorStore((state) => state.historyIndex < state.history.length - 1);
  const isSavingRef = useRef(false);
  const runProjectStep = useCallback(async (direction) => {
    const id = activeProject?._id;
    if (!id) return;
    // Known to have nothing to step (the shortcut works even when the button is unavailable): nothing is sent.
    const known = useProjectHistoryStore.getState();
    if (known.projectId === id && known.status && !known.status[direction === 'undo' ? 'canUndo' : 'canRedo'] && !jobRunning) return;
    const res = await projectHistoryStep(id, direction, { blockedReason: jobRunning ? 'An AI change is running. Wait for it to finish before undoing or redoing saved changes.' : null });
    if (res.skipped) return;
    if (res.ok && res.project) {
      useVisualEditorStore.getState().resetHistory();
      useVisualEditorStore.getState().setSelectedElement?.(null);
      rebuildPreviewRef.current = true; // the files changed under the editor: the preview shows them, not the frame's old state
      setCurrentProject?.(res.project);
      setSaveProblems([]);
      return;
    }
    const where = res.code === 'HISTORY_CONFLICT' ? describeConflicts(res.details) : '';
    setSaveProblems([`${res.message}${where ? ` (${where})` : ''}`]);
  }, [activeProject?._id, projectHistoryStep, jobRunning, setCurrentProject]);

  const handleUndoTrigger = useCallback(() => {
    if (isSavingRef.current || useProjectHistoryStore.getState().busy) return;
    const store = useVisualEditorStore.getState();
    if (store.historyIndex >= 0) {
      const action = store.undo();
      if (action) handleUndo(action);
      triggerVisualAutoSave();
      return;
    }
    if (store.history.length) store.resetHistory(); // only undone changes were left: nothing unsaved
    runProjectStep('undo');
  }, [handleUndo, triggerVisualAutoSave, runProjectStep]);

  const handleRedoTrigger = useCallback(() => {
    if (isSavingRef.current || useProjectHistoryStore.getState().busy) return;
    const store = useVisualEditorStore.getState();
    if (store.historyIndex < store.history.length - 1) {
      const action = store.redo();
      if (action) handleRedo(action);
      triggerVisualAutoSave();
      return;
    }
    if (store.historyIndex >= 0) {
      setSaveProblems(['Save your changes first: a saved change cannot be redone while unsaved changes are waiting.']);
      return;
    }
    runProjectStep('redo');
  }, [handleRedo, triggerVisualAutoSave, runProjectStep]);

  // The history follows the open project: another project starts with an empty unsaved history and its own saved history.
  useEffect(() => {
    useVisualEditorStore.getState().resetHistory();
    if (activeProject?._id) projectHistoryRefresh(activeProject._id);
  }, [activeProject?._id, projectHistoryRefresh]);
  useEffect(() => {
    if (activeProject?._id) projectHistoryRefresh(activeProject._id);
  }, [activeProject?.revision, activeProject?._id, projectHistoryRefresh]);
  const toolbarHistory = {
    canUndo: localCanUndo || Boolean(projectHistoryStatus?.canUndo && !jobRunning),
    canRedo: localCanRedo || Boolean(!localCanUndo && projectHistoryStatus?.canRedo && !jobRunning),
    busy: projectHistoryBusy,
    undoTitle: localCanUndo ? 'Undo (Ctrl + Z)' : projectHistoryStatus?.undo?.label ? `Undo saved change: ${projectHistoryStatus.undo.label}` : '',
    redoTitle: localCanRedo ? 'Redo (Ctrl + Shift + Z)' : projectHistoryStatus?.redo?.label ? `Redo saved change: ${projectHistoryStatus.redo.label}` : '',
  };

  // Persist visual changes directly to backend database (MongoDB Project & ProjectFile)
  const handleSave = useCallback(async () => {
    if (!activeProject?._id || isSavingRef.current) return;
    isSavingRef.current = true;
    setIsSaving(true);
    setSaveStatus('saving');

    try {
      const baseFiles = (currentProject?.files && currentProject.files.length > 0) ? currentProject.files : files;
      let updatedFiles = [...baseFiles];

      // Retrieve currently active history slice
      const { history, historyIndex } = useVisualEditorStore.getState();
      const activeHistory = history.slice(0, historyIndex + 1);

      const problems = [];
      // 1. Style edits go into the stylesheet's managed override block (earlier overrides kept, CSS around the block untouched).
      updatedFiles = applyStyleOverrides(updatedFiles, styleEditsOf(activeHistory));

      // 2. Insert badges near their target elements in source files
      const allBadgeEdits = activeHistory.filter(a => a.type === 'badge');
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
      const allTextEdits = activeHistory.filter(a => a.type === 'text');
      const allAttrEdits = activeHistory.filter(a => a.type === 'attribute');
      // Edits that carry their element's selection are placed by the server on exactly that element (syntax-aware, nothing else in the
      // file changes); an edit it cannot place (moved, ambiguous, worked out by code) is left out and reported, never written somewhere
      // else. Only older history entries without a selection keep the text-replacement path below.
      const exact = (edit) => Boolean(edit.selection && typeof edit.selection === 'object');
      const placed = [
        ...allTextEdits.filter(exact).map((edit) => ({ type: 'text', selection: edit.selection, oldValue: edit.prevVal ?? edit.oldText, newValue: edit.newVal ?? edit.newText })),
        ...allAttrEdits.filter(exact).map((edit) => ({ type: 'attribute', selection: edit.selection, attribute: edit.attribute || edit.attr, oldValue: edit.prevVal ?? edit.oldVal, newValue: edit.newVal }))
      ].filter((edit) => edit.oldValue !== edit.newValue);
      if (placed.length) {
        const sourceFiles = updatedFiles.filter((f) => f && f.encoding !== 'base64' && /\.(?:jsx?|tsx?)$/i.test(f.path || ''));
        const response = await projectService.resolveVisualEdits(activeProject._id, {
          files: sourceFiles.map(({ path, content }) => ({ path, content })),
          edits: placed,
          baseRevision: getKnownRevision(activeProject._id) ?? activeProject.revision ?? undefined
        });
        const result = response.data?.data || { files: [], results: [] };
        const refused = (result.results || []).filter((item) => item.status === 'refused');
        problems.push(...new Set(refused.map((item) => item.reason || 'A change could not be placed in the source.')));
        if (result.conflict) {
          // The project was saved elsewhere since the editor loaded it: saving this copy would overwrite that work.
          setSaveProblems(problems);
          setSaveStatus('idle');
          return;
        }
        const byPath = new Map((result.files || []).map((f) => [f.path, f.content]));
        updatedFiles = updatedFiles.map((f) => (byPath.has(f.path) ? { ...f, content: byPath.get(f.path) } : f));
      }
      allTextEdits.filter((edit) => !exact(edit)).forEach((edit) => {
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

      // Each deletion is written in exactly one line of one file (the element's own file when known); one that cannot be told apart is
      // reported, never guessed across files.
      updatedFiles = applyDeletes(updatedFiles, activeHistory.filter((action) => action.type === 'delete'), problems);

      // 4. Apply attribute changes (e.g. image src, button href, alt) to project files (those not placed exactly above)
      allAttrEdits.filter((edit) => !exact(edit)).forEach((edit) => {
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
        await updateProject(activeProject._id, { files: updatedFiles, versionLabel: 'Visual editor change', historyKind: 'visual_edit' });
      } else {
        await projectService.updateProject(activeProject._id, { files: updatedFiles, versionLabel: 'Visual editor change', historyKind: 'visual_edit' });
        if (setCurrentProject) {
          setCurrentProject({ ...activeProject, files: updatedFiles });
        }
      }

      setSaveStatus('saved');
      setSaveProblems(problems);
      // The saved changes are now in the project's history (undone from there) and leave the unsaved history; a change made while this
      // save was on its way is not part of it and stays unsaved (it used to be dropped here).
      useVisualEditorStore.getState().consumeSaved(activeHistory.length);
      if (!useVisualEditorStore.getState().isDirty) resetDirty();
      projectHistoryRefresh(activeProject._id);
    } catch (err) {
      console.error('Failed to save visual edits to database:', err);
      setSaveProblems([err?.response?.data?.error?.message || err?.response?.data?.message || 'The changes could not be saved. Try again.']);
      setSaveStatus('idle');
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [activeProject, currentProject, files, updateProject, setCurrentProject, setSaveStatus, resetDirty, projectHistoryRefresh]);

  handleSaveRef.current = handleSave;

  // Save whatever is pending, in whichever mode the user is in: Visual Edit changes, or edited code files.
  flushUnsavedRef.current = async () => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    const visualDirty = useVisualEditorStore.getState().isDirty;
    if (visualDirty && handleSaveRef.current) await handleSaveRef.current();
    await codeSaveRef.current?.save();
  };

  // Closing the tab or reloading: start a save right away and let the browser ask before leaving while changes are unsaved.
  useEffect(() => {
    const onBeforeUnload = (e) => {
      const visualDirty = useVisualEditorStore.getState().isDirty;
      if (!visualDirty && !codeDirtyRef.current) return;
      flushUnsavedRef.current().catch(() => {});
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Automatically flush any unsaved visual edits when leaving Visual mode or unmounting. When the open project itself changed, the
  // waiting edits belong to the previous project: they are never saved into the newly opened one.
  const openProjectIdRef = useRef(activeProject?._id || null);
  openProjectIdRef.current = activeProject?._id || null;
  useEffect(() => {
    const projectAtStart = activeProject?._id || null;
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
      const { isDirty: dirtyNow } = useVisualEditorStore.getState();
      if (dirtyNow && projectAtStart && projectAtStart === openProjectIdRef.current) {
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
        history={toolbarHistory}
        isSaving={isSaving}
        codeSave={{ isDirty: codeStatus.isDirty, isSaving: codeStatus.isSaving, saved: codeSavedOnce, onSave: handleSaveCode }}
      />

      {saveProblems.length > 0 && (
        <div role="alert" data-testid="visual-save-problems" className="mx-4 mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-start gap-3">
          <div className="flex-1">
            <p className="font-semibold">{saveProblems.length === 1 ? 'A change was not saved' : `${saveProblems.length} changes were not saved`}</p>
            <ul className="mt-1 list-disc pl-4 space-y-0.5">
              {saveProblems.map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
          </div>
          <button type="button" className="font-semibold underline" onClick={() => setSaveProblems([])}>Dismiss</button>
        </div>
      )}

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
