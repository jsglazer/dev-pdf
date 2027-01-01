import { turnBack, turnPoint, turnRect, turnSize, type Point, type QuarterTurns, type Rect, type Size } from "../geometry/coords";

/**
 * Native PDF annotations (Update002). Unlike Excalidraw markup, these live inside the PDF file itself as
 * real annotation objects (/Highlight, /Underline, /StrikeOut, /Text, /Ink, /FreeText), so Preview,
 * PDF Expert, Acrobat and every other viewer show them.
 *
 * The model is plain data in DISPLAYED page points (top-left origin, rotation applied), the same space as
 * the Excalidraw scene. pdfAnnotations.ts converts to and from PDF user space.
 */

export type AnnotKind = "highlight" | "underline" | "strikeout" | "note" | "ink" | "freetext" | ShapeKind;
/** Shapes (Update018): /Line, /Square and /Circle. A circle is an oval with equal sides. */
export type ShapeKind = "line" | "rect" | "oval";
export type TextMarkupKind = "highlight" | "underline" | "strikeout";

export interface RGB {
  r: number;
  g: number;
  b: number;
}

/** A quadrilateral around one run of text: upper-left, upper-right, lower-left, lower-right (PDF order). */
export type Quad = readonly [Point, Point, Point, Point];

export interface Annot {
  /** Stable id for this session: `r<obj>_<gen>` for annotations read from the PDF, `n<seq>` for new ones. */
  id: string;
  page: number;
  kind: AnnotKind;
  color: RGB;
  /** 0..1 (/CA). */
  opacity: number;
  /** Bounds in displayed points. */
  rect: Rect;
  /** Text markup only. */
  quads?: readonly Quad[];
  /** Ink: one polyline per stroke. Line: one path with its two ends. */
  paths?: readonly (readonly Point[])[];
  /** Ink and shapes: stroke width in points. A rectangle's or oval's `rect` is the middle of its outline. */
  strokeWidth?: number;
  /** Rectangle and oval: background colour (absent: none) and its opacity, 0..1. */
  fill?: RGB;
  fillOpacity?: number;
  /** Note comment, free-text body, or the comment attached to a markup. */
  contents: string;
  /** Free text only: font size in points. */
  fontSize?: number;
}

export const isTextMarkup = (k: string): k is TextMarkupKind =>
  k === "highlight" || k === "underline" || k === "strikeout";

export const isShape = (k: string): k is ShapeKind => k === "line" || k === "rect" || k === "oval";

/** The six swatches the tool strip offers (PDF Expert-like). */
export const PALETTE: readonly { name: string; color: RGB }[] = [
  { name: "Yellow", color: { r: 1, g: 0.85, b: 0.1 } },
  { name: "Green", color: { r: 0.3, g: 0.85, b: 0.35 } },
  { name: "Blue", color: { r: 0.25, g: 0.6, b: 1 } },
  { name: "Pink", color: { r: 1, g: 0.4, b: 0.7 } },
  { name: "Red", color: { r: 0.9, g: 0.15, b: 0.15 } },
  { name: "Black", color: { r: 0, g: 0, b: 0 } },
];

/** Widths offered for the pen and for shape outlines, in points. */
export const INK_WIDTHS = [0.25, 0.5, 0.75, 1, 2, 4] as const;
export const DEFAULT_INK_WIDTH = 2;
export const DEFAULT_SHAPE_WIDTH = 1;
export const FREETEXT_SIZES = [10, 14, 20] as const;
export const NOTE_SIZE = 20;
export const FREETEXT_PADDING = 2;
export const FREETEXT_LINE_HEIGHT = 1.2;

export function cssColor(c: RGB, alpha = 1): string {
  const ch = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return alpha >= 1 ? `rgb(${ch(c.r)}, ${ch(c.g)}, ${ch(c.b)})` : `rgba(${ch(c.r)}, ${ch(c.g)}, ${ch(c.b)}, ${alpha})`;
}

export function sameColor(a: RGB, b: RGB): boolean {
  return Math.abs(a.r - b.r) < 0.01 && Math.abs(a.g - b.g) < 0.01 && Math.abs(a.b - b.b) < 0.01;
}

// ---- geometry -------------------------------------------------------------------------------------

export function quadFromRect(r: Rect): Quad {
  return [
    { x: r.x, y: r.y },
    { x: r.x + r.width, y: r.y },
    { x: r.x, y: r.y + r.height },
    { x: r.x + r.width, y: r.y + r.height },
  ];
}

