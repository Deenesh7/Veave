import React from 'react';
import { Undo2, Redo2 } from 'lucide-react';

// The buttons only ask: the editor decides what one step is (an unsaved visual change first, then a saved change of the project's
// history), so one click is always exactly one step. `busy` (a save or a step on its way, an AI change running) disables both.
export function UndoRedoControls({ onUndo, onRedo, canUndo = false, canRedo = false, busy = false, undoTitle = '', redoTitle = '' }) {
  const hasUndo = canUndo && !busy;
  const hasRedo = canRedo && !busy;

  return (
    <div className="flex items-center bg-zinc-100/90 p-0.5 rounded-xl border border-zinc-200/80 shadow-2xs">
      <button
        type="button"
        disabled={!hasUndo}
        onClick={() => onUndo?.()}
        className={`p-1.5 rounded-lg text-xs font-semibold flex items-center gap-1 transition-all ${
          hasUndo
            ? 'text-zinc-700 hover:text-zinc-900 hover:bg-white shadow-2xs cursor-pointer'
            : 'text-zinc-300 cursor-not-allowed'
        }`}
        title={undoTitle || 'Undo (Ctrl + Z)'}
      >
        <Undo2 className="w-3.5 h-3.5" />
      </button>

      <button
        type="button"
        disabled={!hasRedo}
        onClick={() => onRedo?.()}
        className={`p-1.5 rounded-lg text-xs font-semibold flex items-center gap-1 transition-all ${
          hasRedo
            ? 'text-zinc-700 hover:text-zinc-900 hover:bg-white shadow-2xs cursor-pointer'
            : 'text-zinc-300 cursor-not-allowed'
        }`}
        title={redoTitle || 'Redo (Ctrl + Shift + Z)'}
      >
        <Redo2 className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

export default UndoRedoControls;
