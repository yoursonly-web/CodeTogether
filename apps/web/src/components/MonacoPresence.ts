import * as Y from 'yjs';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import type { BrowserPresence } from '../collaboration/presence';
import { relativePosition } from '../collaboration/presence';
import { base64 } from '../collaboration/recovery';

interface Scope { field: 'code' | 'stdin'; text: Y.Text; editor: monaco.editor.IStandaloneCodeEditor; decorations: string[]; widgets: Map<number, monaco.editor.IContentWidget> }
export class MonacoPresence {
  private scopes: Scope[];
  private disposables: monaco.IDisposable[] = [];
  private disposed = false;
  private scheduled = false;
  private presence: BrowserPresence;
  private doc: Y.Doc;
  constructor(presence: BrowserPresence, doc: Y.Doc, editors: monaco.editor.IStandaloneCodeEditor[]) {
    this.presence = presence; this.doc = doc;
    this.scopes = editors.map((editor, index) => ({ field: index === 0 ? 'code' : 'stdin', text: doc.getText(index === 0 ? 'code' : 'stdin'), editor, decorations: [], widgets: new Map() }));
    for (const scope of this.scopes) {
      this.disposables.push(scope.editor.onDidChangeCursorSelection(this.refresh), scope.editor.onDidFocusEditorText(this.refresh));
    }
    presence.awareness.on('change', this.refresh); doc.on('afterTransaction', this.refresh);
  }
  refresh = () => {
    if (this.disposed || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false; if (this.disposed) return;
      // Run after y-monaco restores local selections at the end of a transaction.
      for (const scope of this.scopes) {
        const selection = scope.editor.getSelection(), model = scope.editor.getModel();
        if (this.presence.clientId && scope.editor.hasTextFocus() && selection && model) {
          const anchor = model.getOffsetAt(selection.getSelectionStart()), head = model.getOffsetAt(selection.getPosition());
          this.presence.setCursor({ field: scope.field, anchor: base64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(scope.text, anchor))), head: base64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(scope.text, head))) });
        }
        this.render(scope);
      }
    });
  };
  private render(scope: Scope) {
    const model = scope.editor.getModel(); if (!model) return;
    const decorations: monaco.editor.IModelDeltaDecoration[] = [], visible = new Set<number>();
    for (const participant of this.presence.participants) {
      const { clientId, cursor, user } = participant;
      if (clientId === this.presence.clientId || !cursor || cursor.field !== scope.field) continue;
      const anchor = Y.createAbsolutePositionFromRelativePosition(relativePosition(cursor.anchor), this.doc);
      const head = Y.createAbsolutePositionFromRelativePosition(relativePosition(cursor.head), this.doc);
      if (!anchor || !head || anchor.type !== scope.text || head.type !== scope.text) continue;
      visible.add(clientId);
      const from = model.getPositionAt(Math.min(anchor.index, head.index)), to = model.getPositionAt(Math.max(anchor.index, head.index)), position = model.getPositionAt(head.index);
      if (anchor.index !== head.index) decorations.push({ range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column), options: { className: `ct-selection ct-color-${user.color}` } });
      decorations.push({ range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column), options: { afterContentClassName: `ct-caret ct-color-${user.color}` } });
      let widget = scope.widgets.get(clientId);
      if (!widget) {
        const node = document.createElement('span'); node.dataset.connectionId = user.connectionId;
        widget = { getId: () => `presence-${scope.field}-${clientId}`, getDomNode: () => node, getPosition: () => null };
        scope.widgets.set(clientId, widget); scope.editor.addContentWidget(widget);
      }
      // Display names are text, never HTML, Markdown or CSS selectors.
      const node = widget.getDomNode(); node.textContent = `${user.name} · ${user.role}`; node.className = `ct-remote-label ct-color-${user.color}`;
      widget.getPosition = () => ({ position, preference: [monaco.editor.ContentWidgetPositionPreference.ABOVE, monaco.editor.ContentWidgetPositionPreference.BELOW] });
      scope.editor.layoutContentWidget(widget);
    }
    for (const [id, widget] of scope.widgets) if (!visible.has(id)) { scope.editor.removeContentWidget(widget); scope.widgets.delete(id); }
    scope.decorations = scope.editor.deltaDecorations(scope.decorations, decorations);
  }
  destroy() {
    if (this.disposed) return; this.disposed = true;
    this.presence.awareness.off('change', this.refresh); this.doc.off('afterTransaction', this.refresh); this.disposables.forEach(item => item.dispose());
    for (const scope of this.scopes) { scope.editor.deltaDecorations(scope.decorations, []); for (const widget of scope.widgets.values()) scope.editor.removeContentWidget(widget); scope.widgets.clear(); }
  }
}
