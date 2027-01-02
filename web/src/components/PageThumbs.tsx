import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ControllerState, DocumentController } from "../controller/documentController";
import type { PdfDocumentSource } from "../pdf/pdfSource";
import { AnnotShape } from "./AnnotationLayer";
import { printedLabel } from "./pageNav";
import { PdfPageCanvas } from "./PdfPageCanvas";
import type { PreviewCache } from "./previewCache";
import { StaticOverlay } from "./StaticOverlay";

interface Props {
  state: ControllerState;
  controller: DocumentController;
  source: PdfDocumentSource;
  previewCache: PreviewCache;
  currentPage: number;
  /** A page to bring into view here without moving the document (a pagemark was clicked); `nonce` tells repeats apart. */
  shown: { page: number; nonce: number } | null;
  onNavigate: (page: number) => void;
}

/** Space beside, below (the page number) and between the thumbnails, in px. */
const SIDE = 20;
const LABEL = 20;
const GAP = 12;
/** While the panel is being resized the thumbnails stretch; they are drawn sharp again this long after. */
const SHARPEN_MS = 250;
/** Thumbnails are rendered after every page of the document itself. */
const LOW_PRIORITY = 1000;

export interface Thumb {
  page: number;
  top: number;
  width: number;
  height: number;
}

/** Thumbnails of every page in one column `width` px wide; the widest page fills it. */
export function layOutThumbs(sizes: readonly { width: number; height: number }[], width: number): { thumbs: Thumb[]; zoom: number; height: number } {
  const zoom = Math.max(20, width) / Math.max(1, ...sizes.map((s) => s.width));
  let top = GAP / 2;
  const thumbs = sizes.map((s, i) => {
    const t = { page: i + 1, top, width: s.width * zoom, height: s.height * zoom };
    top += t.height + LABEL + GAP;
    return t;
  });
  return { thumbs, zoom, height: top };
}

/** The pane at the bottom of the sidebar: every page as a thumbnail, with its annotations and markup. Only those near the visible part are drawn. */
export function PageThumbs({ state, controller, source, previewCache, currentPage, shown, onNavigate }: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ top: 0, width: 240, height: 600 });
  const { thumbs, zoom, height } = useMemo(() => layOutThumbs(state.pageSizes, view.width - 2 * SIDE), [state.pageSizes, view.width]);
  const [sharpZoom, setSharpZoom] = useState(zoom);

  useLayoutEffect(() => {
    const body = rootRef.current?.parentElement;
    if (!body) return;
    const measure = () => setView({ top: body.scrollTop, width: body.clientWidth || 240, height: body.clientHeight || 600 });
    measure();
    body.addEventListener("scroll", measure, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(body);
    return () => {
      body.removeEventListener("scroll", measure);
      ro?.disconnect();
    };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setSharpZoom(zoom), SHARPEN_MS);
    return () => clearTimeout(t);
  }, [zoom]);

  const reveal = (page: number) => {
    const body = rootRef.current?.parentElement;
    const t = thumbs[page - 1];
    if (!body || !t) return;
    const visible = t.top >= body.scrollTop && t.top + t.height + LABEL <= body.scrollTop + body.clientHeight;
    // Centred, or from its top when the pane is shorter than the thumbnail.
    if (!visible) body.scrollTop = Math.max(0, t.top - Math.max(GAP / 2, (body.clientHeight - t.height) / 2));
  };
  // Keep the page showing in view.
  useEffect(() => reveal(currentPage), [currentPage]);
  useEffect(() => {
    if (shown) reveal(shown.page);
  }, [shown?.nonce]);

  const near = thumbs.filter((t) => t.top + t.height > view.top - view.height / 2 && t.top < view.top + view.height * 1.5);
  return (
    <div ref={rootRef} className="thumbs" style={{ height }}>
      {near.map((t) => {
        const annots = controller.annotationsFor(t.page);
        const sizePt = state.pageSizes[t.page - 1]!;
        const printed = printedLabel(source.pageLabels ?? null, t.page);
        return (
          <button
            key={t.page}
            type="button"
            className={`thumb${t.page === currentPage ? " current" : ""}${t.page === shown?.page ? " shown" : ""}`}
            data-thumb={t.page}
            aria-label={`Page ${t.page}`}
            aria-current={t.page === currentPage ? "page" : undefined}
            style={{ top: t.top, width: t.width, height: t.height + LABEL }}
            onClick={() => onNavigate(t.page)}
          >
            <span className="thumb-page" style={{ height: t.height }}>
              <PdfPageCanvas
                source={source}
                page={t.page}
                sizePt={sizePt}
                zoom={sharpZoom}
                devicePixelRatio={Math.min(2, window.devicePixelRatio || 1)}
                priority={LOW_PRIORITY + Math.abs(t.page - currentPage)}
                highlights={annots.filter((a) => a.kind === "highlight").map((a) => ({ quads: a.quads ?? [], color: a.color, opacity: a.opacity }))}
              />
              <svg className="annot-svg" viewBox={`0 0 ${sizePt.width} ${sizePt.height}`} preserveAspectRatio="none">
                {annots
                  .filter((a) => a.kind !== "highlight")
                  .map((a) => (
                    <AnnotShape key={a.id} a={a} measure={controller.measureText} />
                  ))}
              </svg>
              <StaticOverlay page={t.page} revision={controller.revision(t.page)} elements={controller.elements(t.page)} zoom={zoom} cache={previewCache} />
            </span>
            <span className="thumb-label">
              {t.page}
              {printed ? ` (${printed})` : ""}
            </span>
          </button>
        );
      })}
    </div>
  );
}
