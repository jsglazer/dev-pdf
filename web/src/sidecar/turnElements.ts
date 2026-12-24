import { turnPoint, type Point, type QuarterTurns, type Size } from "../geometry/coords";
import type { SidecarElement } from "./schema";

/**
 * Excalidraw markup after its page (`size` before the turn) is turned clockwise (Update014).
 *
 * Shapes, text and pictures turn about their own centre. Lines, arrows and pen strokes get turned points instead and keep their angle: Excalidraw turns those about the centre of the drawn curve, which their stored width and height do not give, and right-angled arrows must stay level.
 */
export function turnElements(elements: readonly SidecarElement[], turns: QuarterTurns, size: Size): SidecarElement[] {
  if (turns === 0) return [...elements];
  const types = new Map(elements.map((e) => [e.id, e.type]));
  return elements.map((e) => {
    const next: SidecarElement = { ...e, version: e.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) };
    const x = Number(e.x);
    const y = Number(e.y);
    const width = Number(e.width) || 0;
    const height = Number(e.height) || 0;
    if (Array.isArray(e.points)) {
      const swap = turns % 2 === 1;
      return {
        ...next,
        ...turnPoint({ x, y }, turns, size),
        points: e.points.map((p) => turnOffset(p, turns)),
        width: swap ? height : width,
        height: swap ? width : height,
        ...(e.lastCommittedPoint ? { lastCommittedPoint: turnOffset(e.lastCommittedPoint, turns) } : {}),
        ...(Array.isArray(e.fixedSegments)
          ? { fixedSegments: e.fixedSegments.map((s: Record<string, unknown>) => ({ ...s, start: turnOffset(s.start, turns), end: turnOffset(s.end, turns) })) }
          : {}),
      };
    }
    const c: Point = turnPoint({ x: x + width / 2, y: y + height / 2 }, turns, size);
    const place = { x: c.x - width / 2, y: c.y - height / 2 };
    // Excalidraw always draws the label of an arrow level.
    if (types.get(String(e.containerId)) === "arrow") return { ...next, ...place };
    // A frame cannot have an angle: its sides swap.
    if (e.type === "frame" || e.type === "magicframe") {
      const [w, h] = turns % 2 === 1 ? [height, width] : [width, height];
      return { ...next, x: c.x - w / 2, y: c.y - h / 2, width: w, height: h };
    }
    return { ...next, ...place, angle: ((Number(e.angle) || 0) + (turns * Math.PI) / 2) % (2 * Math.PI) };
  });
}

/** A point relative to its element's origin. */
function turnOffset(p: unknown, turns: QuarterTurns): unknown {
  if (!Array.isArray(p)) return p;
  const t = turnPoint({ x: Number(p[0]), y: Number(p[1]) }, turns, { width: 0, height: 0 });
  return [t.x, t.y, ...p.slice(2)];
}
