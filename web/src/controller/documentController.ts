import { AnnotationStore } from "../annotations/annotationStore";
import {
  FREETEXT_SIZES,
  freeTextRect,
  FREETEXT_MIN_WIDTH,
  newFreeTextWidth,
  clampFreeTextWidth,
  DEFAULT_INK_WIDTH,
  DEFAULT_SHAPE_WIDTH,
  inkBounds,
  isShape,
  isTextMarkup,
  turnAnnot,
  NOTE_SIZE,
  PALETTE,
  boundsOfQuads,
  hitTest,
  sameColor,
  simplifyPath,
  translateAnnot,
  withStrokeWidth,
  type Annot,
  type AnnotKind,
  type Measure,
  type Quad,
  type RGB,
  type ShapeGeometry,
  type TextMarkupKind,
} from "../annotations/model";
import type { AnnotatedPdf } from "../annotations/pdfAnnotations";
import { sortPagemarks, type Pagemark } from "../annotations/pagemarks";
import { addHighlight } from "../annotations/highlightMerge";
import { refreshArea, selectArea, splitArea, type AreaSelection } from "../annotations/inkTools";
import { addBookmark, insertOutlineItem, moveOutlineItem, removeOutlineItem, updateOutlineItem, type OutlineItem, type OutlineMove, type OutlinePlace } from "../annotations/outline";
import { BRIDGE_PROTOCOL_VERSION, type FindAction, type NativeToWebMessage, type Platform, type RotateDirection, type SplitAction, type StorageMode } from "../bridge/protocol";
import type { BridgeTransport } from "../bridge/transport";
import { bytesToBase64, flattenPdf, markedFileName, type RasterizePage } from "../export/flatten";
import { normalizeRotation, turnsBetween, turnSize, type PageRotation, type Point, type Rect, type Size } from "../geometry/coords";
import type { OpenPdf, PdfDocumentSource } from "../pdf/pdfSource";
import { turnElements } from "../sidecar/turnElements";
import { parseSidecar, type SidecarElement, type SidecarPdfInfo, type SidecarV1 } from "../sidecar/schema";
import { SceneStore, type FlushTrigger, type Scheduler } from "../sidecar/sceneStore";

/** Kinds of source-backed elements the dialogs create: LaTeX equations and Markdown notes. */
export type RichKind = "equation" | "markdown";

/** What the single live editor exposes for equations / Markdown notes (implemented by the Excalidraw adapter). */
export interface LiveEditorHandle {
  /** Esc in Markup (Update007): switch to the selection tool when nothing is selected or being drawn. */
  escapeToSelect(): boolean;
  /** Arrow keys (Update011): true while the editor needs them itself (moving a selected element, editing text, an open menu). */
  usesArrowKeys(): boolean;
  insertRich(kind: RichKind, source: string): void;
  updateRich(id: string, source: string): void;
}

export interface SelectedRich {
  id: string;
  kind: RichKind;
  source: string;
}

/** reading; markup = Excalidraw (sidecar); annotate = native PDF annotations written into the file. */
export type Mode = "reading" | "markup" | "annotate";

/** `eraser` rubs out pen strokes, `area` selects pen strokes and shapes, `circle` draws an oval with equal sides (Update018). */
export type AnnotTool = "select" | "area" | "eraser" | "circle" | AnnotKind;

/** The kind of annotation a tool makes, or null. */
export function kindOfTool(tool: AnnotTool): AnnotKind | null {
  if (tool === "circle") return "oval";
  return tool === "select" || tool === "area" || tool === "eraser" ? null : tool;
}

/** What the colour swatches set for a rectangle or oval. */
export type ColorTarget = "line" | "fill";

/**
 * Text being entered: a sticky note's comment (in a dialog) or a text box (edited in place on the page).
 * A new one at `at`, or editing annotation `id`.
 */
export interface AnnotTextEdit {
  kind: "note" | "freetext";
  page: number;
  at: Point;
  id: string | null;
  text: string;
  /** Text box only: outer width in points; the text wraps inside it. */
  width: number;
}

export interface AnnotState {
  /** False when the PDF cannot take annotations (encrypted, or pdf-lib cannot parse it), or is signed and the user has not chosen to annotate it anyway. */
  available: boolean;
  /** The PDF has a digital signature that saving would break: the banner offers to annotate anyway. */
  signed: boolean;
  unavailableReason: string | null;
  tool: AnnotTool;
  colors: Record<AnnotKind, RGB>;
  inkWidth: number;
  /** Shapes (Update018): outline width, background (null: none) and its opacity. */
  shapeWidth: number;
  shapeFill: RGB | null;
  shapeFillOpacity: number;
  colorTarget: ColorTarget;
  textSize: number;
  /** Pen strokes and shapes selected with the area tool. */
  area: AreaSelection | null;
  selectedId: string | null;
  /** Bumped on every model change so page layers re-render. */
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
  /** Last save error, shown in a banner until a save succeeds. */
  saveError: string | null;
  textEdit: AnnotTextEdit | null;
}

export const SIGNED_REASON = "This PDF is digitally signed. Saving annotations or bookmarks into it breaks the signature.";

const DEFAULT_ANNOT: AnnotState = {
  available: false,
  signed: false,
  unavailableReason: null,
  tool: "highlight",
  colors: {
    highlight: PALETTE[0]!.color,
    underline: PALETTE[4]!.color,
    strikeout: PALETTE[4]!.color,
    note: PALETTE[0]!.color,
    ink: PALETTE[4]!.color,
    freetext: PALETTE[5]!.color,
    line: PALETTE[4]!.color,
    rect: PALETTE[4]!.color,
    oval: PALETTE[4]!.color,
  },
  inkWidth: DEFAULT_INK_WIDTH,
  shapeWidth: DEFAULT_SHAPE_WIDTH,
  shapeFill: null,
  shapeFillOpacity: 0.5,
  colorTarget: "line",
  area: null,
  textSize: FREETEXT_SIZES[1],
  selectedId: null,
  revision: 0,
  canUndo: false,
  canRedo: false,
  saveError: null,
  textEdit: null,
};

