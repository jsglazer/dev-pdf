import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { normalizeRotation, turnsBetween, turnSize, type PageRotation, type QuarterTurns, type Size } from "../geometry/coords";
import type { OpenPdf, PdfDocumentSource, PdfPageHandle, TextRun } from "./pdfSource";
import type { OutlineItem } from "../annotations/outline";
import { readTextItems } from "./textStream";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** All PDF.js data files are bundled under ./pdfjs/ by vite.config.ts — nothing is fetched remotely. */
function localAsset(path: string): string {
  return new URL(path, document.baseURI).href;
}

export const openPdfWithPdfjs: OpenPdf = async (input) => {
  const task = pdfjs.getDocument({
    ...(typeof input === "string" ? { url: input } : { data: input }),
    cMapUrl: localAsset("./pdfjs/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: localAsset("./pdfjs/standard_fonts/"),
    wasmUrl: localAsset("./pdfjs/wasm/"),
    iccUrl: localAsset("./pdfjs/iccs/"),
    // The scheme handler serves the whole file in one response.
    disableRange: true,
    disableStream: true,
    enableXfa: false,
  });
  const doc = await task.promise;
  const pageSizes: Size[] = [];
  const pageRotations: PageRotation[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 }); // rotation applied → displayed points (D6)
    pageSizes.push({ width: vp.width, height: vp.height });
    pageRotations.push(normalizeRotation(page.rotate));
    page.cleanup();
  }
  // Printed page numbers (Update009): the PDF's /PageLabels, when it has them.
  const pageLabels = await doc.getPageLabels().catch(() => null);
  return new PdfjsDocumentSource(doc, pageSizes, pageRotations, pageLabels && pageLabels.length === doc.numPages ? pageLabels : null, () => void task.destroy());
};

class PdfjsDocumentSource implements PdfDocumentSource {
  constructor(
    private readonly doc: pdfjs.PDFDocumentProxy,
    public pageSizes: readonly Size[],
    public pageRotations: readonly PageRotation[],
    readonly pageLabels: readonly string[] | null,
    private readonly destroyTask: () => void,
  ) {}

  setPageRotation(pageNumber: number, rotation: PageRotation): void {
    const i = pageNumber - 1;
    const turns = turnsBetween(this.pageRotations[i] ?? 0, rotation);
    this.pageSizes = this.pageSizes.map((s, k) => (k === i ? turnSize(s, turns) : s));
    this.pageRotations = this.pageRotations.map((r, k) => (k === i ? rotation : r));
  }

  async getPage(pageNumber: number): Promise<PdfPageHandle> {
    const page = await this.doc.getPage(pageNumber);
    const rotation = this.pageRotations[pageNumber - 1];
    return {
      render(canvas, renderScale) {
        const ctx = canvas.getContext("2d");
        if (!ctx) return { promise: Promise.reject(new Error("no 2d context")), cancel: () => undefined };
        const task = page.render({ canvas, canvasContext: ctx, viewport: page.getViewport({ scale: renderScale, rotation }) });
        return {
          promise: task.promise.then(() => undefined),
          cancel: () => {
            task.cancel();
            page.cleanup();
          },
        };
      },
      renderTextLayer(container) {
        const layer = new pdfjs.TextLayer({
          textContentSource: page.streamTextContent(),
          container,
          viewport: page.getViewport({ scale: 1, rotation }),
        });
        return { promise: layer.render().then(() => undefined), cancel: () => layer.cancel() };
      },
    };
  }

  async getOutline(): Promise<OutlineItem[]> {
    const raw = await this.doc.getOutline();
    let n = 0;
    const pageOf = async (dest: string | unknown[] | null): Promise<number | null> => {
      try {
        const explicit = typeof dest === "string" ? await this.doc.getDestination(dest) : dest;
        const target = explicit?.[0];
        if (target && typeof target === "object") return (await this.doc.getPageIndex(target as Parameters<pdfjs.PDFDocumentProxy["getPageIndex"]>[0])) + 1;
        if (typeof target === "number") return target + 1;
      } catch {
        // unresolvable destination
      }
      return null;
    };
    type RawItem = { title: string; dest: string | unknown[] | null; items: RawItem[]; count?: number };
    const convert = async (items: readonly RawItem[], depth: number): Promise<OutlineItem[]> => {
      const out: OutlineItem[] = [];
      for (const it of items) {
        out.push({
          id: `j${++n}`,
          title: it.title,
          page: await pageOf(it.dest),
          children: depth < 32 ? await convert(it.items ?? [], depth + 1) : [],
          open: (it.count ?? 0) > 0,
        });
      }
      return out;
    };
    return raw ? convert(raw as unknown as RawItem[], 0) : [];
  }

  async getTextRuns(pageNumber: number): Promise<TextRun[]> {
    const page = await this.doc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1, rotation: this.pageRotations[pageNumber - 1] });
    const items = await readTextItems(page);
    const runs: TextRun[] = [];
    for (const item of items) {
      if (!("str" in item)) continue;
      if (!item.str) {
        // PDF.js reports most line ends as an empty run with hasEOL: mark the run before it instead.
        const last = runs[runs.length - 1];
        if (item.hasEOL && last) last.eol = true;
        continue;
      }
      // The run starts at (e, f) and reads along (a, b), with (c, d) pointing to the top of its letters.
      const [a, b, c, d, e, f] = item.transform as [number, number, number, number, number, number];
      const along = item.width / (Math.hypot(a, b) || 1);
      const up = item.height / (Math.hypot(c, d) || 1);
      const corner = (s: number, t: number) => viewport.convertToViewportPoint(e + a * along * s + c * up * t, f + b * along * s + d * up * t) as [number, number];
      const corners = [corner(0, 0), corner(1, 0), corner(0, 1), corner(1, 1)];
      const xs = corners.map((p) => p[0]);
      const ys = corners.map((p) => p[1]);
      const [x, y] = [Math.min(...xs), Math.min(...ys)];
      const dir = ((Math.round((Math.atan2(corners[1]![1] - corners[0]![1], corners[1]![0] - corners[0]![0]) * 2) / Math.PI) + 4) % 4) as QuarterTurns;
      runs.push({
        str: item.str,
        rect: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y },
        ...(dir ? { dir } : {}),
        ...(item.hasEOL ? { eol: true } : {}),
      });
    }
    return runs;
  }

  getData(): Promise<Uint8Array> {
    return this.doc.getData();
  }

  destroy(): void {
    void this.doc.cleanup();
    this.destroyTask();
  }
}
