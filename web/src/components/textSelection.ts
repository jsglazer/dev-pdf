import { isTextMarkup, lineQuads, type Quad } from "../annotations/model";
import type { Platform } from "../bridge/protocol";
import type { AnnotTool } from "../controller/documentController";
import { turnBack, turnPoint, turnRect, type Point, type QuarterTurns, type Rect } from "../geometry/coords";

/**
 * PDF text selection (Update003 follow-up): every page has an invisible PDF.js text layer, and these
 * helpers turn pointer positions into DOM carets in it and a DOM selection into annotation quads.
 *
 * Carets are found from the runs' own boxes, not with caretRangeFromPoint (Update017): between two lines or
 * past the end of one, WebKit answers with a caret in some other line, so an Apple Pencil selection jumped.
 */

/** How far (in multiples of the nearest line's height) a press may miss the text and still snap to it. */
const SNAP_LINES = 1.5;

/** During a drag, how far (in line heights) the pointer must leave the current line before the caret changes line. */
const STICKY_LINES = 0.25;

export function textLayerOf(page: Element): HTMLElement | null {
  return page.querySelector<HTMLElement>(".annot-layer .textLayer");
}

const contains = (r: DOMRect, x: number, y: number): boolean => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

/** The `.page` element under (or nearest vertically to) a client point. */
export function pageAt(clientX: number, clientY: number): HTMLElement | null {
  let best: { el: HTMLElement; d: number } | null = null;
  // Split view (Update018): only the pages of the view under the pointer. Those of the other one reach under it, out of sight.
  const views = [...document.querySelectorAll<HTMLElement>(".scroller")];
  const view = views.length > 1 ? views.find((v) => contains(v.getBoundingClientRect(), clientX, clientY)) : null;
  for (const el of (view ?? document).querySelectorAll<HTMLElement>(".page[data-page]")) {
    const r = el.getBoundingClientRect();
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
    const d = dy * 4 + dx;
    if (!best || d < best.d) best = { el, d };
  }
  return best?.el ?? null;
}

/**
 * A caret in `page`'s text layer at a client point, snapping to the nearest text when the point misses it.
 * `previous` is the caret of the last move of the same drag: its line is kept until the pointer clearly leaves it.
 */
export function caretInPage(page: HTMLElement, clientX: number, clientY: number, previous?: Range | null): Range | null {
  const text = textLayerOf(page);
  return text ? nearestCaret(text, clientX, clientY, previous) : null;
}

export function caretAtPoint(clientX: number, clientY: number, previous?: Range | null): Range | null {
  const page = pageAt(clientX, clientY);
  return page ? caretInPage(page, clientX, clientY, previous) : null;
}

interface Run {
  node: Text;
  /** Client box, turned so that the text reads left to right. */
  rect: Rect;
}

/** Runs side by side on one line (one column, or one table cell). */
export interface Line<R extends { rect: Rect } = Run> {
  rect: Rect;
  runs: R[];
}

/** Distance from `v` to the interval start … start + size (0 inside). */
const gapTo = (v: number, start: number, size: number): number => Math.max(start - v, v - start - size, 0);
const gapX = (r: Rect, p: Point): number => gapTo(p.x, r.x, r.width);
const gapY = (r: Rect, p: Point): number => gapTo(p.y, r.y, r.height);
const overlap = (a: number, aSize: number, b: number, bSize: number): number => Math.min(a + aSize, b + bSize) - Math.max(a, b);

export function groupLines<R extends { rect: Rect }>(runs: readonly R[]): Line<R>[] {
  const lines: Line<R>[] = [];
  for (const run of [...runs].sort((a, b) => a.rect.x - b.rect.x)) {
    const r = run.rect;
    const line = lines.find((l) => {
      const small = Math.min(l.rect.height, r.height);
      return overlap(l.rect.y, l.rect.height, r.y, r.height) > small / 2 && r.x - (l.rect.x + l.rect.width) < Math.max(l.rect.height, r.height);
    });
    if (!line) {
      lines.push({ rect: { ...r }, runs: [run] });
      continue;
    }
    line.runs.push(run);
    const l = line.rect;
    const x = Math.min(l.x, r.x);
    const y = Math.min(l.y, r.y);
    line.rect = { x, y, width: Math.max(l.x + l.width, r.x + r.width) - x, height: Math.max(l.y + l.height, r.y + r.height) - y };
  }
  return lines;
}