export interface ControllerState {
  phase: "waiting" | "loading" | "ready" | "error";
  error: string | null;
  fileName: string;
  platform: Platform;
  storageMode: StorageMode;
  readOnly: boolean;
  mode: Mode;
  /** Page that hosts the single live Excalidraw instance in markup mode. */
  activePage: number | null;
  pageSizes: readonly Size[];
  warnings: string[];
  exporting: boolean;
  /** Print (Update005): the flattened PDF is being prepared for the system print dialog. */
  printing: boolean;
  /** Bumped when the scene is replaced from disk, so the live instance remounts with fresh data. */
  sceneEpoch: number;
  /** The single selected element in the live editor, when it is an equation or Markdown note. */
  selectedRich: SelectedRich | null;
  /** True while a live editor is mounted and can take a new equation / note. */
  canInsertRich: boolean;
  /** Incremented when the user double-clicks (or presses Enter on) the selected equation / note. */
  richEditRequest: number;
  /** Native PDF annotations (Annotate mode). */
  annot: AnnotState;
  /** The PDF's folder is not granted (iOS): entering Markup asks the shell to grant it first. */
  markupNeedsGrant: boolean;
  /** The PDF's outline (Update004): the Outline tree and the Bookmarks list of the sidebar. */
  outline: readonly OutlineItem[];
  /** False when the outline can only be read (pdf-lib cannot write this PDF). */
  outlineEditable: boolean;
  /** Named pages, in page order; editable whenever annotations are. */
  pagemarks: readonly Pagemark[];
  /** Find (Update006): the latest Edit ▸ Find request from the native menu; `nonce` tells repeats apart. */
  findRequest: { action: FindAction; nonce: number } | null;
  /** Rotate (Update014): the latest request from the native menu; the page showing is the one that turns. */
  rotateRequest: { direction: RotateDirection; nonce: number } | null;
  /** Split view (Update018): the latest request from the native menu. */
  splitRequest: { action: SplitAction; nonce: number } | null;
  /** The page turned last, by a rotate command or its undo: the scroller keeps it in view. */
  turned: { page: number; nonce: number } | null;
  /** Something the user asked for could not be done; shown in a banner until dismissed. */
  notice: string | null;
}

export interface ControllerDeps {
  transport: BridgeTransport;
  openPdf: OpenPdf;
  rasterize: RasterizePage;
  scheduler: Scheduler;
  /**
   * Native annotations: fetches the PDF bytes and parses its annotations. Absent (tests that only cover
   * Excalidraw markup) → PDF.js loads the URL itself and Annotate mode is unavailable.
   */
  loadAnnotations?: (pdfURL: string) => Promise<{ bytes: Uint8Array; annotated: AnnotatedPdf | null; reason: string | null }>;
}

const INITIAL: ControllerState = {
  phase: "waiting",
  error: null,
  fileName: "",
  platform: "browser",
  storageMode: "sibling",
  readOnly: false,
  mode: "reading",
  activePage: null,
  pageSizes: [],
  warnings: [],
  exporting: false,
  printing: false,
  sceneEpoch: 0,
  selectedRich: null,
  canInsertRich: false,
  richEditRequest: 0,
  annot: DEFAULT_ANNOT,
  markupNeedsGrant: false,
  outline: [],
  outlineEditable: false,
  pagemarks: [],
  findRequest: null,
  rotateRequest: null,
  splitRequest: null,
  turned: null,
  notice: null,
};

/**
 * Orchestrates one open document: bridge messages, the SceneStore, the active page and export.
 * Framework-free; React subscribes through subscribe()/getState() (useSyncExternalStore).
 */
export class DocumentController {
  private state: ControllerState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private store: SceneStore | null = null;
  private source: PdfDocumentSource | null = null;
  private pdfInfo: SidecarPdfInfo | null = null;
  private nextRequest = 1;
  private readonly pendingSaves = new Map<string, (ok: boolean) => void>();
  private unsubscribe: (() => void) | null = null;
  private liveEditor: LiveEditorHandle | null = null;
  private annotated: AnnotatedPdf | null = null;
  private annotStore: AnnotationStore | null = null;
  private readonly pendingPdfSaves = new Map<string, (ok: boolean) => void>();
  /** The page Markup was asked for while the shell's folder prompt is up. */
  private markupRequestPage: number | null = null;
  /** markupAccess asked to start in Markup before the document finished loading. */
  private startInMarkupWhenReady = false;
  /** The ink annotation consecutive strokes join (same page, colour and width) until the tool changes. */
  private inkGroup: string | null = null;
  /** The page rotations now on screen, which the markup's coordinates belong to (Update014). */
  private rotations: readonly PageRotation[] = [];

  constructor(private readonly deps: ControllerDeps) {}

  // ---- external store -----------------------------------------------------------------------------