export function boundsOfPoints(points: readonly Point[], pad = 0): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX - pad, y: minY - pad, width: maxX - minX + 2 * pad, height: maxY - minY + 2 * pad };
}

export function boundsOfQuads(quads: readonly Quad[]): Rect {
  return boundsOfPoints(quads.flat());
}

/**
 * Merges the client rects of a text selection into one rect per line: rects that overlap vertically by
 * more than half the smaller height are the same line. Input and output in displayed page points.
 */
export function mergeLineRects(rects: readonly Rect[]): Rect[] {
  const usable = rects.filter((r) => r.width > 0.5 && r.height > 0.5).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Rect[] = [];
  for (const r of usable) {
    const line = lines.find((l) => {
      const overlap = Math.min(l.y + l.height, r.y + r.height) - Math.max(l.y, r.y);
      return overlap > Math.min(l.height, r.height) / 2;
    });
    if (!line) {
      lines.push({ ...r });
      continue;
    }
    const x1 = Math.min(line.x, r.x);
    const y1 = Math.min(line.y, r.y);
    const x2 = Math.max(line.x + line.width, r.x + r.width);
    const y2 = Math.max(line.y + line.height, r.y + r.height);
    Object.assign(line, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
  }
  return lines;
}

/** One quad per line of the text boxes `rects`, for text that reads in direction `dir` (Update014): its corners follow the text, so an underline runs under the letters. */
export function lineQuads(rects: readonly Rect[], dir: QuarterTurns): Quad[] {
  const none = { width: 0, height: 0 };
  return mergeLineRects(rects.map((r) => turnRect(r, turnBack(dir)))).map((r) => {
    const q = quadFromRect(r);
    const turn = (p: Point) => turnPoint(p, dir, none);
    return [turn(q[0]), turn(q[1]), turn(q[2]), turn(q[3])];
  });
}

const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y });
const mul = (a: Point, k: number): Point => ({ x: a.x * k, y: a.y * k });
const len = (a: Point) => Math.hypot(a.x, a.y);

/**
 * The filled polygon an underline / strike-out draws for one quad: a strip along the bottom edge
 * (underline) or through the middle (strike-out), thickness ≈ 7 % of the line height, min 0.75 pt.
 * Works for quads at any angle, so markup made by other apps on rotated text still draws correctly.
 */
export function lineStrip(quad: Quad, kind: "underline" | "strikeout"): Point[] {
  const [ul, ur, ll, lr] = quad;
  const upVec = sub(ul, ll);
  const h = len(upVec) || 1;
  const up = mul(upVec, 1 / h);
  const t = Math.max(0.75, h * 0.07);
  let a: Point;
  let b: Point;
  if (kind === "underline") {
    a = add(ll, mul(up, h * 0.04));
    b = add(lr, mul(up, h * 0.04));
  } else {
    a = mul(add(ul, ll), 0.5);
    b = mul(add(ur, lr), 0.5);
    a = add(a, mul(up, -t / 2));
    b = add(b, mul(up, -t / 2));
  }
  return [a, b, add(b, mul(up, t)), add(a, mul(up, t))];
}

/** Drops points closer than `minDist` to the previous kept point (keeps the last point). */
export function simplifyPath(points: readonly Point[], minDist = 0.6): Point[] {
  if (points.length <= 2) return [...points];
  const out: Point[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    if (len(sub(p, out[out.length - 1]!)) >= minDist) out.push(p);
  }
  out.push(points[points.length - 1]!);
  return out;
}

export function inkBounds(paths: readonly (readonly Point[])[], strokeWidth: number): Rect {
  return boundsOfPoints(paths.flat(), strokeWidth / 2 + 1);
}

function pointInPolygon(p: Point, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function distToSegment(p: Point, a: Point, b: Point): number {
  const ab = sub(b, a);
  const l2 = ab.x * ab.x + ab.y * ab.y;
  if (l2 === 0) return len(sub(p, a));
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / l2));
  return len(sub(p, add(a, mul(ab, t))));
}

function distToPath(p: Point, path: readonly Point[]): number {
  let best = path[0] ? len(sub(p, path[0])) : Infinity;
  for (let k = 1; k < path.length; k++) best = Math.min(best, distToSegment(p, path[k - 1]!, path[k]!));
  return best;
}

// ---- shapes (Update018) ---------------------------------------------------------------------------

