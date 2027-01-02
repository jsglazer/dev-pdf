import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { DocumentController } from "../controller/documentController";
import type { Scheduler } from "../sidecar/sceneStore";
import { DocumentScroller, type ZoomKind } from "./DocumentScroller";
import { PreviewCache, type PreviewRenderer } from "./previewCache";
import { Toolbar } from "./Toolbar";
import { RichDialog } from "./RichDialog";
import { AnnotationToolbar } from "./AnnotationToolbar";
import { AnnotTextDialog } from "./AnnotTextDialog";
import { DEFAULT_TEXT_SIZE } from "../../build/vendorPatches";
import type { RichKind } from "../controller/documentController";
import { StatusBar } from "./StatusBar";
import type { EquationRenderer } from "../equations/equation";
import { isTextMarkup, type Quad, type RGB } from "../annotations/model";
import { navKey } from "./pageNav";
import { pdfTextSelection, pointInRange, selectionQuads, usesNativeHandles } from "./textSelection";
import { Sidebar, type SidebarTab } from "./Sidebar";
import { SplitHandle } from "./SplitHandle";
import { FindBar, searchHighlights, useFind } from "./FindBar";
import { copyPlainText, unwrappedSelectionText } from "./unwrapCopy";

/** Below this window width the sidebar floats over the document and closes after a jump (iPhone). */
const NARROW_PX = 640;

/** The sidebar's width (Update018), in px: to start with, and how far it can be dragged. */
const SIDEBAR_WIDTH = 310;
const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 640;

/** Split view (Update018): left and right, or top and bottom. */
type SplitLayout = "columns" | "rows";

/** What one view of the document was last asked to do; `nonce` tells repeats apart. */
interface ViewCommands {
  zoom: { kind: ZoomKind; nonce: number } | null;
  navigate: { page: number; y?: number; end?: boolean; nonce: number } | null;
  /** ↑ / ↓ (Update011): the scroller scrolls, or jumps a page in Fit Page. */
  arrow: { direction: 1 | -1; nonce: number } | null;
}

const NO_COMMANDS: ViewCommands = { zoom: null, navigate: null, arrow: null };
type Without<T> = T extends null ? never : Omit<T, "nonce">;

interface TextMenu {
  x: number;
  y: number;
  range: Range;
  parts: { page: number; quads: Quad[] }[];
}

interface Props {
  controller: DocumentController;
  scheduler: Scheduler;
  renderPreview: PreviewRenderer;
  equations: EquationRenderer;
}

