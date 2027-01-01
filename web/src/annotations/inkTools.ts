import type { Point, Rect } from "../geometry/coords";
import { boundsOfPoints, distToSegment, inkBounds, insideShape, isShape, shapeOutline, type Annot } from "./model";

/** The eraser and the area selection (Update018): pure operations on pen strokes and shapes. */

const between = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

/** Specks shorter than this (points) left over by the eraser go too. */
const MIN_PIECE = 0.5;

/**
 * What is left of a stroke after an eraser of radius `r` moved from `from` to `to`: the remaining pieces, or null
 * when it was not touched. The points that stay are the stroke's own; only the cut ends are new.
 */
export function erasePath(path: readonly Point[], from: Point, to: Point, r: number): Point[][] | null {
  const erased = (p: Point) => distToSegment(p, from, to) <= r;
  const first = path[0];
  if (!first) return null;
  if (path.length === 1) return erased(first) ? [] : null;
  const pieces: Point[][] = [];
  let touched = erased(first);
  let gone = touched;
  let piece: Point[] = gone ? [] : [first];
  const finish = () => {
    const length = piece.reduce((sum, p, i) => (i === 0 ? 0 : sum + dist(piece[i - 1]!, p)), 0);
    if (length >= MIN_PIECE) pieces.push(piece);
    piece = [];
  };
  for (let i = 1; i < path.length; i++) {
    const [a, b] = [path[i - 1]!, path[i]!];
    const steps = Math.max(1, Math.ceil(dist(a, b) / (r / 2)));
    for (let k = 1; k <= steps; k++) {
      const now = erased(between(a, b, k / steps));
      if (now === gone) continue;
      // The edge of the eraser lies between the last two steps.
      let lo = (k - 1) / steps;
      let hi = k / steps;
      for (let n = 0; n < 12; n++) {
        const mid = (lo + hi) / 2;
        if (erased(between(a, b, mid)) === gone) lo = mid;
        else hi = mid;
      }
      piece.push(between(a, b, gone ? hi : lo));
      if (now) finish();
      touched = true;
      gone = now;
    }
    if (!gone) piece.push(b);
  }
  if (!gone) finish();
  return touched ? pieces : null;
}

/** Erases pen strokes on `page` along a move of the eraser; returns `list` itself when nothing was touched. */
export function eraseInk(list: readonly Annot[], page: number, from: Point, to: Point, r: number): readonly Annot[] {
  const reach = boundsOfPoints([from, to], r);
  let changed = false;
  const out = list.flatMap((a) => {
    if (a.page !== page || a.kind !== "ink" || !a.paths || !touches(a.rect, reach)) return [a];
    let hit = false;
    const paths = a.paths.flatMap((p) => {
      const left = erasePath(p, from, to, r);
      if (left) hit = true;
      return left ?? [p];
    });
    if (!hit) return [a];
    changed = true;
    return paths.length > 0 ? [{ ...a, paths, rect: inkBounds(paths, a.strokeWidth ?? 1) }] : [];
  });
  return changed ? out : list;
}

const touches = (a: Rect, b: Rect): boolean => a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;

/** True when the path runs through (or lies in) `r`. */
export function pathMeetsRect(path: readonly Point[], r: Rect): boolean {
  const x2 = r.x + r.width;
  const y2 = r.y + r.height;
  const first = path[0];
  if (path.length === 1 && first) return first.x >= r.x && first.x <= x2 && first.y >= r.y && first.y <= y2;
  return path.some((b, i) => {
    const a = path[i - 1];
    if (!a) return false;
    // Liang–Barsky: clip the segment to the rectangle.
    let t0 = 0;
    let t1 = 1;
    const [dx, dy] = [b.x - a.x, b.y - a.y];
    for (const [p, q] of [[-dx, a.x - r.x], [dx, x2 - a.x], [-dy, a.y - r.y], [dy, y2 - a.y]] as const) {
      if (p === 0) {
        if (q < 0) return false;
      } else if (p < 0) t0 = Math.max(t0, q / p);
      else t1 = Math.min(t1, q / p);
    }
    return t0 <= t1;
  });
}

/** One annotation of an area selection. `paths`: only these strokes of a pen annotation (absent: all of it). */
export interface AreaItem {
  id: string;
  paths?: readonly number[];
}

export interface AreaSelection {
  page: number;
  items: readonly AreaItem[];
}

/** The pen strokes and shapes of `page` that `r` touches; every other kind of annotation is left out. */
export function selectArea(list: readonly Annot[], page: number, r: Rect): AreaSelection | null {
  const items: AreaItem[] = [];
  const middle = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  for (const a of list) {
    if (a.page !== page) continue;
    if (a.kind === "ink" || a.kind === "line") {
      const paths = (a.paths ?? []).flatMap((p, i) => (pathMeetsRect(p, r) ? [i] : []));
      if (paths.length > 0) items.push(paths.length === a.paths?.length ? { id: a.id } : { id: a.id, paths });
    } else if (isShape(a.kind) && (pathMeetsRect(shapeOutline(a), r) || (a.fill && insideShape(a, middle)))) {
      items.push({ id: a.id });
    }
  }
  return items.length > 0 ? { page, items } : null;
}

/** The selection as it stands in `list` (after an undo, say): what no longer exists is dropped. */
export function refreshArea(list: readonly Annot[], area: AreaSelection): AreaSelection | null {
  const items = area.items.filter((it) => {
    const a = list.find((x) => x.id === it.id);
    return !!a && (it.paths ?? []).every((i) => i < (a.paths?.length ?? 0));
  });
  if (items.length === area.items.length) return area;
  return items.length > 0 ? { ...area, items } : null;
}

export function areaBounds(list: readonly Annot[], area: AreaSelection): Rect {
  const corners = area.items.flatMap((it) => {
    const a = list.find((x) => x.id === it.id);
    if (!a) return [];
    const r = it.paths ? inkBounds(it.paths.map((i) => a.paths?.[i] ?? []), a.strokeWidth ?? 1) : a.rect;
    return [{ x: r.x, y: r.y }, { x: r.x + r.width, y: r.y + r.height }];
  });
  return boundsOfPoints(corners);
}

/** Splits off the strokes selected out of larger pen annotations, so that every selected annotation is selected whole. */
export function splitArea(list: readonly Annot[], area: AreaSelection, newId: () => string): { list: readonly Annot[]; ids: Set<string> } {
  const ids = new Set<string>();
  const out = list.flatMap((a) => {
    const item = area.items.find((it) => it.id === a.id);
    if (!item) return [a];
    if (!item.paths) {
      ids.add(a.id);
      return [a];
    }
    const chosen = new Set(item.paths);
    const part = (keep: boolean): Pick<Annot, "paths" | "rect"> => {
      const paths = (a.paths ?? []).filter((_, i) => chosen.has(i) === keep);
      return { paths, rect: inkBounds(paths, a.strokeWidth ?? 1) };
    };
    const id = newId();
    ids.add(id);
    return [{ ...a, ...part(false) }, { ...a, id, contents: "", ...part(true) }];
  });
  return { list: out, ids };
}
