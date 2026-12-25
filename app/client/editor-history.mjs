import { EditorState } from '@codemirror/state';
import { yUndoManagerKeymap } from 'y-codemirror.next';

// Use the live document's per-client history, and consume the shortcut while
// editing is paused so it cannot bypass a read-only/locked editor.
export const editorHistoryKeymap = yUndoManagerKeymap.map(binding => ({
  ...binding,
  run: view => view.state.facet(EditorState.readOnly) ? true : binding.run(view),
}));