  getState = (): ControllerState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(patch: Partial<ControllerState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  // ---- lifecycle ----------------------------------------------------------------------------------

  start(): void {
    this.unsubscribe = this.deps.transport.onMessage((m) => void this.handle(m));
    this.deps.transport.send({ type: "ready", protocolVersion: BRIDGE_PROTOCOL_VERSION });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.store?.dispose();
    this.annotStore?.dispose();
    this.source?.destroy();
  }

  get pdfSource(): PdfDocumentSource | null {
    return this.source;
  }

  elements(page: number): readonly SidecarElement[] {
    return this.store?.elements(page) ?? [];
  }

  revision(page: number): number {
    return this.store?.revision(page) ?? 0;
  }

  get hasDirtyPages(): boolean {
    return this.store?.hasDirtyPages ?? false;
  }

  /** Live Excalidraw onChange → store (debounced save inside the store). */
  updatePage = (page: number, elements: readonly unknown[]): void => {
    if (this.store?.updatePage(page, elements)) this.set({});
  };

  // ---- equations & Markdown notes ---------------------------------------------------------------

  /** Registered by the live editor on mount (null on unmount). */
  /**
   * Esc (Update007). Annotate: deselect the selected annotation, or else switch to the Select tool. Markup: switch Excalidraw to its selection tool when nothing is selected or being drawn. Returns true when Esc was used here (the caller then stops the key).
   */
  escape = (): boolean => {
    if (this.state.mode === "annotate") {
      const { selectedId, tool, textEdit } = this.state.annot;
      if (textEdit) return false;
      if (this.state.annot.area) {
        this.patchAnnot({ area: null });
        return true;
      }
      if (selectedId) {
        this.selectAnnot(null);
        return true;
      }
      if (tool !== "select") {
        this.setAnnotTool("select");
        return true;
      }
      return false;
    }
    if (this.state.mode === "markup") return this.liveEditor?.escapeToSelect() ?? false;
    return false;
  };

  /** True while the live Excalidraw editor needs the arrow keys, so they must not move the page (Update011). */
  editorUsesArrowKeys = (): boolean => this.state.mode === "markup" && (this.liveEditor?.usesArrowKeys() ?? false);

  setLiveEditor = (handle: LiveEditorHandle | null): void => {
    this.liveEditor = handle;
    if (this.state.canInsertRich !== (handle !== null)) this.set({ canInsertRich: handle !== null });
  };

  setSelectedRich = (selection: SelectedRich | null): void => {
    const cur = this.state.selectedRich;
    if (cur?.id === selection?.id && cur?.source === selection?.source && cur?.kind === selection?.kind) return;
    this.set({ selectedRich: selection });
  };

  requestRichEdit = (): void => {
    if (this.state.selectedRich) this.set({ richEditRequest: this.state.richEditRequest + 1 });
  };

  /** Inserts a new equation / note, or replaces the source of `editId`. False when no live editor exists. */
  commitRich(kind: RichKind, source: string, editId: string | null): boolean {
    if (!this.liveEditor || this.state.readOnly) return false;
    if (editId) this.liveEditor.updateRich(editId, source);
    else this.liveEditor.insertRich(kind, source);
    return true;
  }

  // ---- modes & active page (D5) -------------------------------------------------------------------

  /** Switch between reading, markup and annotate. Leaving an editing mode flushes immediately (D8). */
  setMode(mode: Mode, initialActivePage: number | null): void {
    if (mode === this.state.mode) return;
    if (mode === "annotate" && !this.state.annot.available) return;
    if (mode === "markup" && this.state.markupNeedsGrant) {
      // Excalidraw markup is opt-in: the folder prompt appears only now, not when the PDF opens.
      this.markupRequestPage = initialActivePage;
      this.deps.transport.send({ type: "requestMarkupGrant" });
      return;
    }
    if (this.state.mode !== "reading") void this.flush("modeExit");
    this.inkGroup = null;
    // Annotate always starts with Select (Update003 follow-up).
    const annot = { ...this.state.annot, selectedId: null, area: null, textEdit: null, ...(mode === "annotate" ? { tool: "select" as const } : {}) };
    this.set({ mode, activePage: mode === "markup" ? initialActivePage : null, annot });
    this.deps.transport.send({ type: "modeChanged", mode });
  }

  /** Moves the single live instance to `page`, flushing the page it leaves first (D5, D8). */
  activatePage(page: number): void {
    if (this.state.mode !== "markup" || page === this.state.activePage) return;
    if (page < 1 || page > this.state.pageSizes.length) return;
    void this.flush("pageSwitch");
    this.set({ activePage: page });
  }

  /** Saves both the Excalidraw sidecar and the PDF's annotations; true when either wrote something. */
  async flush(trigger: FlushTrigger): Promise<boolean> {
    const [scene, annots] = await Promise.all([
      this.store ? this.store.flush(trigger) : Promise.resolve(false),
      this.annotStore ? this.annotStore.flush(trigger) : Promise.resolve(false),
    ]);
    return scene || annots;
  }

  // ---- native annotations (Update002) -------------------------------------------------------------

  /** Topmost annotation at `p` (displayed points) on `page`, within `slop` points. */
  annotationAt(page: number, p: Point, slop: number): Annot | null {
    return hitTest(this.annotationsFor(page), p, slop);
  }

  /** True when an Excalidraw markup element on `page` covers `p` (its bounds, within `slop` points). */
  markupElementAt(page: number, p: Point, slop: number): boolean {
    return this.elements(page).some((el) => {
      const b = elementBounds(el);
      return b !== null && p.x >= b.x - slop && p.x <= b.x + b.width + slop && p.y >= b.y - slop && p.y <= b.y + b.height + slop;
    });
  }

  /** The user accepts that saving into this signed PDF breaks its signature: annotations and bookmarks become editable. */
  annotateSigned = (): void => {
    if (!this.state.annot.signed || !this.annotated) return;
    this.set({
      outlineEditable: this.annotated.outline !== null,
      annot: { ...this.state.annot, signed: false, available: true, unavailableReason: null },
    });
  };

  /** Double-click on an annotation outside Annotate mode: switch to Annotate with it selected. */
  openAnnotation(id: string): void {
    if (!this.state.annot.available) return;
    if (this.state.mode !== "annotate") this.setMode("annotate", null);
    this.setAnnotTool("select");
    this.selectAnnot(id);
  }

  /** Right-click → Highlight / Underline on a text selection (any mode; saved into the PDF). */
  markSelection(kind: TextMarkupKind, parts: readonly { page: number; quads: readonly Quad[] }[]): void {
    if (!this.state.annot.available) return;
    this.inkGroup = null;
    for (const part of parts) this.addTextMarkup(part.page, kind, part.quads);
  }

  /**
   * Annotate mode, a colour clicked while PDF text is selected (Update009): marks the selection with `kind` in `color`, and makes `color` that tool's colour from now on.
   */
  markSelectionWithColor(kind: TextMarkupKind, color: RGB, parts: readonly { page: number; quads: readonly Quad[] }[]): void {
    if (!this.state.annot.available) return;
    this.patchAnnot({ colors: { ...this.state.annot.colors, [kind]: color } });
    this.markSelection(kind, parts);
  }

  annotationsFor(page: number): Annot[] {
    return this.annotStore?.forPage(page) ?? [];
  }

  /** Every native annotation of the document (the sidebar's Annotations list). */
  allAnnotations(): readonly Annot[] {
    return this.annotStore?.all ?? [];
  }

  annotation(id: string): Annot | undefined {
    return this.annotStore?.get(id);
  }

  private patchAnnot(patch: Partial<AnnotState>): void {
    this.set({ annot: { ...this.state.annot, ...patch } });
  }

  private syncAnnot(): void {
    const s = this.annotStore;
    if (!s) return;
    if (s.rotations !== this.rotations) this.showRotations(s.rotations);
    const selectedId = this.state.annot.selectedId && s.get(this.state.annot.selectedId) ? this.state.annot.selectedId : null;
    const area = this.state.annot.area && refreshArea(s.all, this.state.annot.area);
    this.patchAnnot({ revision: s.revision, canUndo: s.canUndo, canRedo: s.canRedo, selectedId, area });
  }

  // ---- page rotation (Update014) --------------------------------------------------------------------

  /** Turns `page` a quarter turn, as Preview does: written into the PDF, one undo step. Its annotations and markup turn with it. */
  rotatePage(page: number, direction: RotateDirection): void {
    const store = this.annotStore;
    const size = this.state.pageSizes[page - 1];
    const from = this.rotations[page - 1];
    if (this.state.phase !== "ready" || this.state.annot.textEdit) return;
    if (!store || !size || from === undefined || !this.state.annot.available) {
      this.set({ notice: `This page can't be rotated. ${this.state.annot.unavailableReason ?? "The PDF can't be changed."}` });
      return;
    }
    if (this.state.markupNeedsGrant) {
      this.set({ notice: "DevPDF can't tell whether this PDF has drawings that must turn with the page. Choose Markup and allow its folder, then rotate." });
      return;
    }
    if (this.state.readOnly && this.elements(page).length > 0) {
      this.set({ notice: "This page has markup from a newer version of the app, which can't be turned with the page." });
      return;
    }
    this.inkGroup = null;
    const to = normalizeRotation(from + (direction === "right" ? 90 : -90));
    const turns = turnsBetween(from, to);
    store.rotate(page, to, (a) => turnAnnot(a, turns, size));
  }

  dismissNotice = (): void => this.set({ notice: null });

  /** Brings the page view and the markup in line with `next`, after a rotate command or its undo / redo. */
  private showRotations(next: readonly PageRotation[]): void {
    const previous = this.rotations;
    this.rotations = next;
    const sizes = [...this.state.pageSizes];
    let turned = this.state.turned;
    next.forEach((rotation, i) => {
      const size = sizes[i];
      const turns = turnsBetween(previous[i] ?? 0, rotation);
      if (!size || turns === 0) return;
      this.source?.setPageRotation?.(i + 1, rotation);
      this.store?.turnPage(i + 1, turns, size, rotation);
      sizes[i] = turnSize(size, turns);
      turned = { page: i + 1, nonce: (turned?.nonce ?? 0) + 1 };
    });
    this.set({ pageSizes: sizes, turned, sceneEpoch: this.state.sceneEpoch + 1 });
  }

  /** Markup whose page was turned since it was saved (in another app, or a save that did not finish) is turned to match the page. */
  private matchRotations(sidecar: SidecarV1, sizes: readonly Size[]): void {
    const saved = sidecar.rotations ?? new Map<number, PageRotation>();
    this.rotations.forEach((rotation, i) => {
      const page = i + 1;
      const elements = sidecar.pages.get(page);
      const turns = turnsBetween(saved.get(page) ?? rotation, rotation);
      // The size before the turn: a quarter turn swaps the sides either way.
      if (elements && turns !== 0) sidecar.pages.set(page, turnElements(elements, turns, turnSize(sizes[i]!, turns)));
    });
    sidecar.rotations = new Map(this.rotations.map((r, i) => [i + 1, r]));
  }

  setAnnotTool = (tool: AnnotTool): void => {
    this.inkGroup = null;
    this.patchAnnot({ tool, area: null, selectedId: tool === "select" ? this.state.annot.selectedId : null });
  };

  /** Apple Pencil double-tap (Update018): from view mode to Annotate; in Annotate, to the Select tool. */
  private pencilDoubleTap(): void {
    if (this.state.phase !== "ready" || this.state.mode === "markup") return;
    if (this.state.mode === "annotate") {
      if (!this.state.annot.textEdit) this.setAnnotTool("select");
    } else if (this.state.annot.available) {
      this.setMode("annotate", null);
    } else {
      this.set({ notice: this.state.annot.unavailableReason ?? "Annotations are not available for this PDF." });
    }
  }

  /** Sets the colour for the current tool, and recolours the selected annotation. */
  setAnnotColor = (color: RGB): void => {
    this.inkGroup = null;
    const { tool, selectedId, colors, colorTarget, area } = this.state.annot;
    if (area) {
      const fills = colorTarget === "fill" && area.items.some((it) => ["rect", "oval"].includes(this.annotStore?.get(it.id)?.kind ?? ""));
      this.editArea((a) => (fills ? this.filled(a, color) : { ...a, color }));
      return;
    }
    const selected = selectedId ? this.annotStore?.get(selectedId) : undefined;
    const kind = selected ? selected.kind : kindOfTool(tool);
    if (colorTarget === "fill" && (kind === "rect" || kind === "oval")) {
      this.setShapeFill(color);
      return;
    }
    if (selected && !sameColor(selected.color, color)) this.annotStore?.update(selected.id, { color });
    // The shapes share one colour.
    if (kind) this.patchAnnot({ colors: { ...colors, ...(isShape(kind) ? { line: color, rect: color, oval: color } : { [kind]: color }) } });
  };

  /** Width of the pen, or of the shapes' outline: for the tool, and for what is selected. */
  setStrokeWidth = (width: number): void => {
    this.inkGroup = null;
    if (this.state.annot.area) {
      this.editArea((a) => withStrokeWidth(a, width));
      return;
    }
    const sel = this.selectedAnnot();
    const kind = sel?.kind ?? kindOfTool(this.state.annot.tool);
    if (sel && (sel.kind === "ink" || isShape(sel.kind))) this.annotStore?.update(sel.id, withStrokeWidth(sel, width));
    this.patchAnnot(kind && isShape(kind) ? { shapeWidth: width } : { inkWidth: width });
  };

  // ---- shapes, eraser, area selection (Update018) ---------------------------------------------------

  setColorTarget = (colorTarget: ColorTarget): void => this.patchAnnot({ colorTarget });

  private filled(a: Annot, fill: RGB | null, opacity = a.fillOpacity ?? this.state.annot.shapeFillOpacity): Annot {
    return a.kind === "rect" || a.kind === "oval" ? { ...a, fill: fill ?? undefined, fillOpacity: fill ? opacity : undefined } : a;
  }

  /** Background of rectangles and ovals; null takes it away. */
  setShapeFill = (fill: RGB | null): void => {
    if (this.state.annot.area) {
      this.editArea((a) => this.filled(a, fill));
      return;
    }
    const sel = this.selectedAnnot();
    if (sel) this.annotStore?.update(sel.id, this.filled(sel, fill));
    this.patchAnnot({ shapeFill: fill });
  };

  setShapeFillOpacity = (opacity: number): void => {
    this.patchAnnot({ shapeFillOpacity: opacity });
    if (this.state.annot.area) {
      this.editArea((a) => (a.fill ? this.filled(a, a.fill, opacity) : a));
      return;
    }
    const sel = this.selectedAnnot();
    if (sel?.fill) this.annotStore?.update(sel.id, this.filled(sel, sel.fill, opacity));
  };

  /** A new shape, selected so that it can be adjusted right away. */
  addShape(page: number, shape: ShapeGeometry): void {
    if (!this.annotated || !this.annotStore) return;
    const { colors, shapeWidth, shapeFill, shapeFillOpacity } = this.state.annot;
    const id = this.annotated.newId();
    const filled = shapeFill && shape.kind !== "line" ? { fill: shapeFill, fillOpacity: shapeFillOpacity } : {};
    this.annotStore.add({ id, page, color: colors[shape.kind], opacity: 1, strokeWidth: shapeWidth, contents: "", ...shape, ...filled });
    this.patchAnnot({ selectedId: id });
  }

  reshape(id: string, { rect, paths }: ShapeGeometry): void {
    this.annotStore?.update(id, paths ? { rect, paths } : { rect });
  }

  /** Puts the result of one eraser drag in place of the list it started from. */
  commitErase(next: readonly Annot[]): void {
    this.inkGroup = null;
    this.annotStore?.edit(next);
  }

  selectArea(page: number, r: Rect): void {
    this.inkGroup = null;
    const area = selectArea(this.allAnnotations(), page, r);
    const all = this.allAnnotations();
    const first = area && all.find((a) => a.id === area.items[0]!.id);
    this.patchAnnot({ area, selectedId: null, ...(first?.strokeWidth ? { [first.kind === "ink" ? "inkWidth" : "shapeWidth"]: first.strokeWidth } : {}) });
  }

  clearArea(): void {
    if (this.state.annot.area) this.patchAnnot({ area: null });
  }

  moveArea(dx: number, dy: number): void {
    if (dx !== 0 || dy !== 0) this.editArea((a) => translateAnnot(a, dx, dy));
  }

  /** Changes everything in the area selection as one undo step (null deletes); it stays selected. */
  private editArea(change: (a: Annot) => Annot | null): void {
    const { area } = this.state.annot;
    const store = this.annotStore;
    const annotated = this.annotated;
    if (!area || !store || !annotated) return;
    const { list, ids } = splitArea(store.all, area, () => annotated.newId());
    const next = list.flatMap((a) => (ids.has(a.id) ? (change(a) ?? []) : [a]));
    const items = next.filter((a) => ids.has(a.id)).map((a) => ({ id: a.id }));
    store.edit(next);
    this.patchAnnot({ area: items.length > 0 ? { page: area.page, items } : null });
  }

  setTextSize = (size: number): void => {
    const sel = this.selectedAnnot();
    if (sel?.kind === "freetext" && this.annotated) {
      const rect = freeTextRect({ x: sel.rect.x, y: sel.rect.y }, sel.contents, size, sel.rect.width, this.annotated.measure);
      this.annotStore?.update(sel.id, { fontSize: size, rect });
    }
    this.patchAnnot({ textSize: size });
  };

  selectAnnot = (id: string | null): void => {
    if (id === this.state.annot.selectedId) return;
    this.inkGroup = null;
    // The width / size pickers show the selected annotation's own value.
    const a = id ? this.annotStore?.get(id) : undefined;
    this.patchAnnot({
      selectedId: id,
      ...(a?.kind === "ink" && a.strokeWidth ? { inkWidth: a.strokeWidth } : {}),
      ...(a && isShape(a.kind) ? { shapeWidth: a.strokeWidth ?? 1 } : {}),
      ...(a?.fill ? { shapeFillOpacity: a.fillOpacity ?? 1 } : {}),
      ...(a?.kind === "freetext" && a.fontSize ? { textSize: a.fontSize } : {}),
    });
  };

  selectedAnnot(): Annot | undefined {
    const id = this.state.annot.selectedId;
    return id ? this.annotStore?.get(id) : undefined;
  }

  deleteSelectedAnnot = (): void => {
    this.inkGroup = null;
    if (this.state.annot.area) {
      this.editArea(() => null);
      return;
    }
    const id = this.state.annot.selectedId;
    if (!id) return;
    this.annotStore?.remove(id);
    this.patchAnnot({ selectedId: null });
  };

  undoAnnot = (): void => {
    this.inkGroup = null;
    this.annotStore?.undo();
  };

  redoAnnot = (): void => {
    this.inkGroup = null;
    this.annotStore?.redo();
  };

  addTextMarkup(page: number, kind: TextMarkupKind, quads: readonly Quad[]): void {
    if (!this.annotated || !this.annotStore || quads.length === 0) return;
    const mark: Annot = { id: this.annotated.newId(), page, kind, color: this.state.annot.colors[kind], opacity: 1, rect: boundsOfQuads(quads), quads, contents: "" };
    if (kind === "highlight") this.annotStore.edit(addHighlight(this.annotStore.all, mark));
    else this.annotStore.add(mark);
  }

  /** The handles at the ends of a highlight, underline or strike-out (Update018): the text it covers now. */
  resizeTextMarkup(id: string, quads: readonly Quad[]): void {
    const a = this.annotStore?.get(id);
    if (!a || !this.annotStore || quads.length === 0) return;
    const next = { ...a, quads, rect: boundsOfQuads(quads) };
    if (a.kind === "highlight") this.annotStore.edit(addHighlight(this.annotStore.all, next));
    else this.annotStore.update(id, next);
  }

  /** One pen stroke. Consecutive strokes with the same page, colour and width join one Ink annotation. */
  addInkStroke(page: number, rawPath: readonly Point[]): void {
    if (!this.annotated || !this.annotStore || rawPath.length === 0) return;
    const path = simplifyPath(rawPath);
    const { colors, inkWidth } = this.state.annot;
    const color = colors.ink;
    const group = this.inkGroup ? this.annotStore.get(this.inkGroup) : undefined;
    if (group && group.page === page && sameColor(group.color, color) && group.strokeWidth === inkWidth) {
      const paths = [...(group.paths ?? []), path];
      this.annotStore.update(group.id, { paths, rect: inkBounds(paths, inkWidth) });
      return;
    }
    const id = this.annotated.newId();
    this.annotStore.add({ id, page, kind: "ink", color, opacity: 1, rect: inkBounds([path], inkWidth), paths: [path], strokeWidth: inkWidth, contents: "" });
    this.inkGroup = id;
  }

  /** Moves a note, text box, pen annotation or shape by (dx, dy) displayed points. */
  moveAnnot(id: string, dx: number, dy: number): void {
    const a = this.annotStore?.get(id);
    if (!a || isTextMarkup(a.kind) || (dx === 0 && dy === 0)) return;
    this.inkGroup = null;
    this.annotStore?.update(id, translateAnnot(a, dx, dy));
  }

  /** Width of `text` in the font text boxes are written with (Helvetica); a rough estimate without a PDF. */
  measureText: Measure = (text, size) => this.annotated?.measure(text, size) ?? text.length * size * 0.55;

  /** Starts entering text: a new note / text box at `at`, or editing `id`. */
  beginAnnotText(kind: "note" | "freetext", page: number, at: Point, id: string | null = null): void {
    const existing = id ? this.annotStore?.get(id) : undefined;
    const text = existing?.contents ?? "";
    const pageWidth = this.state.pageSizes[page - 1]?.width ?? at.x + 240;
    const width = existing ? clampFreeTextWidth(existing.rect.x, existing.rect.width, pageWidth) : newFreeTextWidth(at.x, pageWidth);
    this.patchAnnot({ textEdit: { kind, page, at: existing ? { x: existing.rect.x, y: existing.rect.y } : at, id, text, width } });
  }

  /** Text-box resize handle: a new outer width (the height follows the re-wrapped text). */
  resizeFreeText(id: string, width: number): void {
    const a = this.annotStore?.get(id);
    if (!a || a.kind !== "freetext") return;
    const pageWidth = this.state.pageSizes[a.page - 1]?.width ?? Infinity;
    const w = clampFreeTextWidth(a.rect.x, Math.max(FREETEXT_MIN_WIDTH, width), pageWidth);
    if (Math.abs(w - a.rect.width) < 0.5) return;
    this.annotStore?.update(id, { rect: freeTextRect({ x: a.rect.x, y: a.rect.y }, a.contents, a.fontSize ?? this.state.annot.textSize, w, this.measureText) });
  }

  editSelectedAnnotText = (): void => {
    const a = this.selectedAnnot();
    if (a && (a.kind === "note" || a.kind === "freetext")) this.beginAnnotText(a.kind, a.page, { x: a.rect.x, y: a.rect.y }, a.id);
  };

  cancelAnnotText = (): void => this.patchAnnot({ textEdit: null });

  /** Dialog OK: creates or updates the note / free text. Empty free text deletes it. */
  commitAnnotText = (text: string): void => {
    const edit = this.state.annot.textEdit;
    const store = this.annotStore;
    const annotated = this.annotated;
    this.patchAnnot({ textEdit: null });
    if (!edit || !store || !annotated) return;
    const existing = edit.id ? store.get(edit.id) : undefined;
    if (edit.kind === "freetext") {
      const size = existing?.fontSize ?? this.state.annot.textSize;
      if (!text.trim()) {
        if (existing) store.remove(existing.id);
        return;
      }
      const rect = freeTextRect(existing ? { x: existing.rect.x, y: existing.rect.y } : edit.at, text, size, edit.width, annotated.measure);
      if (existing) {
        // Unchanged text leaves the annotation (and another app's box size) untouched.
        if (existing.contents !== text) store.update(existing.id, { contents: text, rect });
      } else {
        const id = annotated.newId();
        store.add({ id, page: edit.page, kind: "freetext", color: this.state.annot.colors.freetext, opacity: 1, rect, contents: text, fontSize: size });
        this.patchAnnot({ selectedId: id });
      }
      return;
    }
    if (existing) {
      store.update(existing.id, { contents: text });
      return;
    }
    const id = annotated.newId();
    const rect = { x: edit.at.x - NOTE_SIZE / 2, y: edit.at.y - NOTE_SIZE / 2, width: NOTE_SIZE, height: NOTE_SIZE };
    store.add({ id, page: edit.page, kind: "note", color: this.state.annot.colors.note, opacity: 1, rect, contents: text });
    this.patchAnnot({ selectedId: id });
  };

  // ---- bookmarks / outline (Update004) ------------------------------------------------------------

  /** Adds a bookmark (a top-level outline entry) for `page`; returns its id, or null when read-only. */
  addBookmark = (page: number, title?: string): string | null => {
    const outline = this.annotated?.outline;
    if (!outline || !this.state.outlineEditable || page < 1 || page > this.state.pageSizes.length) return null;
    const id = outline.newId();
    this.setOutline(addBookmark(this.state.outline, { id, title: title?.trim() || `Page ${page}`, page, children: [], open: false }));
    return id;
  };

  renameBookmark = (id: string, title: string): void => {
    const t = title.trim();
    if (!t) return;
    this.setOutline(updateOutlineItem(this.state.outline, id, (it) => (it.title === t ? it : { ...it, title: t })));
  };

  /** Points an entry at another page (e.g. the page now showing). */
  retargetBookmark = (id: string, page: number): void => {
    if (page < 1 || page > this.state.pageSizes.length) return;
    this.setOutline(updateOutlineItem(this.state.outline, id, (it) => (it.page === page ? it : { ...it, page })));
  };

  /** Deletes an entry; its sub-entries move up into its place. */
  deleteBookmark = (id: string): void => {
    this.setOutline(removeOutlineItem(this.state.outline, id));
  };

  /** Adds an outline entry (Update018); returns its id, or null when the outline is read-only. */
  addOutlineEntry = (page: number, place: OutlinePlace): string | null => {
    const outline = this.annotated?.outline;
    if (!outline || !this.state.outlineEditable || page < 1 || page > this.state.pageSizes.length) return null;
    const id = outline.newId();
    this.setOutline(insertOutlineItem(this.state.outline, { id, title: `Page ${page}`, page, children: [], open: false }, place));
    return id;
  };

  /** Renames an entry and points it at `page`; null leaves its target as it is. */
  editOutlineEntry = (id: string, title: string, page: number | null): void => {
    const valid = page !== null && page >= 1 && page <= this.state.pageSizes.length;
    this.setOutline(updateOutlineItem(this.state.outline, id, (it) => ({ ...it, title: title.trim() || it.title, page: valid ? page : it.page })));
  };

  moveOutlineEntry = (id: string, move: OutlineMove): void => this.setOutline(moveOutlineItem(this.state.outline, id, move));

  private setOutline(next: OutlineItem[]): void {
    if (!this.state.outlineEditable || JSON.stringify(next) === JSON.stringify(this.state.outline)) return;
    this.set({ outline: next });
    this.annotStore?.markChanged(); // written into the PDF with the annotations (1 s debounce)
  }

  // ---- pagemarks ------------------------------------------------------------------------------------

  /** Names `page`; returns the pagemark's id, or null when this PDF can't be edited. */
  addPagemark = (page: number, name: string): string | null => {
    if (!this.annotated || !this.state.annot.available || page < 1 || page > this.state.pageSizes.length) return null;
    const id = this.annotated.pagemarks.newId();
    this.setPagemarks([...this.state.pagemarks, { id, name: name.trim() || `Page ${page}`, page }]);
    return id;
  };

  renamePagemark = (id: string, name: string): void => {
    const t = name.trim();
    if (t) this.setPagemarks(this.state.pagemarks.map((m) => (m.id === id ? { ...m, name: t } : m)));
  };

  retargetPagemark = (id: string, page: number): void => {
    if (page < 1 || page > this.state.pageSizes.length) return;
    this.setPagemarks(this.state.pagemarks.map((m) => (m.id === id ? { ...m, page } : m)));
  };

  deletePagemark = (id: string): void => this.setPagemarks(this.state.pagemarks.filter((m) => m.id !== id));

  private setPagemarks(marks: Pagemark[]): void {
    const next = sortPagemarks(marks);
    if (!this.state.annot.available || JSON.stringify(next) === JSON.stringify(this.state.pagemarks)) return;
    this.set({ pagemarks: next });
    this.annotStore?.markChanged();
  }

  // ---- bridge -------------------------------------------------------------------------------------

  private async handle(message: NativeToWebMessage): Promise<void> {
    switch (message.type) {
      case "openDocument":
        await this.open(message);
        return;
      case "saveResult": {
        const resolve = this.pendingSaves.get(message.requestId);
        this.pendingSaves.delete(message.requestId);
        if (message.storageMode !== this.state.storageMode) this.set({ storageMode: message.storageMode });
        if (!message.ok) this.log("error", `save failed: ${message.error ?? "unknown error"}`);
        resolve?.(message.ok);
        return;
      }
      case "flushRequest": {
        const saved = await this.flush(message.reason);
        this.deps.transport.send({ type: "flushComplete", requestId: message.requestId, saved });
        return;
      }
      case "reloadScene":
        this.reload(message.sidecarJSON);
        return;
      case "requestExport":
        await this.exportFlattened();
        return;
      case "requestPrint":
        await this.print();
        return;
      case "find":
        this.set({ findRequest: { action: message.action, nonce: (this.state.findRequest?.nonce ?? 0) + 1 } });
        return;
      case "rotate":
        this.set({ rotateRequest: { direction: message.direction, nonce: (this.state.rotateRequest?.nonce ?? 0) + 1 } });
        return;
      case "split":
        this.set({ splitRequest: { action: message.action, nonce: (this.state.splitRequest?.nonce ?? 0) + 1 } });
        return;
      case "pencilDoubleTap":
        this.pencilDoubleTap();
        return;
      case "markupAccess":
        this.set({ markupNeedsGrant: message.needsGrant });
        if (message.startInMarkup) {
          if (this.state.phase === "ready") this.setMode("markup", 1);
          else this.startInMarkupWhenReady = true;
        }
        return;
      case "enterMarkup":
        this.set({ markupNeedsGrant: false });
        if (this.state.phase === "ready") this.setMode("markup", this.markupRequestPage ?? 1);
        this.markupRequestPage = null;
        return;
      case "pdfSaveResult": {
        const resolve = this.pendingPdfSaves.get(message.requestId);
        this.pendingPdfSaves.delete(message.requestId);
        if (!message.ok) this.log("error", `PDF save failed: ${message.error ?? "unknown error"}`);
        this.patchAnnot({ saveError: message.ok ? null : (message.error ?? "unknown error") });
        resolve?.(message.ok);
        return;
      }
    }
  }

  private async open(m: Extract<NativeToWebMessage, { type: "openDocument" }>): Promise<void> {
    this.store?.dispose();
    this.annotStore?.dispose();
    this.source?.destroy();
    this.store = null;
    this.annotStore = null;
    this.annotated = null;
    this.source = null;
    const tools = this.rememberedTools();
    this.startInMarkupWhenReady = false;
    this.markupRequestPage = null;
    this.set({ ...INITIAL, phase: "loading", fileName: m.fileName, platform: m.platform, storageMode: m.storageMode });
    try {
      let display: string | Uint8Array = m.pdfURL;
      let annotReason: string | null = "Annotations are not available here.";
      if (this.deps.loadAnnotations) {
        try {
          const loaded = await this.deps.loadAnnotations(m.pdfURL);
          this.annotated = loaded.annotated;
          annotReason = loaded.reason;
          display = loaded.annotated ? loaded.annotated.displayBytes : loaded.bytes;
        } catch (error) {
          annotReason = `Could not read the PDF's annotations: ${(error as Error).message}`;
          this.log("warn", annotReason);
        }
      }
      const source = await this.deps.openPdf(display);
      this.source = source;
      if (this.annotated && this.annotated.pageCount !== source.pageSizes.length) {
        annotReason = "PDF.js and pdf-lib disagree about this PDF's pages, so annotations are turned off.";
        this.annotated = null;
      }
      if (this.annotated) {
        this.annotStore = new AnnotationStore(this.annotated.initial, this.persistPdf, this.deps.scheduler, () => this.syncAnnot(), this.annotated.rotations);
      }
      this.rotations = this.annotStore?.rotations ?? source.pageRotations ?? [];
      let outline: readonly OutlineItem[] = this.annotated?.outline?.initial ?? [];
      const signed = this.annotated?.signed ?? false;
      if (signed) annotReason = SIGNED_REASON;
      const outlineEditable = this.annotated?.outline != null && !signed;
      if (this.annotated?.outline == null && source.getOutline) outline = await source.getOutline().catch(() => []);
      const pdf: SidecarPdfInfo = { fileName: m.fileName, pageCount: source.pageSizes.length, sha256: m.sha256 };
      this.pdfInfo = pdf;
      const parsed = parseSidecar(m.sidecarJSON, pdf);
      for (const w of parsed.warnings) this.log("warn", w);
      this.matchRotations(parsed.sidecar, source.pageSizes);
      const store = new SceneStore(parsed.sidecar, pdf, this.persist, this.deps.scheduler, parsed.readOnly);
      store.onDirtyChange((dirty) => this.deps.transport.send({ type: "dirtyChanged", dirty }));
      this.store = store;
      this.set({
        phase: "ready",
        pageSizes: source.pageSizes,
        readOnly: parsed.readOnly,
        warnings: parsed.warnings,
        outline,
        outlineEditable,
        pagemarks: this.annotated?.pagemarks.initial ?? [],
        annot: { ...DEFAULT_ANNOT, ...tools, signed, available: this.annotated !== null && !signed, unavailableReason: this.annotated && !signed ? null : annotReason },
      });
      if (this.startInMarkupWhenReady) {
        this.startInMarkupWhenReady = false;
        this.setMode("markup", 1);
      }
    } catch (error) {
      this.set({ phase: "error", error: (error as Error).message });
      this.log("error", `could not open PDF: ${(error as Error).message}`);
    }
  }

  private reload(text: string): void {
    if (!this.store || !this.pdfInfo) return;
    const parsed = parseSidecar(text, this.pdfInfo);
    for (const w of parsed.warnings) this.log("warn", w);
    this.matchRotations(parsed.sidecar, this.state.pageSizes);
    this.store.replaceAll(parsed.sidecar, parsed.readOnly);
    this.set({ readOnly: parsed.readOnly, sceneEpoch: this.state.sceneEpoch + 1 });
  }

  private readonly persist = (sidecarJSON: string): Promise<boolean> => {
    const requestId = `save-${this.nextRequest++}`;
    return new Promise<boolean>((resolve) => {
      this.pendingSaves.set(requestId, resolve);
      this.deps.transport.send({ type: "saveScene", requestId, sidecarJSON });
    });
  };

  /** Serializes the annotations into the PDF and asks the shell to write it over the original file. */
  private readonly persistPdf = async (annots: readonly Annot[], _trigger: FlushTrigger, rotations: readonly PageRotation[]): Promise<boolean> => {
    if (!this.annotated) return false;
    const bytes = await this.annotated.save(annots, this.state.outlineEditable ? this.state.outline : undefined, rotations, this.state.pagemarks);
    const requestId = `pdf-${this.nextRequest++}`;
    return new Promise<boolean>((resolve) => {
      this.pendingPdfSaves.set(requestId, resolve);
      this.deps.transport.send({ type: "savePdf", requestId, pdfBase64: bytesToBase64(bytes) });
    });
  };

  /** Tool colours / sizes carried over from the previous document in this web view. */
  private rememberedTools(): Partial<AnnotState> {
    const { tool, colors, inkWidth, textSize, shapeWidth, shapeFill, shapeFillOpacity } = this.state.annot;
    return { tool, colors, inkWidth, textSize, shapeWidth, shapeFill, shapeFillOpacity };
  }

  // ---- export (D9) --------------------------------------------------------------------------------

  async exportFlattened(): Promise<void> {
    if (!this.source || !this.store || this.state.exporting || this.state.printing) return;
    this.set({ exporting: true });
    try {
      const bytes = await this.flattenedBytes();
      this.deps.transport.send({
        type: "exportReady",
        fileName: markedFileName(this.state.fileName),
        pdfBase64: bytesToBase64(bytes),
      });
    } catch (error) {
      this.deps.transport.send({ type: "exportFailed", message: (error as Error).message });
    } finally {
      this.set({ exporting: false });
    }
  }

  /**
   * Print (Update005): the same flattened PDF as export (Excalidraw markup drawn in, native annotations
   * kept), handed to the shell, which opens the system print dialog. Never changes the original PDF.
   */
  async print(): Promise<void> {
    if (!this.source || !this.store || this.state.exporting || this.state.printing) return;
    this.set({ printing: true });
    try {
      const bytes = await this.flattenedBytes();
      this.deps.transport.send({
        type: "printReady",
        fileName: markedFileName(this.state.fileName),
        pdfBase64: bytesToBase64(bytes),
      });
    } catch (error) {
      this.deps.transport.send({ type: "printFailed", message: (error as Error).message });
    } finally {
      this.set({ printing: false });
    }
  }

  /** Flushes pending markup, then flattens it over the PDF (with its native annotations and outline). */
  private async flattenedBytes(): Promise<Uint8Array> {
    const source = this.source;
    const store = this.store;
    if (!source || !store) throw new Error("no document is open");
    await this.flush("manual");
    // With native annotations the display copy has them stripped: flatten the real file instead.
    const original = this.annotated && this.annotStore ? await this.annotated.save(this.annotStore.all, this.state.outlineEditable ? this.state.outline : undefined, this.annotStore.rotations, this.state.pagemarks) : await source.getData();
    const pages = new Map<number, readonly SidecarElement[]>();
    for (let p = 1; p <= this.state.pageSizes.length; p++) {
      const els = store.elements(p);
      if (els.length > 0) pages.set(p, els);
    }
    const { bytes } = await flattenPdf(original, pages, this.deps.rasterize);
    return bytes;
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.deps.transport.send({ type: "log", level, message });
  }
}

/** Bounds of an Excalidraw element in page points (rotation ignored), or null for deleted / malformed ones. */
function elementBounds(el: SidecarElement): { x: number; y: number; width: number; height: number } | null {
  const e = el as Record<string, unknown>;
  if (e.isDeleted === true) return null;
  const x = Number(e.x);
  const y = Number(e.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const pts = Array.isArray(e.points) ? (e.points as unknown[]).filter((q): q is [number, number] => Array.isArray(q) && q.length >= 2) : [];
  if (pts.length > 0) {
    const xs = pts.map((q) => x + Number(q[0]));
    const ys = pts.map((q) => y + Number(q[1]));
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
  }
  const w = Number(e.width) || 0;
  const h = Number(e.height) || 0;
  return { x: Math.min(x, x + w), y: Math.min(y, y + h), width: Math.abs(w), height: Math.abs(h) };
}