export function App({ controller, scheduler, renderPreview, equations }: Props) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  /** Split view (Update018): null for one view. The toolbar, the keys and the sidebar act on the view with focus. */
  const [split, setSplit] = useState<SplitLayout | null>(null);
  const lastSplit = useRef<SplitLayout>("columns");
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [focusedView, setFocusedView] = useState<0 | 1>(0);
  const [viewPages, setViewPages] = useState<readonly [number, number]>([1, 1]);
  const currentPage = viewPages[focusedView];
  const setViewPage = useMemo(
    () => ([0, 1] as const).map((v) => (page: number) => setViewPages((p) => (p[v] === page ? p : v === 0 ? [page, p[1]] : [p[0], page]))),
    [],
  );
  const [commands, setCommands] = useState<readonly [ViewCommands, ViewCommands]>([NO_COMMANDS, NO_COMMANDS]);
  const command = useCallback(
    <K extends keyof ViewCommands>(kind: K, value: Without<ViewCommands[K]>, view = focusedView) =>
      setCommands((all) => {
        const next = { ...all[view], [kind]: { ...value, nonce: (all[view][kind]?.nonce ?? 0) + 1 } };
        return view === 0 ? [next, all[1]] : [all[0], next];
      }),
    [focusedView],
  );
  const viewsRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_WIDTH);
  const [richDialog, setRichDialog] = useState<{ kind: RichKind; source: string; editId: string | null } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("bookmarks");
  const [tabsRatio, setTabsRatio] = useState(0.4);
  const [renameRequest, setRenameRequest] = useState<{ id: string; nonce: number } | null>(null);
  const [textMenu, setTextMenu] = useState<TextMenu | null>(null);
  /** PDF text is selected (Update009): the Annotate colour swatches then mark it. */
  const [textSelected, setTextSelected] = useState(false);
  const source = state.phase === "ready" ? controller.pdfSource : null;
  // One preview cache per opened document (keyed by the PDF source instance).
  const previewCache = useMemo(() => new PreviewCache(renderPreview), [renderPreview, source]);

  useEffect(() => {
    setViewPages([1, 1]);
    setSplit(null);
    setFocusedView(0);
  }, [source]);

  /** Shows the document in two views, or (null) in the one with focus. */
  const showSplit = (next: SplitLayout | null) => {
    if (next === split) return;
    if (next) lastSplit.current = next;
    else if (focusedView === 1) {
      command("navigate", { page: viewPages[1] }, 0);
      setFocusedView(0);
    }
    setSplit(next);
  };

  /** A press in a view gives it the focus. A text box being typed in the other view is finished first. */
  const focusView = (view: 0 | 1) => {
    if (view === focusedView) return;
    const field = document.activeElement;
    if (field instanceof HTMLElement && viewsRef.current?.contains(field)) field.blur();
    setFocusedView(view);
  };

  // Double-click / Enter on a selected equation or note opens it for editing.
  const { richEditRequest, selectedRich } = state;
  useEffect(() => {
    if (richEditRequest > 0 && selectedRich) {
      setRichDialog({ kind: selectedRich.kind, source: selectedRich.source, editId: selectedRich.id });
    }
    // Only a new request opens the dialog, not a selection change.
  }, [richEditRequest]);

  /** Toolbar: edit the selected element of that kind, otherwise start a new one. */
  const openRich = (kind: RichKind) =>
    setRichDialog(
      state.selectedRich?.kind === kind
        ? { kind, source: state.selectedRich.source, editId: state.selectedRich.id }
        : { kind, source: "", editId: null },
    );

  // Annotate-mode keys: ⌫ deletes the selection, ⌘Z / ⇧⌘Z undo / redo (also in Reading, for a rotated page: Update014), Enter edits the text. (Esc is handled below for Annotate and Markup.)
  const { mode } = state;
  const textEditOpen = state.annot.textEdit !== null;
  useEffect(() => {
    if ((mode !== "annotate" && mode !== "reading") || textEditOpen) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      const cmd = e.metaKey || e.ctrlKey;
      if (cmd && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) controller.redoAnnot();
        else controller.undoAnnot();
      } else if (mode === "reading") {
        return;
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        controller.deleteSelectedAnnot();
      } else if (e.key === "Enter") {
        controller.editSelectedAnnotText();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, textEditOpen, controller]);

  // Esc (Update007): in Annotate, deselect, then switch to the Select tool; in Markup, switch Excalidraw to its selection tool once nothing is selected (its own Esc deselects first). Capture phase, so Markup sees the state before Excalidraw's own Esc changes it. Fields and dialogs keep their Esc.
  const dialogOpen = richDialog !== null;
  useEffect(() => {
    if ((mode !== "annotate" && mode !== "markup") || dialogOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      // Annotate (Update009): Esc first clears a PDF text selection.
      if (mode === "annotate" && pdfTextSelection()) {
        e.preventDefault();
        e.stopPropagation();
        window.getSelection()?.removeAllRanges();
        return;
      }
      if (controller.escape()) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mode, dialogOpen, controller]);

  // Right-click on selected PDF text (any mode): Copy / Copy Unwrapped / Highlight / Underline. Capture phase on window so
  // Excalidraw's own context menu never opens over a text selection. ⌘C on selected PDF text is kept away
  // from Excalidraw's copy handler so the browser copies the text.
  const { pageSizes } = state;
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const range = pdfTextSelection();
      if (!range || !pointInRange(range, e.clientX, e.clientY)) return;
      e.preventDefault();
      e.stopPropagation();
      setTextMenu({ x: e.clientX, y: e.clientY, range: range.cloneRange(), parts: selectionQuads(range, pageSizes.map((s) => s.width)) });
    };
    const onCopy = (e: ClipboardEvent) => {
      if (pdfTextSelection()) e.stopPropagation();
    };
    // ⇧⌘C on selected PDF text: Copy Unwrapped (Update008). Capture phase, ahead of Excalidraw's keys.
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey || e.code !== "KeyC") return;
      const range = pdfTextSelection();
      if (!range) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) copyPlainText(unwrappedSelectionText(range));
    };
    window.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("copy", onCopy, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("contextmenu", onContextMenu, true);
      window.removeEventListener("copy", onCopy, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [pageSizes]);

  const goTo = useCallback(
    (page: number, y?: number) => {
      const clamped = Math.min(Math.max(1, Math.round(page)), state.pageSizes.length || 1);
      command("navigate", { page: clamped, y });
    },
    [state.pageSizes.length, command],
  );

  // Update009: Home / ⌘↑ go to the top of the file, End / ⌘↓ to the end, ⌥↑ / ⌥↓ one page up / down. Update011: ← / → one page, ↑ / ↓ scroll (a page at a time in Fit Page). Capture phase, so the live Excalidraw editor never takes them, except plain arrows while it needs them (a selected element); fields and dialogs keep their keys.
  const pageCount = state.pageSizes.length;
  useEffect(() => {
    if (dialogOpen) return;
    const onKey = (e: KeyboardEvent) => {
      const nav = navKey(e);
      if (!nav) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      const plainArrow = e.key.startsWith("Arrow") && !e.metaKey && !e.altKey;
      if (plainArrow && controller.editorUsesArrowKeys()) return;
      e.preventDefault();
      e.stopPropagation();
      if (nav === "up" || nav === "down") command("arrow", { direction: nav === "down" ? 1 : -1 });
      else if (nav === "top") goTo(1);
      else if (nav === "end") command("navigate", { page: pageCount || 1, end: true });
      else goTo(currentPage + (nav === "nextPage" ? 1 : -1));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [dialogOpen, goTo, command, currentPage, pageCount, controller]);

  // Update009: track whether PDF text is selected, so the Annotate colours can mark it.
  useEffect(() => {
    if (mode !== "annotate") {
      setTextSelected(false);
      return;
    }
    const onChange = () => setTextSelected(pdfTextSelection() !== null);
    onChange();
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, [mode]);

  /** A colour swatch in Annotate: with PDF text selected it marks the text (Update009), otherwise it sets the tool's colour and recolours the selected annotation. */
  const onAnnotColor = useCallback(
    (color: RGB) => {
      const range = pdfTextSelection();
      if (range) {
        const tool = controller.getState().annot.tool;
        const parts = selectionQuads(range, pageSizes.map((s) => s.width));
        if (parts.length > 0) {
          controller.markSelectionWithColor(isTextMarkup(tool) ? tool : "highlight", color, parts);
          window.getSelection()?.removeAllRanges();
          return;
        }
      }
      controller.setAnnotColor(color);
    },
    [controller, pageSizes],
  );

  // ⌘D: bookmark the page showing, and open the sidebar on it to name it (Update004).
  const { outlineEditable } = state;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "d" || e.shiftKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      e.preventDefault();
      if (!outlineEditable) return;
      const id = controller.addBookmark(currentPage);
      if (!id) return;
      setSidebarOpen(true);
      setSidebarTab("bookmarks");
      setRenameRequest((prev) => ({ id, nonce: (prev?.nonce ?? 0) + 1 }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [controller, currentPage, outlineEditable]);

  // Find (Update006): ⌘F opens the find bar, ⌘G / ⇧⌘G step through the matches.
  const find = useFind(source, currentPage, goTo);
  const highlights = useMemo(() => searchHighlights(find.state), [find.state]);
  const { openBar: openFind, next: findNext, previous: findPrevious } = find;
  /** When the keyboard last ran each find action (or the split view): the same action from the native menu right after is a repeat. */
  const lastFindKey = useMemo(() => new Map<string, number>(), []);

  // ⌘P: print the document with its markup and annotations (Update005); ⌘F / ⌘G / ⇧⌘G: find (Update006).
  // Window capture phase, so they work in every mode, also while typing in a dialog or in the live
  // Excalidraw editor (which stops some keys before they bubble), and the browser's own print never runs.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      let action: "print" | "open" | "next" | "previous" | null = null;
      if (key === "p" && !e.shiftKey) action = "print";
      else if (key === "f" && !e.shiftKey) action = "open";
      else if (key === "g") action = e.shiftKey ? "previous" : "next";
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat && action !== "next" && action !== "previous") return;
      lastFindKey.set(action, Date.now());
      if (action === "print") void controller.print();
      else if (action === "open") openFind();
      else if (action === "next") findNext();
      else findPrevious();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [controller, openFind, findNext, findPrevious, lastFindKey]);

  // Edit ▸ Find… / Find Next / Find Previous from the native menu (when the key did not reach the page).
  const { findRequest } = state;
  useEffect(() => {
    if (!findRequest) return;
    const pressed = lastFindKey.get(findRequest.action);
    if (pressed !== undefined && Date.now() - pressed < 300) return; // the key already did it
    if (findRequest.action === "open") openFind();
    else if (findRequest.action === "next") findNext();
    else findPrevious();
  }, [findRequest?.nonce]);

  // View ▸ Rotate Page Right / Left (Update014): ⌘R and ⇧⌘R belong to the app's menu, so a request comes only from there. Text being typed is finished first, since the editor starts afresh on the turned page.
  const { rotateRequest } = state;
  useEffect(() => {
    if (!rotateRequest) return;
    const turn = () => controller.rotatePage(currentPage, rotateRequest.direction);
    const field = document.activeElement;
    if (!(field instanceof HTMLTextAreaElement)) return turn();
    field.blur();
    setTimeout(turn, 50);
  }, [rotateRequest?.nonce]);

  // ⇧⌘S (Update018) opens and closes the split view. Capture phase: in Markup it is also Excalidraw's shortcut for saving a file.
  const toggleSplit = () => showSplit(split ? null : lastSplit.current);
  const latestToggle = useRef(toggleSplit);
  latestToggle.current = toggleSplit;
  const ready = state.phase === "ready";
  useEffect(() => {
    if (!ready) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey || e.code !== "KeyS") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      lastFindKey.set("split", Date.now());
      latestToggle.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ready, lastFindKey]);

  // View ▸ Split View, from the native menu.
  const { splitRequest } = state;
  useEffect(() => {
    if (!splitRequest) return;
    if (splitRequest.action !== "toggle") showSplit(splitRequest.action);
    else if (Date.now() - (lastFindKey.get("split") ?? 0) > 300) toggleSplit(); // otherwise the key already did it
  }, [splitRequest?.nonce]);

  const sidebarNavigate = useCallback(
    (page: number, y?: number) => {
      goTo(page, y);
      if (typeof window !== "undefined" && window.innerWidth < NARROW_PX) setSidebarOpen(false);
    },
    [goTo],
  );

  // "Waiting": the page is up and the app has not yet sent the document (it reads the markup file next to the PDF first, usually in well under a second). Shown only if that takes noticeably long (Update007).
  if (state.phase === "waiting") return <DelayedStatus text="Waiting for document…" />;
  if (state.phase === "loading") return <div className="status">Loading {state.fileName}…</div>;
  if (state.phase === "error") return <div className="status error">Could not open this PDF: {state.error}</div>;
  if (!source) return null;

  return (
    <div className="app">
      <Toolbar
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((o) => !o)}
        fileName={state.fileName}
        mode={state.mode}
        readOnly={state.readOnly}
        currentPage={currentPage}
        pageCount={state.pageSizes.length}
        pageLabels={source.pageLabels ?? null}
        exporting={state.exporting}
        printing={state.printing}
        onToggleMode={() =>
          controller.setMode(state.mode === "markup" ? "reading" : "markup", state.mode === "markup" ? null : currentPage)
        }
        onToggleAnnotate={() => controller.setMode(state.mode === "annotate" ? "reading" : "annotate", null)}
        annotateDisabledReason={state.annot.available ? null : (state.annot.unavailableReason ?? "Annotations are not available for this PDF.")}
        onGoTo={goTo}
        onZoom={(kind) => command("zoom", { kind })}
        split={split}
        onSplit={toggleSplit}
        onTurnSplit={() => showSplit(split === "columns" ? "rows" : "columns")}
        onExport={() => void controller.exportFlattened()}
        onPrint={() => void controller.print()}
        rich={
          state.mode === "markup" && !state.readOnly
            ? { editing: state.selectedRich?.kind ?? null, enabled: state.canInsertRich }
            : null
        }
        onRich={openRich}
      />
      {find.state.open && (
        <FindBar state={find.state} onQuery={find.setQuery} onNext={find.next} onPrevious={find.previous} onClose={find.close} />
      )}
      {state.mode === "annotate" && (
        <AnnotationToolbar
          annot={state.annot}
          selected={(state.annot.area?.items.map((it) => it.id) ?? [state.annot.selectedId ?? ""]).flatMap((id) => controller.annotation(id) ?? [])}
          onTool={controller.setAnnotTool}
          textSelected={textSelected}
          onColor={onAnnotColor}
          onWidth={controller.setStrokeWidth}
          onColorTarget={controller.setColorTarget}
          onFill={controller.setShapeFill}
          onFillOpacity={controller.setShapeFillOpacity}
          onTextSize={controller.setTextSize}
          onUndo={controller.undoAnnot}
          onRedo={controller.redoAnnot}
          onDelete={controller.deleteSelectedAnnot}
          onEditText={controller.editSelectedAnnotText}
        />
      )}
      {/* Sticky notes use the dialog; text boxes are edited in place on the page (AnnotationLayer). */}
      {state.annot.textEdit?.kind === "note" && (
        <AnnotTextDialog
          key={`${state.annot.textEdit.id ?? "new"}-${state.annot.textEdit.page}-${state.annot.textEdit.at.x}-${state.annot.textEdit.at.y}`}
          edit={state.annot.textEdit}
          onSubmit={controller.commitAnnotText}
          onCancel={controller.cancelAnnotText}
          onDelete={
            state.annot.textEdit.id
              ? () => {
                  controller.cancelAnnotText();
                  controller.deleteSelectedAnnot();
                }
              : null
          }
        />
      )}
      {textMenu && (
        <TextContextMenu
          menu={textMenu}
          canAnnotate={state.annot.available}
          onClose={() => setTextMenu(null)}
          onMark={(kind) => {
            controller.markSelection(kind, textMenu.parts);
            window.getSelection()?.removeAllRanges();
            setTextMenu(null);
          }}
        />
      )}
      {state.annot.saveError && (
        <div className="banner">
          Annotations could not be saved into the PDF: {state.annot.saveError}{" "}
          <button type="button" disabled={state.exporting} onClick={() => void controller.exportFlattened()}>
            Save a copy…
          </button>
        </div>
      )}
      {state.annot.signed && (
        <div className="banner">
          {state.annot.unavailableReason}{" "}
          <button type="button" onClick={controller.annotateSigned}>
            Annotate anyway
          </button>
        </div>
      )}
      {richDialog && (
        <RichDialog
          kind={richDialog.kind}
          renderer={equations}
          initialSource={richDialog.source}
          editing={richDialog.editId !== null}
          previewFontSize={DEFAULT_TEXT_SIZE}
          onCancel={() => setRichDialog(null)}
          onSubmit={(source) => {
            controller.commitRich(richDialog.kind, source, richDialog.editId);
            setRichDialog(null);
          }}
        />
      )}
      {state.notice && (
        <div className="banner">
          {state.notice}{" "}
          <button type="button" onClick={controller.dismissNotice}>
            OK
          </button>
        </div>
      )}
      {state.readOnly && (
        <div className="banner">This markup was saved by a newer version of the app and is read-only here.</div>
      )}
      <div className="workspace" ref={workspaceRef} style={{ ["--sidebar-width" as string]: `${sidebarWidth}px` }}>
        {sidebarOpen && (
          <Sidebar
            tab={sidebarTab}
            onTab={setSidebarTab}
            state={state}
            controller={controller}
            source={source}
            previewCache={previewCache}
            currentPage={currentPage}
            onNavigate={sidebarNavigate}
            renameRequest={renameRequest}
            tabsRatio={tabsRatio}
            onTabsRatio={setTabsRatio}
          />
        )}
        {sidebarOpen && (
          <SplitHandle
            axis="x"
            label="Sidebar width"
            onDrag={(x) => {
              const box = workspaceRef.current?.getBoundingClientRect();
              if (box) setSidebarWidth(Math.round(Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, box.width * 0.7, x - box.left))));
            }}
          />
        )}
        <div className={`views${split ? ` ${split}` : ""}`} ref={viewsRef}>
          {(split ? ([0, 1] as const) : ([0] as const)).flatMap((view) => [
            view === 1 && (
              <SplitHandle
                key="handle"
                axis={split === "rows" ? "y" : "x"}
                label="Size of the two views"
                onDrag={(at) => {
                  const box = viewsRef.current?.getBoundingClientRect();
                  if (!box) return;
                  const ratio = split === "rows" ? (at - box.top) / box.height : (at - box.left) / box.width;
                  setSplitRatio(Math.max(0.15, Math.min(0.85, ratio)));
                }}
              />
            ),
            <div
              key={view}
              className={`view${split && view === focusedView ? " focused" : ""}`}
              style={split ? { flexGrow: view === 0 ? splitRatio : 1 - splitRatio } : undefined}
              onPointerDownCapture={() => focusView(view)}
            >
              <DocumentScroller
                controller={controller}
                source={source}
                platform={state.platform}
                nativeSelection={textSelected && usesNativeHandles(state.platform, state.annot.tool)}
                mode={state.mode}
                activePage={state.activePage}
                readOnly={state.readOnly}
                sceneEpoch={state.sceneEpoch}
                previewCache={previewCache}
                scheduler={scheduler}
                zoomCommand={commands[view].zoom}
                navigateTo={commands[view].navigate}
                turned={state.turned}
                arrowCommand={commands[view].arrow}
                onCurrentPageChange={setViewPage[view]!}
                equations={equations}
                annot={state.annot}
                search={highlights}
                focused={view === focusedView}
                initialPage={view === 1 ? viewPages[0] : 1}
                refitKey={split ?? "one"}
              />
            </div>,
          ])}
        </div>
      </div>
      <StatusBar page={currentPage} pageCount={state.pageSizes.length} pageLabels={source.pageLabels ?? null} mode={state.mode} readOnly={state.readOnly} />
    </div>
  );
}