/** The outline of a rectangle or oval as a closed path. */
export function shapeOutline(a: Pick<Annot, "kind" | "rect">): Point[] {
  const { x, y, width: w, height: h } = a.rect;
  if (a.kind !== "oval") return [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }, { x, y }];
  return Array.from({ length: 49 }, (_, i) => {
    const t = (i / 48) * 2 * Math.PI;
    return { x: x + (w / 2) * (1 + Math.cos(t)), y: y + (h / 2) * (1 + Math.sin(t)) };
  });
}

export function insideShape(a: Pick<Annot, "kind" | "rect">, p: Point): boolean {
  return pointInPolygon(p, shapeOutline(a));
}

export interface ShapeGeometry {
  kind: ShapeKind;
  rect: Rect;
  paths?: readonly (readonly Point[])[];
}

/** The shape between the two ends of a drag. `even`: equal sides (a circle or square), or a line at a multiple of 45°. */
export function shapeBetween(kind: ShapeKind, a: Point, b: Point, strokeWidth: number, even = false): ShapeGeometry {
  let end = b;
  const d = sub(b, a);
  if (even && kind === "line") {
    const step = Math.PI / 4;
    const angle = Math.round(Math.atan2(d.y, d.x) / step) * step;
    end = add(a, { x: Math.cos(angle) * len(d), y: Math.sin(angle) * len(d) });
  } else if (even) {
    const side = Math.max(Math.abs(d.x), Math.abs(d.y));
    end = add(a, { x: d.x < 0 ? -side : side, y: d.y < 0 ? -side : side });
  }
  if (kind === "line") return { kind, rect: inkBounds([[a, end]], strokeWidth), paths: [[a, end]] };
  return { kind, rect: boundsOfPoints([a, end]) };
}

/** Oval with equal sides: resizing keeps it a circle. */
export const isCircle = (a: Pick<Annot, "kind" | "rect">): boolean => a.kind === "oval" && Math.abs(a.rect.width - a.rect.height) < 0.05;

/** The points a selected shape is resized by, each with the point that stays put. */
export function shapeHandles(a: Annot): { at: Point; fixed: Point }[] {
  if (a.kind === "line") {
    const [p, q] = a.paths?.[0] ?? [];
    return p && q ? [{ at: p, fixed: q }, { at: q, fixed: p }] : [];
  }
  if (a.kind !== "rect" && a.kind !== "oval") return [];
  const c = quadFromRect(a.rect);
  return [0, 1, 2, 3].map((i) => ({ at: c[i]!, fixed: c[3 - i]! }));
}

/** `a` moved by (dx, dy) displayed points. */
export function translateAnnot(a: Annot, dx: number, dy: number): Annot {
  const by = { x: dx, y: dy };
  return { ...a, rect: { ...a.rect, x: a.rect.x + dx, y: a.rect.y + dy }, ...(a.paths ? { paths: a.paths.map((p) => p.map((q) => add(q, by))) } : {}) };
}

/** `a` with another stroke width; the bounds of ink and lines include the stroke. */
export function withStrokeWidth(a: Annot, strokeWidth: number): Annot {
  return { ...a, strokeWidth, ...(a.paths ? { rect: inkBounds(a.paths, strokeWidth) } : {}) };
}

const inRect = (p: Point, r: Rect, slop: number) =>
  p.x >= r.x - slop && p.x <= r.x + r.width + slop && p.y >= r.y - slop && p.y <= r.y + r.height + slop;

/** Topmost annotation under `p` (displayed points); `slop` is the touch tolerance in points. */
export function hitTest(annots: readonly Annot[], p: Point, slop: number): Annot | null {
  for (let i = annots.length - 1; i >= 0; i--) {
    const a = annots[i]!;
    if (!inRect(p, a.rect, slop)) continue;
    switch (a.kind) {
      case "highlight":
      case "underline":
      case "strikeout":
        // The whole line box selects, as in PDF Expert, even for a thin underline.
        if ((a.quads ?? []).some((q) => pointInPolygon(p, [q[0], q[1], q[3], q[2]]) || inRect(p, boundsOfPoints(q), slop / 2)))
          return a;
        break;
      case "rect":
      case "oval":
        if (a.fill && insideShape(a, p)) return a;
        if (distToPath(p, shapeOutline(a)) <= (a.strokeWidth ?? 1) / 2 + slop) return a;
        break;
      case "ink":
      case "line":
        for (const path of a.paths ?? []) {
          if (distToPath(p, path) <= (a.strokeWidth ?? 1) / 2 + slop) return a;
        }
        break;
      default:
        return a; // notes and free text: their rect
    }
  }
  return null;
}