/** iPad: where a padded run's own box lies in its element (textCells.ts), as fractions of the element, turned so the text reads left to right. */
const ownBox = new WeakMap<Element, Rect>();

export function setOwnBox(span: Element, box: Rect | null): void {
  if (box) ownBox.set(span, box);
  else ownBox.delete(span);
}

/** The runs of a text layer that have visible text, with their client boxes and reading directions. */
export function textRuns(text: HTMLElement): { node: Text; dir: QuarterTurns; client: Rect }[] {
  const runs: { node: Text; dir: QuarterTurns; client: Rect }[] = [];
  for (const span of text.querySelectorAll("span")) {
    const node = span.firstChild;
    if (!(node instanceof Text) || !node.data.trim()) continue;
    const r = span.getBoundingClientRect();
    if (r.height <= 0 || r.width <= 0) continue;
    const dir = textDirection(node);
    let client: Rect = { x: r.left, y: r.top, width: r.width, height: r.height };
    const own = ownBox.get(span);
    if (own) {
      const t = turnRect(client, turnBack(dir));
      client = turnRect({ x: t.x + own.x * t.width, y: t.y + own.y * t.height, width: own.width * t.width, height: own.height * t.height }, dir);
    }
    runs.push({ node, dir, client });
  }
  return runs;
}

/** The item with the lowest score; the first one on a tie. */
function lowest<T>(items: readonly T[], score: (item: T) => number): T | null {
  let best: T | null = null;
  let bestScore = Infinity;
  for (const item of items) {
    const s = score(item);
    if (s < bestScore) {
      best = item;
      bestScore = s;
    }
  }
  return best;
}

/**
 * The caret nearest a client point. The line comes first: the closest text picks the column, and within that
 * column the line level with the point wins, however far past its end the point is. Then the closest run of that
 * line, then the closest character edge. Null when nothing is close (a scan, or a figure).
 */
export function nearestCaret(text: HTMLElement, clientX: number, clientY: number, previous?: Range | null): Range | null {
  const runs = textRuns(text);
  const client = { x: clientX, y: clientY };
  const closest = lowest(runs, (r) => Math.hypot(gapX(r.client, client), gapY(r.client, client)));
  if (!closest) return null;

  // From here on in coordinates where that text reads left to right (a turned page, a vertical side note).
  const back = turnBack(closest.dir);
  const none = { width: 0, height: 0 };
  const p = turnPoint(client, back, none);
  const lines = groupLines(runs.filter((r) => r.dir === closest.dir).map((r) => ({ node: r.node, rect: turnRect(r.client, back) })));
  const centre = (l: Line): number => Math.abs(l.rect.y + l.rect.height / 2 - p.y);
  // The centre distance only settles ties between lines whose boxes overlap.
  const near = lowest(lines, (l) => Math.hypot(gapX(l.rect, p), gapY(l.rect, p)) + centre(l) / 1000);
  if (!near) return null;
  const column = lines.filter((l) => l === near || overlap(l.rect.x, l.rect.width, near.rect.x, near.rect.width) > 0);
  const held = previous && column.find((l) => l.runs.some((r) => r.node === previous.startContainer));
  const line = held && gapY(held.rect, p) <= held.rect.height * STICKY_LINES ? held : lowest(column, (l) => gapY(l.rect, p) + centre(l) / 1000);
  if (!line || gapY(line.rect, p) > line.rect.height * SNAP_LINES) return null;
  const run = lowest(line.runs, (r) => gapX(r.rect, p) + gapY(r.rect, p) / 1000);
  if (!run) return null;
  const range = document.createRange();
  range.setStart(run.node, offsetInRun(run, p.x, back));
  return range;
}

