/**
 * SM-52: the knowledge-base note editor. One state says what is open and what is being sent: nothing can be saved
 * while it is still opening or deleting, a reindex never runs beside a save, and whether there are unsaved edits
 * follows from the state instead of a separate snapshot.
 */

export type NoteEditor =
  | { s: "closed" }
  | { s: "new"; path: string; content: string }
  | { s: "opening"; path: string }
  | { s: "existing"; path: string; saved: string; content: string }
  | { s: "saving"; from: "new" | "existing"; path: string; sent: string; content: string; saved: string }
  | { s: "deleting"; path: string; saved: string; content: string };

export type NoteEvent =
  | { type: "create"; path?: string }
  | { type: "open"; path: string }
  | { type: "opened"; path: string; content: string }
  | { type: "openFailed"; path: string }
  | { type: "edit"; content: string }
  | { type: "rename"; path: string }
  | { type: "save" }
  | { type: "saved"; content: string }
  | { type: "saveFailed" }
  | { type: "delete" }
  | { type: "deleted" }
  | { type: "deleteFailed" }
  | { type: "close" };

export const closedNote: NoteEditor = { s: "closed" };

export function dirty(editor: NoteEditor): boolean {
  switch (editor.s) {
    case "new": return editor.content !== "" || editor.path !== "";
    case "existing": return editor.content !== editor.saved;
    case "saving":
    case "deleting": return editor.content !== editor.saved || (editor.s === "saving" && editor.from === "new");
    default: return false;
  }
}

/** A request is on the way for the editor: the text is read-only and nothing else (a reindex) may run. */
export const noteBusy = (editor: NoteEditor): boolean => editor.s === "opening" || editor.s === "saving" || editor.s === "deleting";

export function noteReducer(editor: NoteEditor, event: NoteEvent): NoteEditor {
  switch (event.type) {
    case "create":
      if (noteBusy(editor)) return editor;
      return { s: "new", path: event.path ?? "", content: "" };
    case "open":
      if (noteBusy(editor)) return editor;
      return { s: "opening", path: event.path };
    case "opened":
      if (editor.s !== "opening" || editor.path !== event.path) return editor;
      return { s: "existing", path: event.path, saved: event.content, content: event.content };
    case "openFailed":
      if (editor.s !== "opening" || editor.path !== event.path) return editor;
      return closedNote;
    case "edit":
      if (editor.s !== "new" && editor.s !== "existing") return editor;
      return { ...editor, content: event.content };
    case "rename":
      if (editor.s !== "new") return editor;
      return { ...editor, path: event.path };
    case "save":
      if (editor.s === "new" && editor.path.trim()) {
        return { s: "saving", from: "new", path: editor.path.trim(), sent: editor.content, content: editor.content, saved: "" };
      }
      if (editor.s === "existing") return { s: "saving", from: "existing", path: editor.path, sent: editor.content, content: editor.content, saved: editor.saved };
      return editor;
    case "saved":
      if (editor.s !== "saving") return editor;
      return { s: "existing", path: editor.path, saved: event.content, content: event.content };
    case "saveFailed":
      if (editor.s !== "saving") return editor;
      return editor.from === "new"
        ? { s: "new", path: editor.path, content: editor.content }
        : { s: "existing", path: editor.path, saved: editor.saved, content: editor.content };
    case "delete":
      if (editor.s !== "existing") return editor;
      return { s: "deleting", path: editor.path, saved: editor.saved, content: editor.content };
    case "deleted":
      if (editor.s !== "deleting") return editor;
      return closedNote;
    case "deleteFailed":
      if (editor.s !== "deleting") return editor;
      return { s: "existing", path: editor.path, saved: editor.saved, content: editor.content };
    case "close":
      if (noteBusy(editor) && editor.s !== "opening") return editor;
      return closedNote;
  }
}

/** The reindex of the knowledge base may start: no note request on the way. */
export const mayReindex = (editor: NoteEditor): boolean => !noteBusy(editor);
