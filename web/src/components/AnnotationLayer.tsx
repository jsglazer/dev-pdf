import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  boundsOfQuads,
  cssColor,
  FREETEXT_LINE_HEIGHT,
  FREETEXT_MIN_WIDTH,
  clampFreeTextWidth,
  FREETEXT_PADDING,
  freeTextLines,
  hitTest,
  isCircle,
  isShape,
  isTextMarkup,
  lineStrip,
  lineQuads,
  distToSegment,
  quadFromRect,
  shapeBetween,
  shapeHandles,
  translateAnnot,
  wrapText,
  type Annot,
  type Measure,
  type Quad,
  type ShapeGeometry,
  type ShapeKind,
} from "../annotations/model";
import { areaBounds, eraseInk, splitArea } from "../annotations/inkTools";
import { kindOfTool, type AnnotState, type AnnotTextEdit, type DocumentController, type Mode } from "../controller/documentController";
import { layOutTextCells } from "./textCells";
import { caretInPage, selectWordAt, startTextSelectionDrag, textDirection, textRects } from "./textSelection";
import { CANCEL_ANNOT_DRAG_EVENT, setToolDrag } from "./inputRouting";
import type { Point, Rect, Size } from "../geometry/coords";
import type { PdfDocumentSource } from "../pdf/pdfSource";

interface Props {
  controller: DocumentController;
  source: PdfDocumentSource;
  page: number;
  sizePt: Size;
  zoom: number;
  mode: Mode;
  annot: AnnotState;
  /** Split view (Update018): false in the view without focus; a text box is edited in one view only. */
  focused?: boolean;
  /** A highlight whose end is being dragged: the page canvas paints it with these quads (null: as it is). */
  onMarkPreview?: (preview: { id: string; quads: readonly Quad[] } | null) => void;
}

/** Touch tolerance for picking an annotation, in screen pixels. */
const HIT_SLOP_PX = 8;
/** The same for the handles of a selected annotation, which are small: with a finger or the Pencil they reach further. */
const HANDLE_SLOP_PX = { mouse: 8, touch: 18 };
/** Radius of the eraser on screen, so zooming in makes it finer on the page. */
const ERASER_PX = 9;
/** A shape dragged out smaller than this (screen pixels) was a click. */
const MIN_SHAPE_PX = 4;

type Drag =
  | { kind: "text"; anchor: Range | null; last: Range | null; start: Point; quads: Quad[] }
  | { kind: "ink"; points: Point[] }
  | { kind: "move"; id: string; start: Point; dx: number; dy: number }
  | { kind: "resize"; id: string; start: Point; width: number; dw: number }
  | { kind: "tap"; start: Point }
  // Update018
  | { kind: "erase"; list: readonly Annot[]; at: Point }
  | { kind: "shape"; tool: ShapeKind; start: Point; shape: ShapeGeometry | null }
  | { kind: "reshape"; id: string; fixed: Point; shape: ShapeGeometry | null }
  /** One end of a text mark. `fixed`: the other end, and its caret when there is text. */
  | { kind: "markEnd"; id: string; box: Rect; fixed: Point; anchor: Range | null; last: Range | null; quads: Quad[] }
  | { kind: "marquee"; start: Point; end: Point }
  | { kind: "moveArea"; start: Point; dx: number; dy: number; list: readonly Annot[]; ids: ReadonlySet<string> };

/**
 * Native annotations of one page (Update002): an SVG drawing them in displayed page points, the PDF.js
 * text layer (text selection in every mode, and the text the markup tools find), and in Annotate mode the
 * pointer handling for every tool. In Reading mode a mouse drag on the page selects text.
 */