/** The character edge of `run` closest to `x` (both in turned coordinates). */
function offsetInRun({ node, rect }: Run, x: number, back: QuarterTurns): number {
  const rtl = node.parentElement?.dir === "rtl";
  const length = node.data.length;
  if (x <= rect.x) return rtl ? length : 0;
  if (x >= rect.x + rect.width) return rtl ? 0 : length;
  const probe = document.createRange();
  let best = 0;
  let bestGap = Infinity;
  let at = 0;
  for (const char of node.data) {
    const end = at + char.length;
    probe.setStart(node, at);
    probe.setEnd(node, end);
    const c = probe.getBoundingClientRect();
    if (c.width > 0 && c.height > 0) {
      const box = turnRect({ x: c.left, y: c.top, width: c.width, height: c.height }, back);
      const left = Math.abs(x - box.x);
      const right = Math.abs(x - box.x - box.width);
      const gap = Math.min(left, right);
      if (gap < bestGap) {
        bestGap = gap;
        best = left <= right !== rtl ? at : end;
      }
    }
    at = end;
  }
  return best;
}

/** Which way the text layer's run holding `node` reads as displayed (Update014): the page's rotation plus the run's own angle. */
export function textDirection(node: Node): QuarterTurns {
  const el = node instanceof HTMLElement ? node : node.parentElement;
  const page = Number(el?.closest<HTMLElement>(".textLayer")?.dataset.mainRotation) || 0;
  const run = parseFloat(el?.closest("span")?.style.getPropertyValue("--rotate") ?? "") || 0;
  return ((((Math.round((page + run) / 90) % 4) + 4) % 4) as QuarterTurns);
}

/**
 * Client rects of the letters in `range`. Not range.getClientRects(): for a run that is selected whole, that is
 * the box of its element, which on iPad is padded out to the neighbouring text (textCells.ts).
 */
export function textRects(range: Range): DOMRect[] {
  const root = range.commonAncestorContainer;
  if (root instanceof Text) return [...range.getClientRects()];
  const out: DOMRect[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const part = document.createRange();
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (!range.intersectsNode(n) || !n.parentElement?.closest(".textLayer")) continue;
    part.setStart(n, n === range.startContainer ? range.startOffset : 0);
    part.setEnd(n, n === range.endContainer ? range.endOffset : n.data.length);
    if (!part.collapsed) out.push(...part.getClientRects());
  }
  return out;
}

/** Quads (one per line, displayed page points) covering `range` within one page. */
export function quadsForRangeOnPage(range: Range, page: HTMLElement, pageWidthPt: number): Quad[] {
  const text = textLayerOf(page);
  if (!text || !range.intersectsNode(text)) return [];
  const clip = document.createRange();
  clip.selectNodeContents(text);
  if (range.compareBoundaryPoints(Range.START_TO_START, clip) > 0) clip.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, clip) < 0) clip.setEnd(range.endContainer, range.endOffset);
  const root = page.getBoundingClientRect();
  const zoom = root.width / pageWidthPt || 1;
  const rects: Rect[] = textRects(clip).map((r) => ({
    x: (r.left - root.left) / zoom,
    y: (r.top - root.top) / zoom,
    width: r.width / zoom,
    height: r.height / zoom,
  }));
  return lineQuads(rects, textDirection(clip.startContainer));
}

/** The text selection, split by page, as quads ready for a highlight / underline. */
export function selectionQuads(range: Range, pageWidths: readonly number[]): { page: number; quads: Quad[] }[] {
  const out: { page: number; quads: Quad[] }[] = [];
  for (const el of document.querySelectorAll<HTMLElement>(".page[data-page]")) {
    const page = Number(el.dataset.page);
    const width = pageWidths[page - 1];
    if (!width) continue;
    const quads = quadsForRangeOnPage(range, el, width);
    if (quads.length > 0) out.push({ page, quads });
  }
  return out.sort((a, b) => a.page - b.page);
}

