import { turnBack, turnRect, type QuarterTurns, type Rect } from "../geometry/coords";
import { groupLines, setOwnBox, textRuns, type Line } from "./textSelection";

/**
 * Hit areas for the iPad's own selection handles (Update017). Where a handle is dragged over a spot without text
 * (between the pieces of a formula, past the end of a line, between paragraphs) WebKit takes the first or last
 * text of the page, so the selection jumped. Each run therefore gets padding (.text-cell in styles.css) that reaches halfway to its neighbours, or to the page edge when it has none on that side.
 */
export interface Reach {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const right = (r: Rect): number => r.x + r.width;
const bottom = (r: Rect): number => r.y + r.height;
/** The two boxes share more than a pixel of height / width. */
const sameBand = (a: Rect, b: Rect): boolean => Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y) > 1;
const sameColumn = (a: Rect, b: Rect): boolean => Math.min(right(a), right(b)) - Math.max(a.x, b.x) > 1;

/** How far each run's area reaches past its box, by run index. Boxes and `page` are turned so the text reads left to right. */
export function runReach(runs: readonly Rect[], page: Rect): Reach[] {
  const out: Reach[] = runs.map(() => ({ left: 0, right: 0, top: 0, bottom: 0 }));
  const lines: Line<{ rect: Rect; index: number }>[] = groupLines(runs.map((rect, index) => ({ rect, index })));
  // Sideways first: halfway to the next line of text in the same band (another column), else to the page edge.
  const wide = lines.map((l) => {
    const r = l.rect;
    let x1 = page.x;
    let x2 = right(page);
    for (const o of lines) {
      if (o === l || !sameBand(o.rect, r)) continue;
      if (right(o.rect) <= r.x) x1 = Math.max(x1, (right(o.rect) + r.x) / 2);
      else if (o.rect.x >= right(r)) x2 = Math.min(x2, (right(r) + o.rect.x) / 2);
    }
    return { x: x1, y: r.y, width: x2 - x1, height: r.height };
  });
  lines.forEach((l, i) => {
    const area = wide[i]!;
    let y1 = page.y;
    let y2 = bottom(page);
    wide.forEach((o, k) => {
      if (k === i || !sameColumn(o, area)) return;
      if (o.y + o.height / 2 < area.y + area.height / 2) y1 = Math.max(y1, Math.min(area.y, (bottom(o) + area.y) / 2));
      else y2 = Math.min(y2, Math.max(bottom(area), (bottom(area) + o.y) / 2));
    });
    for (const { rect: r, index } of l.runs) {
      const others = l.runs.filter((o) => o.index !== index).map((o) => o.rect);
      const before = others.filter((o) => right(o) <= r.x + 1).map((o) => (right(o) + r.x) / 2);
      const after = others.filter((o) => o.x >= right(r) - 1).map((o) => (right(r) + o.x) / 2);
      // An accent or index stacked on another run stays its own size up and down, or it would cover that run.
      const stacked = others.some((o) => sameColumn(o, r));
      const x1 = before.length > 0 ? Math.max(...before) : stacked && r.x > l.rect.x ? r.x : area.x;
      const x2 = after.length > 0 ? Math.min(...after) : stacked && right(r) < right(l.rect) ? right(r) : right(area);
      out[index] = {
        left: Math.max(0, r.x - x1),
        right: Math.max(0, x2 - right(r)),
        top: stacked ? 0 : Math.max(0, r.y - y1),
        bottom: stacked ? 0 : Math.max(0, y2 - bottom(r)),
      };
    }
  });
  return out;
}

/** Sets the areas on a rendered text layer (iPad only: the Mac has no handles). In em of each run, so they follow the zoom. */
export function layOutTextCells(text: HTMLElement): void {
  if (!text.closest(".ios")) return;
  const root = text.getBoundingClientRect();
  if (root.width <= 0 || root.height <= 0) return;
  for (const span of text.querySelectorAll(".text-cell")) {
    span.classList.remove("text-cell");
    setOwnBox(span, null);
  }
  const all = textRuns(text);
  const cells: { span: HTMLElement; reach: number[]; own: Rect }[] = [];
  for (const dir of [0, 1, 2, 3] as QuarterTurns[]) {
    const runs = all.filter((r) => r.dir === dir);
    if (runs.length === 0) continue;
    const back = turnBack(dir);
    const rects = runs.map((r) => turnRect(r.client, back));
    const reach = runReach(rects, turnRect({ x: root.left, y: root.top, width: root.width, height: root.height }, back));
    runs.forEach(({ node }, i) => {
      const span = node.parentElement!;
      const em = parseFloat(getComputedStyle(span).fontSize);
      if (!(em > 0) || span.offsetWidth <= 0 || span.offsetHeight <= 0) return;
      // The run is scaled to its box by a transform; its padding is laid out before that.
      const sx = (rects[i]!.width / span.offsetWidth) * em; // screen px per em, along the text
      const sy = (rects[i]!.height / span.offsetHeight) * em;
      const r = reach[i]!;
      const { width, height } = rects[i]!;
      const w = r.left + width + r.right;
      const h = r.top + height + r.bottom;
      cells.push({
        span,
        reach: [r.top / sy, r.right / sx, r.bottom / sy, r.left / sx],
        own: { x: r.left / w, y: r.top / h, width: width / w, height: height / h },
      });
    });
  }
  // Written after every box has been read, so the page is laid out once.
  for (const { span, reach, own } of cells) {
    setOwnBox(span, own);
    ["--cell-top", "--cell-right", "--cell-bottom", "--cell-left"].forEach((name, i) => span.style.setProperty(name, `${reach[i]!.toFixed(3)}em`));
    span.classList.add("text-cell");
  }
}
