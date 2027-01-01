import { useEffect, useRef } from "react";
import { cssColor, type Quad, type RGB } from "../annotations/model";
import type { Size } from "../geometry/coords";
import type { PdfDocumentSource } from "../pdf/pdfSource";
import { pageRenders } from "../pdf/renderQueue";
import { canvasRenderSize } from "../virtualization/layout";

/** One highlight annotation as the page canvas paints it (displayed page points). */
export interface CanvasHighlight {
  quads: readonly Quad[];
  color: RGB;
  opacity: number;
}

interface Props {
  source: PdfDocumentSource;
  page: number;
  sizePt: Size;
  zoom: number;
  devicePixelRatio: number;
  /** Highlights painted into the page itself with a multiply blend (Update003). */
  highlights?: readonly CanvasHighlight[];
  /** Pages with a lower number are rendered first. */
  priority?: number;
}

/** A page that already shows something waits this long before it is drawn sharp at a new zoom, so that a second pinch right after the first stays smooth. */
const SHARPEN_MS = 120;

/**
 * One PDF.js canvas. It exists only while its page is inside the render window; unmounting cancels the
 * render and zeroes the canvas so WebKit releases its backing store (D12).
 *
 * At a new zoom the page keeps showing its old drawing, stretched, until the new one is finished off screen
 * (Update018); it used to go blank in between.
 *
 * Highlights are painted into this canvas with the 2D context's "multiply" operation, like a highlighter
 * on paper: the text stays dark under them. CSS `mix-blend-mode` on an overlay is not reliable here: the
 * canvas is its own GPU-composited layer in the app's WKWebView, and the blend silently fell back to
 * normal, painting opaque boxes over the text. A page with highlights keeps one clean copy of its PDF
 * render so highlight edits recomposite without re-rendering the PDF.
 */
export function PdfPageCanvas({ source, page, sizePt, zoom, devicePixelRatio, highlights = [], priority = 0 }: Props) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const rotation = source.pageRotations?.[page - 1];
  const { width, height, renderScale } = canvasRenderSize(sizePt, zoom, devicePixelRatio);
  /** The canvas shows this page, at the current size or an earlier one. */
  const rendered = useRef(false);
  /** Clean copy of the PDF render, kept only while the page has highlights. */
  const clean = useRef<HTMLCanvasElement | null>(null);
  const latest = useRef(highlights);
  latest.current = highlights;
  const key = JSON.stringify(highlights);

  const dropClean = () => {
    if (clean.current) release(clean.current);
    clean.current = null;
  };

  const composite = () => {
    const canvas = ref.current;
    if (!canvas || !rendered.current) return;
    const hl = latest.current;
    if (hl.length === 0) {
      if (clean.current) copy(clean.current, canvas);
      dropClean();
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (!clean.current) {
      clean.current = document.createElement("canvas"); // the canvas is still the clean render here
      copy(canvas, clean.current);
    }
    paint(ctx, clean.current, hl, canvas.width / sizePt.width, canvas.height / sizePt.height);
  };

  // Another page, or the page turned: start from an empty canvas.
  useEffect(() => {
    const canvas = ref.current;
    return () => {
      rendered.current = false;
      dropClean();
      if (canvas) release(canvas);
    };
  }, [source, page, rotation]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let cancelled = false;
    let cancelTask: (() => void) | null = null;
    let leaveQueue: (() => void) | null = null;
    const draw = async () => {
      const handle = await source.getPage(page);
      if (cancelled) return;
      // The first drawing appears as it is made; a later one replaces the old drawing in one go.
      const target = rendered.current ? document.createElement("canvas") : canvas;
      target.width = width;
      target.height = height;
      const task = handle.render(target, renderScale);
      cancelTask = task.cancel;
      try {
        await task.promise;
      } catch (error) {
        if (target !== canvas) release(target);
        throw error;
      }
      if (cancelled) {
        if (target !== canvas) release(target);
        return;
      }
      if (target !== canvas) {
        dropClean();
        if (latest.current.length > 0) {
          canvas.width = width;
          canvas.height = height;
          clean.current = target;
        } else {
          copy(target, canvas);
          release(target);
        }
      }
      rendered.current = true;
      composite();
    };
    const enqueue = () => {
      leaveQueue = pageRenders.add(priority, draw);
    };
    const timer = rendered.current ? setTimeout(enqueue, SHARPEN_MS) : undefined;
    if (!rendered.current) enqueue();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      leaveQueue?.();
      cancelTask?.();
    };
  }, [source, page, width, height, renderScale, rotation]);

  useEffect(composite, [key]);

  return <canvas ref={ref} className="pdf-canvas" data-pdf-canvas={page} />;
}

/** Gives a canvas's memory back at once. */
function release(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

function copy(from: HTMLCanvasElement, to: HTMLCanvasElement): void {
  if (to.width !== from.width) to.width = from.width;
  if (to.height !== from.height) to.height = from.height;
  const ctx = to.getContext("2d");
  if (!ctx || from.width === 0 || from.height === 0) return;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "copy";
  ctx.globalAlpha = 1;
  ctx.drawImage(from, 0, 0);
  ctx.restore();
}

function paint(ctx: CanvasRenderingContext2D, base: HTMLCanvasElement, highlights: readonly CanvasHighlight[], sx: number, sy: number): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "copy";
  ctx.globalAlpha = 1;
  ctx.drawImage(base, 0, 0);
  ctx.globalCompositeOperation = "multiply";
  ctx.setTransform(sx, 0, 0, sy, 0, 0);
  for (const h of highlights) {
    ctx.globalAlpha = Math.min(1, Math.max(0, h.opacity));
    ctx.fillStyle = cssColor(h.color);
    for (const [ul, ur, ll, lr] of h.quads) {
      ctx.beginPath();
      ctx.moveTo(ul.x, ul.y);
      ctx.lineTo(ur.x, ur.y);
      ctx.lineTo(lr.x, lr.y);
      ctx.lineTo(ll.x, ll.y);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.restore();
}