/** A status line that appears only after `delayMs`, so a short wait shows nothing at all. */
function DelayedStatus({ text, delayMs = 400 }: { text: string; delayMs?: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(t);
  }, [delayMs]);
  return <div className="status">{shown ? text : null}</div>;
}

/** The right-click menu on selected PDF text. Highlight / Underline are saved into the PDF in any mode. */
function TextContextMenu(p: { menu: TextMenu; canAnnotate: boolean; onClose: () => void; onMark: (kind: "highlight" | "underline") => void }) {
  const { menu, onClose } = p;
  useEffect(() => {
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e.target instanceof Node && document.querySelector(".text-menu")?.contains(e.target)) return;
      onClose();
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", close, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [onClose]);
  const copy = () => {
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(menu.range);
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    if (!ok) void navigator.clipboard?.writeText(menu.range.toString()).catch(() => undefined);
    onClose();
  };
  const copyUnwrapped = () => {
    copyPlainText(unwrappedSelectionText(menu.range));
    onClose();
  };
  const left = Math.min(menu.x, window.innerWidth - 190);
  const top = Math.min(menu.y, window.innerHeight - 150);
  return (
    <div className="text-menu" role="menu" style={{ left, top }} onPointerDown={(e) => e.preventDefault()}>
      <button type="button" role="menuitem" onClick={copy}>
        Copy
      </button>
      <button type="button" role="menuitem" onClick={copyUnwrapped}>
        Copy Unwrapped<span className="text-menu-key">⇧⌘C</span>
      </button>
      <button type="button" role="menuitem" disabled={!p.canAnnotate || menu.parts.length === 0} onClick={() => p.onMark("highlight")}>
        Highlight
      </button>
      <button type="button" role="menuitem" disabled={!p.canAnnotate || menu.parts.length === 0} onClick={() => p.onMark("underline")}>
        Underline
      </button>
    </div>
  );
}