export function AnnotationLayer({ controller, source, page, sizePt, zoom, mode, annot, focused = true, onMarkPreview }: Props) {
  const annots = controller.annotationsFor(page);
  const active = mode === "annotate";
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  /** The pointer that owns the drag: a palm resting next to the Pencil must not move or end it (Update017). */
  const dragPointer = useRef<number | null>(null);
  const [preview, setPreview] = useState<Drag | null>(null);

  // PDF.js text layer: on every rendered page, in every mode (text selection and copy).
  useEffect(() => {
    const container = textRef.current;
    if (!container) return;
    let cancelled = false;
    let cancel: (() => void) | null = null;
    void source.getPage(page).then((handle) => {
      if (cancelled || !handle.renderTextLayer) return;
      const task = handle.renderTextLayer(container);
      cancel = task.cancel;
      task.promise
        .then(() => {
          if (!cancelled) layOutTextCells(container);
        })
        .catch(() => undefined);
    });
    return () => {
      cancelled = true;
      cancel?.();
      container.replaceChildren();
    };
  }, [source, page, source.pageRotations?.[page - 1]]);

  // A second finger landed (iPad, no Pencil): drop the drag in progress; the fingers scroll / pinch.
  useEffect(() => {
    const cancel = () => {
      if (dragRef.current) endDrag();
    };
    window.addEventListener(CANCEL_ANNOT_DRAG_EVENT, cancel);
    return () => {
      window.removeEventListener(CANCEL_ANNOT_DRAG_EVENT, cancel);
      cancel(); // the page left the window in the middle of a drag
    };
  }, []);

  const endDrag = () => {
    if (dragRef.current?.kind === "markEnd") onMarkPreview?.(null);
    dragRef.current = null;
    setToolDrag(false);
    setPreview(null);
  };

  const toPage = (clientX: number, clientY: number): Point => {
    const r = rootRef.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    return { x: (clientX - r.left) / zoom, y: (clientY - r.top) / zoom };
  };

  /** Caret under a client point in this page's text layer (snapping to the nearest text). */
  const caretAt = (clientX: number, clientY: number, previous?: Range | null): Range | null => {
    const pageEl = rootRef.current?.closest<HTMLElement>(".page");
    return pageEl ? caretInPage(pageEl, clientX, clientY, previous) : null;
  };

  /** Quads (one per line) covering the text between two carets. */
  const textQuads = (a: Range, b: Range): Quad[] => {
    const sel = document.createRange();
    const forward = a.compareBoundaryPoints(Range.START_TO_START, b) <= 0;
    const [s, e] = forward ? [a, b] : [b, a];
    sel.setStart(s.startContainer, s.startOffset);
    sel.setEnd(e.startContainer, e.startOffset);
    const root = rootRef.current?.getBoundingClientRect();
    if (!root) return [];
    const rects: Rect[] = textRects(sel).map((r) => ({
      x: (r.left - root.left) / zoom,
      y: (r.top - root.top) / zoom,
      width: r.width / zoom,
      height: r.height / zoom,
    }));
    return lineQuads(rects, textDirection(sel.startContainer));
  };

  const rectQuad = (a: Point, b: Point): Quad[] => {
    const r = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
    return r.width > 2 && r.height > 2 ? [quadFromRect(r)] : [];
  };

  /** A drag on a handle of the selected annotation: an end of a text mark, a corner of a shape, an end of a line. */
  const handleDrag = (selected: Annot, p: Point, slop: number): Drag | null => {
    if (isTextMarkup(selected.kind)) {
      const ends = markEnds(selected);
      if (!ends) return null;
      const d = [ends.start, ends.end].map(([a, b]) => distToSegment(p, a, b));
      if (Math.min(d[0]!, d[1]!) > slop) return null;
      const [a, b] = d[0]! < d[1]! ? ends.end : ends.start;
      const fixed = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const r = rootRef.current?.getBoundingClientRect();
      const anchor = r ? caretAt(r.left + fixed.x * zoom, r.top + fixed.y * zoom) : null;
      return { kind: "markEnd", id: selected.id, box: selected.rect, fixed, anchor, last: null, quads: [...(selected.quads ?? [])] };
    }
    const near = shapeHandles(selected)
      .map((h) => ({ ...h, d: Math.hypot(h.at.x - p.x, h.at.y - p.y) }))
      .sort((a, b) => a.d - b.d)[0];
    return near && near.d <= slop ? { kind: "reshape", id: selected.id, fixed: near.fixed, shape: null } : null;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || e.button !== 0 || annot.textEdit) return;
    const p = toPage(e.clientX, e.clientY);
    const tool = annot.tool;
    dragPointer.current = e.pointerId;
    e.preventDefault();
    dragRef.current = null;
    const selected = annot.selectedId ? annots.find((a) => a.id === annot.selectedId) : undefined;
    const handle = selected ? handleDrag(selected, p, (e.pointerType === "mouse" ? HANDLE_SLOP_PX.mouse : HANDLE_SLOP_PX.touch) / zoom) : null;
    if (handle) {
      dragRef.current = handle;
      window.getSelection()?.removeAllRanges();
    } else if (selected?.kind === "freetext" && onResizeHandle(selected, p, HIT_SLOP_PX / zoom)) {
      dragRef.current = { kind: "resize", id: selected.id, start: p, width: selected.rect.width, dw: 0 };
    } else if (tool === "select") {
      const hit = hitTest(annots, p, HIT_SLOP_PX / zoom);
      controller.selectAnnot(hit?.id ?? null);
      dragRef.current = hit && !isTextMarkup(hit.kind) ? { kind: "move", id: hit.id, start: p, dx: 0, dy: 0 } : null;
      // Off every annotation a finger scrolls the page (natively, see DocumentScroller); otherwise Select drags a text selection (copy, or right-click → Highlight / Underline).
      if (hit) window.getSelection()?.removeAllRanges();
      else if (e.pointerType !== "touch") startTextSelectionDrag(e.nativeEvent);
    } else if (isTextMarkup(tool)) {
      const anchor = caretAt(e.clientX, e.clientY);
      dragRef.current = { kind: "text", anchor, last: anchor, start: p, quads: [] };
    } else if (tool === "ink") {
      dragRef.current = { kind: "ink", points: [p] };
    } else if (tool === "eraser") {
      const list = controller.allAnnotations();
      dragRef.current = { kind: "erase", list: eraseInk(list, page, p, p, ERASER_PX / zoom), at: p };
    } else if (tool === "area") {
      const area = annot.area?.page === page ? annot.area : null;
      if (area && inside(areaBounds(annots, area), p, HIT_SLOP_PX / zoom)) {
        const { list, ids } = splitArea(annots, area, newPreviewId());
        dragRef.current = { kind: "moveArea", start: p, dx: 0, dy: 0, list, ids };
      } else {
        controller.clearArea();
        dragRef.current = { kind: "marquee", start: p, end: p };
      }
    } else if (kindOfTool(tool) && isShape(kindOfTool(tool)!)) {
      controller.selectAnnot(null);
      dragRef.current = { kind: "shape", tool: kindOfTool(tool) as ShapeKind, start: p, shape: null };
    } else {
      dragRef.current = { kind: "tap", start: p };
    }
    if (dragRef.current) e.currentTarget.setPointerCapture(e.pointerId);
    setToolDrag(dragRef.current !== null);
    setPreview(dragRef.current);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== dragPointer.current) return;
    const p = toPage(e.clientX, e.clientY);
    if (d.kind === "ink") {
      const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
      for (const ev of events) d.points.push(toPage(ev.clientX, ev.clientY));
    } else if (d.kind === "erase") {
      const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
      for (const ev of events.length > 0 ? events : [e.nativeEvent]) {
        const to = toPage(ev.clientX, ev.clientY);
        d.list = eraseInk(d.list, page, d.at, to, ERASER_PX / zoom);
        d.at = to;
      }
    } else if (d.kind === "shape") {
      const big = Math.hypot(p.x - d.start.x, p.y - d.start.y) * zoom >= MIN_SHAPE_PX;
      d.shape = big ? shapeBetween(d.tool, d.start, p, annot.shapeWidth, annot.tool === "circle" || e.shiftKey) : null;
    } else if (d.kind === "reshape") {
      const a = annots.find((x) => x.id === d.id);
      if (a && isShape(a.kind)) d.shape = shapeBetween(a.kind, d.fixed, p, a.strokeWidth ?? 1, isCircle(a) || e.shiftKey);
    } else if (d.kind === "markEnd") {
      const caret = d.anchor && caretAt(e.clientX, e.clientY, d.last);
      if (d.anchor && caret) {
        d.last = caret;
        const quads = textQuads(d.anchor, caret);
        if (quads.length > 0) d.quads = quads;
      } else if (!d.anchor) {
        // No text there (an area marked on a scan): the side moves.
        const quads = rectQuad({ x: d.fixed.x, y: d.box.y }, { x: p.x, y: d.box.y + d.box.height });
        if (quads.length > 0) d.quads = quads;
      }
      onMarkPreview?.({ id: d.id, quads: d.quads });
    } else if (d.kind === "marquee") {
      d.end = p;
    } else if (d.kind === "move" || d.kind === "moveArea") {
      d.dx = p.x - d.start.x;
      d.dy = p.y - d.start.y;
    } else if (d.kind === "resize") {
      d.dw = Math.max(FREETEXT_MIN_WIDTH - d.width, p.x - d.start.x);
    } else if (d.kind === "text") {
      if (d.anchor) {
        const caret = caretAt(e.clientX, e.clientY, d.last);
        if (caret) {
          d.last = caret;
          d.quads = textQuads(d.anchor, caret);
        }
      } else {
        d.quads = rectQuad(d.start, p); // no text under the start (a scan): mark an area instead
      }
    }
    setPreview({ ...d } as Drag);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== dragPointer.current) return;
    const d = dragRef.current;
    endDrag();
    if (!d) return;
    const tool = annot.tool;
    if (d.kind === "text" && isTextMarkup(tool)) {
      controller.addTextMarkup(page, tool, d.quads);
    } else if (d.kind === "ink") {
      controller.addInkStroke(page, d.points);
    } else if (d.kind === "move") {
      controller.moveAnnot(d.id, d.dx, d.dy);
    } else if (d.kind === "resize") {
      controller.resizeFreeText(d.id, d.width + d.dw);
    } else if (d.kind === "erase") {
      controller.commitErase(d.list);
    } else if (d.kind === "shape") {
      if (d.shape) controller.addShape(page, d.shape);
    } else if (d.kind === "reshape") {
      if (d.shape) controller.reshape(d.id, d.shape);
    } else if (d.kind === "markEnd") {
      if (d.last || !d.anchor) controller.resizeTextMarkup(d.id, d.quads);
    } else if (d.kind === "marquee") {
      controller.selectArea(page, rectOf(d.start, d.end));
    } else if (d.kind === "moveArea") {
      controller.moveArea(d.dx, d.dy);
    } else if (d.kind === "tap" && (tool === "note" || tool === "freetext")) {
      const at = toPage(e.clientX, e.clientY);
      // The Text tool on an existing text box edits it rather than starting a new one on top of it.
      const hit = tool === "freetext" ? hitTest(annots, at, HIT_SLOP_PX / zoom) : null;
      if (hit?.kind === "freetext") {
        controller.selectAnnot(hit.id);
        controller.beginAnnotText("freetext", page, at, hit.id);
      } else controller.beginAnnotText(tool, page, at);
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const made = kindOfTool(annot.tool);
    if (!active || annot.tool === "eraser" || annot.tool === "area" || (made && isShape(made))) return;
    const at = toPage(e.clientX, e.clientY);
    const hit = hitTest(annots, at, HIT_SLOP_PX / zoom);
    if (hit && (hit.kind === "note" || hit.kind === "freetext")) {
      controller.selectAnnot(hit.id);
      controller.beginAnnotText(hit.kind, page, { x: hit.rect.x, y: hit.rect.y }, hit.id);
    } else if (!hit && controller.markupElementAt(page, at, HIT_SLOP_PX / zoom)) {
      controller.setMode("markup", page); // double-click on Excalidraw markup opens Markup on its page
    } else if (!hit || isTextMarkup(hit.kind)) {
      // Double-click a word selects it (Update009), also over a highlight: then a colour or the right-click menu marks it.
      controller.selectAnnot(null);
      selectWordAt(e.clientX, e.clientY);
    }
  };

  const moving = preview?.kind === "move" ? preview : null;
  const resizing = preview?.kind === "resize" ? preview : null;
  const measure = controller.measureText;
  const inlineEdit = focused && annot.textEdit?.kind === "freetext" && annot.textEdit.page === page ? annot.textEdit : null;
  /** What the layer draws for `a`: the live width while its resize handle is dragged. */
  const shown = (a: Annot): Annot => {
    if (resizing?.id === a.id) return { ...a, rect: { ...a.rect, width: a.rect.width + resizing.dw } };
    if (preview?.kind === "reshape" && preview.id === a.id && preview.shape) return { ...a, ...preview.shape };
    if (preview?.kind === "markEnd" && preview.id === a.id) return { ...a, quads: preview.quads, rect: boundsOfQuads(preview.quads) };
    if (a.kind !== "freetext") return a;
    const width = clampFreeTextWidth(a.rect.x, a.rect.width, sizePt.width);
    return width === a.rect.width ? a : { ...a, rect: { ...a.rect, width } };
  };
  const previewColor = isTextMarkup(annot.tool) ? annot.colors[annot.tool as Annot["kind"]] : annot.colors.ink;
  /** The page's annotations as the drag in progress leaves them. */
  const drawn =
    preview?.kind === "erase"
      ? preview.list.filter((a) => a.page === page)
      : preview?.kind === "moveArea"
        ? preview.list.map((a) => (preview.ids.has(a.id) ? translateAnnot(a, preview.dx, preview.dy) : a))
        : annots;
  const area = active && annot.area?.page === page ? areaBounds(annots, annot.area) : null;
  const areaShift = preview?.kind === "moveArea" ? preview : { dx: 0, dy: 0 };

  return (
    <div ref={rootRef} className={`annot-layer${active ? " active" : ""}`} data-annot-page={page}>
      {/* Highlights are painted into the PDF canvas itself with a multiply blend (PdfPageCanvas), not here:
          a CSS blend across the canvas's composited layer drew opaque boxes over the text in the app. */}
      <svg className="annot-svg" viewBox={`0 0 ${sizePt.width} ${sizePt.height}`} preserveAspectRatio="none">
        {drawn
          .filter((a) => a.kind !== "highlight" && a.id !== inlineEdit?.id)
          .map((a) => (
            <g key={a.id} transform={moving?.id === a.id ? `translate(${moving.dx} ${moving.dy})` : undefined}>
              <AnnotShape a={shown(a)} measure={measure} />
            </g>
          ))}
        {annot.selectedId &&
          !inlineEdit &&
          annots
            .filter((a) => a.id === annot.selectedId)
            .map(shown)
            .map((a) => (
              <g key="sel">
                {active && !moving && <MarkHandles a={a} zoom={zoom} />}
                <rect
                  className="annot-selection"
                  x={a.rect.x - 2 + (moving?.id === a.id ? moving.dx : 0)}
                  y={a.rect.y - 2 + (moving?.id === a.id ? moving.dy : 0)}
                  width={a.rect.width + 4}
                  height={a.rect.height + 4}
                />
                {a.kind === "freetext" && active && !moving && (
                  // Resize handle: drag sideways to change the box width; the text re-wraps.
                  <rect
                    className="annot-resize-handle"
                    x={a.rect.x + a.rect.width + 2 - 3 / zoom}
                    y={a.rect.y + a.rect.height / 2 - 6 / zoom}
                    width={6 / zoom}
                    height={12 / zoom}
                    rx={2 / zoom}
                  />
                )}
              </g>
            ))}
        {preview?.kind === "shape" && preview.shape && (
          <AnnotShape
            a={{
              id: "new",
              page,
              opacity: 1,
              contents: "",
              color: annot.colors[preview.shape.kind],
              strokeWidth: annot.shapeWidth,
              ...(annot.shapeFill ? { fill: annot.shapeFill, fillOpacity: annot.shapeFillOpacity } : {}),
              ...preview.shape,
            }}
          />
        )}
        {preview?.kind === "erase" && <circle className="annot-eraser" cx={preview.at.x} cy={preview.at.y} r={ERASER_PX / zoom} />}
        {preview?.kind === "marquee" && <rect className="annot-marquee" {...rectOf(preview.start, preview.end)} />}
        {area && <rect className="annot-selection area" x={area.x - 3 + areaShift.dx} y={area.y - 3 + areaShift.dy} width={area.width + 6} height={area.height + 6} />}
        {preview?.kind === "text" &&
          preview.quads.map((q, i) => (
            <polygon key={i} points={pts([q[0], q[1], q[3], q[2]])} fill={cssColor(previewColor, 0.35)} />
          ))}
        {preview?.kind === "ink" && (
          <polyline
            points={pts(preview.points)}
            fill="none"
            stroke={cssColor(annot.colors.ink)}
            strokeWidth={annot.inkWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>
      <div
        ref={textRef}
        className={`textLayer${mode === "reading" ? " selectable" : ""}`}
        style={{ ["--total-scale-factor" as string]: zoom }}
        onPointerDown={(e) => {
          // Reading mode: a mouse drag selects text, snapping from the margin like the highlight tool.
          if (mode !== "reading" || e.pointerType !== "mouse" || e.button !== 0 || e.detail > 1) return;
          e.preventDefault();
          startTextSelectionDrag(e.nativeEvent);
        }}
        onDoubleClick={onDoubleClick} // Annotate mode with text selected, when the input layer is out of the way
      />
      {active && (
        <div
          ref={inputRef}
          className={`annot-input tool-${annot.tool}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={(e) => {
            if (e.pointerId === dragPointer.current) endDrag();
          }}
          onDoubleClick={onDoubleClick}
        />
      )}
      {active && inlineEdit && (
        <InlineTextEditor
          key={`${inlineEdit.id ?? "new"}-${inlineEdit.at.x}-${inlineEdit.at.y}`}
          edit={inlineEdit}
          zoom={zoom}
          fontSize={(inlineEdit.id ? controller.annotation(inlineEdit.id)?.fontSize : undefined) ?? annot.textSize}
          color={(inlineEdit.id ? controller.annotation(inlineEdit.id)?.color : undefined) ?? annot.colors.freetext}
          measure={measure}
          onCommit={controller.commitAnnotText}
        />
      )}
    </div>
  );
}

function pts(points: readonly Point[]): string {
  return points.map((p) => `${p.x},${p.y}`).join(" ");
}

const rectOf = (a: Point, b: Point): Rect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });

const inside = (r: Rect, p: Point, slop: number): boolean =>
  p.x >= r.x - slop && p.x <= r.x + r.width + slop && p.y >= r.y - slop && p.y <= r.y + r.height + slop;

/** Ids for the pieces shown while an area selection is moved; the real ones are given when it is dropped. */
function newPreviewId(): () => string {
  let n = 0;
  return () => `preview${n++}`;
}

/** The two ends of a text mark, each as the edge of its line box (top, bottom). */
function markEnds(a: Annot): { start: [Point, Point]; end: [Point, Point] } | null {
  const first = a.quads?.[0];
  const last = a.quads?.[a.quads.length - 1];
  return first && last ? { start: [first[0], first[2]], end: [last[1], last[3]] } : null;
}

/** Handles of the selected annotation (Update018): the ends of a text mark, the corners of a shape, the ends of a line. */
function MarkHandles({ a, zoom }: { a: Annot; zoom: number }) {
  if (isTextMarkup(a.kind)) {
    const ends = markEnds(a);
    if (!ends) return null;
    const { start, end } = ends;
    return (
      <>
        <line className="annot-mark-edge" x1={start[0].x} y1={start[0].y} x2={start[1].x} y2={start[1].y} />
        <line className="annot-mark-edge" x1={end[0].x} y1={end[0].y} x2={end[1].x} y2={end[1].y} />
        <circle className="annot-resize-handle" data-handle="start" cx={start[0].x} cy={start[0].y} r={5 / zoom} />
        <circle className="annot-resize-handle" data-handle="end" cx={end[1].x} cy={end[1].y} r={5 / zoom} />
      </>
    );
  }
  return (
    <>
      {shapeHandles(a).map((h, i) => (
        <rect key={i} className="annot-resize-handle" x={h.at.x - 4 / zoom} y={h.at.y - 4 / zoom} width={8 / zoom} height={8 / zoom} rx={2 / zoom} />
      ))}
    </>
  );
}

/** True when `p` (page points) is on the resize handle at the middle of a text box's right edge. */
function onResizeHandle(a: Annot, p: Point, slop: number): boolean {
  const x = a.rect.x + a.rect.width + 2;
  const y = a.rect.y + a.rect.height / 2;
  return Math.abs(p.x - x) <= slop && Math.abs(p.y - y) <= Math.max(slop, 6);
}

/**
 * A text box edited in place: a textarea over the box, in the box's font, size, colour and width, that
 * grows as the text wraps. Click elsewhere, Esc or ⌘↩ finishes; an empty box is removed.
 */
function InlineTextEditor(p: { edit: AnnotTextEdit; zoom: number; fontSize: number; color: Annot["color"]; measure: Measure; onCommit: (text: string) => void }) {
  const { edit, zoom, fontSize, measure } = p;
  const [text, setText] = useState(edit.text);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const done = useRef(false);
  const finish = () => {
    if (done.current) return;
    done.current = true;
    p.onCommit(ref.current?.value ?? text);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const lines = Math.max(1, wrapText(text, edit.width - 2 * FREETEXT_PADDING, fontSize, measure).length);
  return (
    <textarea
      ref={ref}
      className="annot-inline-text"
      aria-label={edit.id ? "Edit text box" : "New text box"}
      value={text}
      spellCheck={false}
      wrap="soft"
      style={{
        left: edit.at.x * zoom,
        top: edit.at.y * zoom,
        width: edit.width * zoom,
        height: (lines * fontSize * FREETEXT_LINE_HEIGHT + 2 * FREETEXT_PADDING) * zoom + 2,
        padding: FREETEXT_PADDING * zoom,
        fontSize: fontSize * zoom,
        lineHeight: FREETEXT_LINE_HEIGHT,
        color: cssColor(p.color),
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={finish}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          finish();
        }
      }}
    />
  );
}

/** One annotation, drawn in page points (also in the thumbnails of the Pages tab). */
export function AnnotShape({ a, measure }: { a: Annot; measure?: Measure }) {
  const color = cssColor(a.color);
  switch (a.kind) {
    case "highlight":
      return (
        <g opacity={a.opacity}>
          {a.contents && <title>{a.contents}</title>}
          {(a.quads ?? []).map((q, i) => (
            <polygon key={i} points={pts([q[0], q[1], q[3], q[2]])} fill={color} />
          ))}
        </g>
      );
    case "underline":
    case "strikeout":
      return (
        <g opacity={a.opacity}>
          {a.contents && <title>{a.contents}</title>}
          {(a.quads ?? []).map((q, i) => (
            <polygon key={i} points={pts(lineStrip(q, a.kind as "underline" | "strikeout"))} fill={color} />
          ))}
        </g>
      );
    case "rect":
    case "oval": {
      const { x, y, width, height } = a.rect;
      const look = { stroke: color, strokeWidth: a.strokeWidth ?? 1, strokeOpacity: a.opacity, fill: a.fill ? cssColor(a.fill) : "none", fillOpacity: a.fillOpacity ?? 1 };
      return a.kind === "rect" ? (
        <rect x={x} y={y} width={width} height={height} {...look} />
      ) : (
        <ellipse cx={x + width / 2} cy={y + height / 2} rx={width / 2} ry={height / 2} {...look} />
      );
    }
    case "line":
    case "ink":
      return (
        <g opacity={a.opacity} fill="none" stroke={color} strokeWidth={a.strokeWidth ?? 1} strokeLinecap="round" strokeLinejoin="round">
          {(a.paths ?? []).map((p, i) => (
            <polyline key={i} points={pts(p.length === 1 ? [p[0]!, { x: p[0]!.x + 0.01, y: p[0]!.y }] : p)} />
          ))}
        </g>
      );
    case "note": {
      const { x, y, width: w, height: h } = a.rect;
      const ink = cssColor({ r: a.color.r * 0.45, g: a.color.g * 0.45, b: a.color.b * 0.45 });
      return (
        <g opacity={a.opacity}>
          <title>{a.contents}</title>
          <rect x={x + 0.5} y={y + 0.5} width={w - 1} height={h - 1} rx={2} fill={color} stroke={ink} strokeWidth={1} />
          {[1, 2, 3].map((i) => (
            <line key={i} x1={x + w * 0.22} x2={x + w * 0.78} y1={y + (h * (i + 0.5)) / 5} y2={y + (h * (i + 0.5)) / 5} stroke={ink} strokeWidth={1} />
          ))}
        </g>
      );
    }
    case "freetext": {
      const size = a.fontSize ?? 14;
      return (
        <text className="annot-freetext" fill={color} fontSize={size} opacity={a.opacity}>
          {freeTextLines(a, measure ?? ((t, sz) => t.length * sz * 0.55)).map((line, i) => (
            <tspan key={i} x={a.rect.x + FREETEXT_PADDING} y={a.rect.y + FREETEXT_PADDING + size * 0.82 + i * size * FREETEXT_LINE_HEIGHT}>
              {line || " "}
            </tspan>
          ))}
        </text>
      );
    }
  }
}