/** The current selection when it lies in PDF text (a text layer), else null. */
export function pdfTextSelection(): Range | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = node instanceof Element ? node : node.parentElement;
  if (!el?.closest(".textLayer, .page-stack")) return null;
  return range.toString().trim() ? range : null;
}

/** True when a client point lies on (or within `slop` px of) the selected text. */
export function pointInRange(range: Range, clientX: number, clientY: number, slop = 4): boolean {
  return textRects(range).some(
    (r) => clientX >= r.left - slop && clientX <= r.right + slop && clientY >= r.top - slop && clientY <= r.bottom + slop,
  );
}

/**
 * Drag-selects PDF text from a pointer press (mouse / ⌥-drag), snapping to the nearest text like the
 * highlight tool. Returns false when there is no text near the press. Only the pointer that pressed moves or
 * ends the selection: a palm resting next to the Pencil sends its own pointer events (Update017).
 */
export function startTextSelectionDrag(e: PointerEvent | MouseEvent): boolean {
  const anchor = caretAtPoint(e.clientX, e.clientY);
  const sel = window.getSelection();
  if (!sel) return false;
  sel.removeAllRanges();
  if (!anchor) return false;
  const base = { node: anchor.startContainer, offset: anchor.startOffset };
  const pointerId = "pointerId" in e ? e.pointerId : null;
  const other = (ev: PointerEvent): boolean => pointerId !== null && ev.pointerId !== pointerId;
  let last = anchor;
  const move = (ev: PointerEvent) => {
    if (other(ev)) return;
    const caret = caretAtPoint(ev.clientX, ev.clientY, last);
    if (!caret) return;
    last = caret;
    sel.setBaseAndExtent(base.node, base.offset, caret.startContainer, caret.startOffset);
  };
  const up = (ev: PointerEvent) => {
    if (other(ev)) return;
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
  return true;
}

/**
 * iPad, Annotate mode, text selected: iPadOS draws its own handles on the selection, and dragging one looks up
 * the text under the finger or Pencil in the page. The Annotate input layer covers the text, so the handle ran to
 * the end of the page (Update017). While this is true the input layer steps aside, as in Reading mode, until a tap
 * clears the selection. Not with Pen, Note and Text, whose next press must always reach the tool.
 */
export function usesNativeHandles(platform: Platform, tool: AnnotTool): boolean {
  return platform === "ios" && (tool === "select" || isTextMarkup(tool));
}

/** How close (px) a touch must be to an end of the selection to be a drag of its handle. */
const HANDLE_REACH = 32;

/** True when a client point is on one of the handles iPadOS draws at the two ends of the selected text. */
export function nearSelectionHandle(clientX: number, clientY: number): boolean {
  const range = pdfTextSelection();
  const rects = range ? textRects(range) : [];
  const first = rects[0];
  const last = rects[rects.length - 1];
  if (!first || !last) return false;
  const near = (x: number, y: number) => Math.hypot(clientX - x, clientY - y) <= HANDLE_REACH;
  return near(first.left, first.top) || near(last.right, last.bottom);
}

/** Selects the word under a client point (double-click on plain text in Reading mode). */
export function selectWordAt(clientX: number, clientY: number): void {
  const caret = caretAtPoint(clientX, clientY);
  const sel = window.getSelection();
  if (!caret || !sel || !(caret.startContainer instanceof Text)) return;
  const node = caret.startContainer;
  const s = node.data;
  let a = caret.startOffset;
  let b = caret.startOffset;
  while (a > 0 && /[\p{L}\p{N}_'-]/u.test(s[a - 1]!)) a--;
  while (b < s.length && /[\p{L}\p{N}_'-]/u.test(s[b]!)) b++;
  if (a === b) return;
  sel.setBaseAndExtent(node, a, node, b);
}