/** Splits free text into its hard lines (the line breaks the user typed). */
export function textLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** Default width of a new text box, in points (narrower when the page edge is closer). */
export const FREETEXT_DEFAULT_WIDTH = 220;
/** Narrowest a text box may be resized to, in points. */
export const FREETEXT_MIN_WIDTH = 30;

export type Measure = (s: string, size: number) => number;

/**
 * Word-wraps free text to `width` points (the text box's inner width): each typed line is broken at
 * spaces so it fits, and a single word longer than the box is broken between characters. Typed line
 * breaks and blank lines are kept.
 */
export function wrapText(text: string, width: number, fontSize: number, measure: Measure): string[] {
  const max = Math.max(width, fontSize) + 0.5; // tolerance: boxes sized to their longest line stay one line
  const out: string[] = [];
  for (const hard of textLines(text)) {
    if (measure(hard, fontSize) <= max) {
      out.push(hard);
      continue;
    }
    let line = "";
    for (const word of hard.split(/(?<= )/)) {
      // `word` keeps its trailing space; a line may overflow only by trailing spaces.
      if (measure((line + word).trimEnd(), fontSize) <= max) {
        line += word;
        continue;
      }
      if (line) out.push(line.trimEnd());
      line = "";
      let rest = word;
      while (measure(rest.trimEnd(), fontSize) > max) {
        let n = 1;
        while (n < rest.length && measure(rest.slice(0, n + 1), fontSize) <= max) n++;
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    out.push(line.trimEnd());
  }
  return out;
}

/** The lines a text box draws: its text wrapped to the box's inner width. */
export function freeTextLines(a: Pick<Annot, "contents" | "rect" | "fontSize">, measure: Measure): string[] {
  return wrapText(a.contents, a.rect.width - 2 * FREETEXT_PADDING, a.fontSize ?? 14, measure);
}

/** Text-box rect with its top-left at `at` and outer width `width`: tall enough for the wrapped text. */
export function freeTextRect(at: Point, text: string, fontSize: number, width: number, measure: Measure): Rect {
  const lines = wrapText(text, width - 2 * FREETEXT_PADDING, fontSize, measure);
  const height = Math.max(1, lines.length) * fontSize * FREETEXT_LINE_HEIGHT;
  return { x: at.x, y: at.y, width, height: height + 2 * FREETEXT_PADDING };
}

/**
 * A text box's width capped at the page's right edge. Boxes made by 1.0.7 (sized to their longest line)
 * can be far wider than the page; they wrap at the edge instead of running off it.
 */
export function clampFreeTextWidth(x: number, width: number, pageWidth: number): number {
  return Math.min(width, Math.max(FREETEXT_MIN_WIDTH * 2, pageWidth - x - 12));
}

/** Width for a new text box at `x` on a page `pageWidth` points wide. */
export function newFreeTextWidth(x: number, pageWidth: number): number {
  return Math.max(FREETEXT_MIN_WIDTH * 2, Math.min(FREETEXT_DEFAULT_WIDTH, pageWidth - x - 12));
}

/**
 * The annotation after its page (`size` before the turn) is turned clockwise (Update014). Marks and ink turn with the page. Notes and text boxes keep their size and stay upright, centred on the same spot and kept on the page.
 */
export function turnAnnot(a: Annot, turns: QuarterTurns, size: Size): Annot {
  if (turns === 0) return a;
  const turn = (p: Point) => turnPoint(p, turns, size);
  const { x, y, width, height } = a.rect;
  if (a.kind === "note" || a.kind === "freetext") {
    const c = turn({ x: x + width / 2, y: y + height / 2 });
    const page = turnSize(size, turns);
    const keep = (v: number, room: number) => Math.max(0, Math.min(v, room));
    return { ...a, rect: { x: keep(c.x - width / 2, page.width - width), y: keep(c.y - height / 2, page.height - height), width, height } };
  }
  return {
    ...a,
    rect: boundsOfPoints([turn({ x, y }), turn({ x: x + width, y: y + height })]),
    ...(a.quads ? { quads: a.quads.map((q): Quad => [turn(q[0]), turn(q[1]), turn(q[2]), turn(q[3])]) } : {}),
    ...(a.paths ? { paths: a.paths.map((path) => path.map(turn)) } : {}),
  };
}
