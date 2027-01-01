import { turnBack, turnRect, type QuarterTurns, type Rect } from "../geometry/coords";
import { boundsOfPoints, boundsOfQuads, lineQuads, type Annot, type Quad } from "./model";

/**
 * Overlapping highlights become one (Update018): the last colour wins, and the comments of all are kept.
 * Two highlights overlap when they cover some of the same text on the same line. The line boxes of neighbouring
 * lines often overlap by a hair, and that does not count.
 */

interface LineBox {
  dir: QuarterTurns;
  /** The quad's box, turned so that the text reads left to right. */
  rect: Rect;
}

/** Null for text at an angle, whose quads are never joined. */
function lineBox(q: Quad): LineBox | null {
  const turns = (Math.atan2(q[1].y - q[0].y, q[1].x - q[0].x) * 2) / Math.PI;
  if (Math.abs(turns - Math.round(turns)) > 0.05) return null;
  const dir = (((Math.round(turns) % 4) + 4) % 4) as QuarterTurns;
  return { dir, rect: turnRect(boundsOfPoints(q), turnBack(dir)) };
}

const shared = (a: number, aSize: number, b: number, bSize: number): number => Math.min(a + aSize, b + bSize) - Math.max(a, b);

/** The overlap along the line in points, or null when the two are not on one line. */
function overlapOnLine(a: LineBox, b: LineBox): number | null {
  if (a.dir !== b.dir) return null;
  const down = shared(a.rect.y, a.rect.height, b.rect.y, b.rect.height);
  return down > Math.min(a.rect.height, b.rect.height) / 2 ? shared(a.rect.x, a.rect.width, b.rect.x, b.rect.width) : null;
}

const contains = (a: Rect, b: Rect): boolean => a.x <= b.x + 1 && a.y <= b.y + 1 && a.x + a.width >= b.x + b.width - 1 && a.y + a.height >= b.y + b.height - 1;

export function highlightsOverlap(a: readonly Quad[], b: readonly Quad[]): boolean {
  const boxes = b.map(lineBox);
  return a.some((q) => {
    const box = lineBox(q);
    return !!box && boxes.some((o) => !!o && (overlapOnLine(box, o) ?? 0) > 0.5);
  });
}

/** Joins the quads that overlap or touch on one line, in reading order. */
export function mergeQuads(quads: readonly Quad[]): Quad[] {
  const boxes: LineBox[] = [];
  const angled: Quad[] = [];
  for (const q of quads) {
    let box = lineBox(q);
    if (!box) {
      angled.push(q);
      continue;
    }
    for (let i = 0; i < boxes.length; ) {
      const o: LineBox = boxes[i]!;
      const along = overlapOnLine(box, o);
      const [low, high] = [Math.min(o.rect.height, box.rect.height), Math.max(o.rect.height, box.rect.height)];
      // A tall area marked on a scan is not stretched to take in a line that only reaches into it.
      if (along === null || along < -0.5 || (high > 2 * low && !contains(o.rect, box.rect) && !contains(box.rect, o.rect))) {
        i++;
        continue;
      }
      const x = Math.min(o.rect.x, box.rect.x);
      const y = Math.min(o.rect.y, box.rect.y);
      box = {
        dir: box.dir,
        rect: {
          x,
          y,
          width: Math.max(o.rect.x + o.rect.width, box.rect.x + box.rect.width) - x,
          height: Math.max(o.rect.y + o.rect.height, box.rect.y + box.rect.height) - y,
        },
      };
      boxes.splice(i, 1);
      i = 0; // the joined box may reach one that was passed over
    }
    boxes.push(box);
  }
  boxes.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  return [...boxes.flatMap((b) => lineQuads([turnRect(b.rect, b.dir)], b.dir)), ...angled];
}

/**
 * `list` with highlight `next` added (or put in place of the one with its id), joined with every highlight it
 * overlaps. A new one takes over the oldest of them, so that annotation keeps its author and dates.
 */
export function addHighlight(list: readonly Annot[], next: Annot): Annot[] {
  const exists = list.some((a) => a.id === next.id);
  const gone = new Set<string>();
  let quads = next.quads ?? [];
  for (let found = true; found; ) {
    found = false;
    for (const a of list) {
      if (a.page !== next.page || a.kind !== "highlight" || a.id === next.id || gone.has(a.id) || !highlightsOverlap(a.quads ?? [], quads)) continue;
      gone.add(a.id);
      quads = mergeQuads([...(a.quads ?? []), ...quads]);
      found = true;
    }
  }
  const joined = list.filter((a) => gone.has(a.id));
  const contents = [...new Set([...joined.map((a) => a.contents), next.contents].filter((c) => c.trim()))].join("\n");
  const id = exists ? next.id : (joined[0]?.id ?? next.id);
  const merged: Annot = { ...next, id, quads, rect: boundsOfQuads(quads), contents };
  const out = list.filter((a) => a.id === id || !gone.has(a.id)).map((a) => (a.id === id ? merged : a));
  return exists || joined.length > 0 ? out : [...out, merged];
}
