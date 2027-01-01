import type { Platform } from "../bridge/protocol";
import type { Mode } from "../controller/documentController";

/**
 * Input routing (D3, D4) — pure decisions, so they are testable without a browser.
 *
 * - iPad markup mode: Apple Pencil draws (Excalidraw penMode); finger touches never reach Excalidraw: the
 *   browser scrolls the document with them, as in reading mode (Update018), and two fingers move and zoom it
 *   through the ZoomController.
 * - macOS markup mode: mouse/trackpad draws; scroll wheel scrolls the document; ctrl+wheel (trackpad
 *   pinch) zooms through the ZoomController.
 * - iPad annotate mode: once an Apple Pencil has been used in this session, the same split (Pencil
 *   annotates, fingers scroll and pinch). Without a Pencil (Update004) one finger uses the tool and two
 *   fingers scroll and pinch, so the tools work with a finger alone.
 * - Excalidraw never receives wheel or gesture events, so it can never pan or zoom on its own.
 */

export type PointerRoute = "excalidraw" | "documentPan" | "native" | "fingerTool";

/**
 * - `stylusSeen`: an Apple Pencil has touched the page in this session. Until then, a finger in Annotate
 *   mode on iPad is the tool ("fingerTool": one finger annotates, two fingers scroll and pinch).
 */
export function routePointer(pointerType: string, platform: Platform, mode: Mode, stylusSeen = true): PointerRoute {
  if (mode === "reading") return "native";
  if (pointerType === "touch") {
    if (platform === "macos") return "native";
    if (mode === "annotate" && !stylusSeen) return "fingerTool";
    return "documentPan";
  }
  return "excalidraw";
}

let stylusSeenFlag = false;

/** True once an Apple Pencil (pointerType "pen") has been used in this web view. */
export function stylusSeen(): boolean {
  return stylusSeenFlag;
}

/** Records a pointer type; the first "pen" switches iPad Annotate mode to Pencil-annotates / finger-scrolls. */
export function noteStylus(pointerType: string): void {
  if (pointerType === "pen") stylusSeenFlag = true;
}

/** Test hook. */
export function resetStylusSeen(): void {
  stylusSeenFlag = false;
}

/**
 * Dispatched on window when a second finger lands while the first is annotating: the annotation layer
 * drops the drag in progress (no stray mark) and the two fingers scroll / pinch instead.
 */
export const CANCEL_ANNOT_DRAG_EVENT = "pdfmarkup:cancel-annot-drag";

/** Wheel events over the live layer: ctrl+wheel → our zoom; plain wheel → document scroll. Never Excalidraw. */
export type WheelRoute = "zoom" | "documentScroll";

export function routeWheel(ctrlKey: boolean): WheelRoute {
  return ctrlKey ? "zoom" : "documentScroll";
}

/** Converts a ctrl+wheel deltaY (trackpad pinch on macOS WebKit) to a multiplicative zoom factor. */
export function wheelZoomFactor(deltaY: number): number {
  const clamped = Math.max(-50, Math.min(50, deltaY));
  return Math.exp(-clamped / 100);
}

let toolDragFlag = false;

/** The annotation layer has a drag in progress (a tool, a move, a handle), so a finger on the page must not scroll it. */
export function setToolDrag(active: boolean): void {
  toolDragFlag = active;
}

export function toolDragActive(): boolean {
  return toolDragFlag;
}

interface TouchLike {
  clientX: number;
  clientY: number;
  /** Safari: "stylus" for the Apple Pencil. */
  touchType?: string;
}

/** The fingers among the touches on the screen. */
export function fingersOf<T extends TouchLike>(touches: ArrayLike<T>): T[] {
  return Array.from(touches).filter((t) => t.touchType !== "stylus");
}

/** Where two fingers are, and how far apart. */
export function pinchOf(fingers: readonly TouchLike[]): { x: number; y: number; span: number } | null {
  const [a, b] = fingers;
  if (!a || !b) return null;
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, span: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) };
}

/** Lets a two-finger scroll glide to a stop, like the system's own scrolling (Update018). Speeds in px per ms. */
export class Glide {
  private samples: { x: number; y: number; t: number }[] = [];
  private frame: number | null = null;

  /** Records where the fingers are. */
  track(x: number, y: number, t: number): void {
    this.samples = [...this.samples.filter((s) => t - s.t <= 80), { x, y, t }];
  }

  velocity(now: number): { x: number; y: number } {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.t - first.t < 10 || now - last.t > 50) return { x: 0, y: 0 };
    return { x: (last.x - first.x) / (last.t - first.t), y: (last.y - first.y) / (last.t - first.t) };
  }

  start(el: HTMLElement): void {
    let now = performance.now();
    let { x: vx, y: vy } = this.velocity(now);
    this.stop();
    if (Math.hypot(vx, vy) < 0.1) return;
    let left = el.scrollLeft;
    let top = el.scrollTop;
    const step = (t: number) => {
      const dt = Math.min(50, Math.max(0, t - now));
      now = t;
      left -= vx * dt;
      top -= vy * dt;
      el.scrollLeft = left;
      el.scrollTop = top;
      const slow = 0.998 ** dt; // UIScrollView's normal deceleration rate
      vx *= slow;
      vy *= slow;
      const atEnd = (top <= 0 && vy > 0) || (top >= el.scrollHeight - el.clientHeight && vy < 0);
      this.frame = Math.hypot(vx, vy) < 0.02 || atEnd ? null : requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }

  stop(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.samples = [];
  }
}
