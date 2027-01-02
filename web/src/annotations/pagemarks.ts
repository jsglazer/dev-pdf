import { PDFArray, PDFDict, PDFHexString, PDFName, PDFRef, PDFString, type PDFDocument } from "pdf-lib";
import { textOf } from "./outline";

/**
 * Pagemarks: named pages. Unlike a bookmark, a pagemark is not part of the PDF's outline, so other PDF apps do not show it; choosing one brings up the page's thumbnail and leaves the document where it is.
 *
 * They are saved in the PDF as this app's private data: /PieceInfo /DevPDF /Private /Pagemarks, an array of [page name] pairs. Each points at the page object itself, so it stays with its page when another app reorders them.
 */
export interface Pagemark {
  id: string;
  name: string;
  /** 1-based. */
  page: number;
}

const N = (s: string) => PDFName.of(s);

/** In page order; marks on the same page in the order they were added. */
export function sortPagemarks(marks: readonly Pagemark[]): Pagemark[] {
  return [...marks].sort((a, b) => a.page - b.page);
}

/** Reads and writes one document's pagemarks; owned by AnnotatedPdf, which serializes the file. */
export class PdfPagemarks {
  readonly initial: Pagemark[] = [];
  private applied: string;
  private nextId = 1;

  constructor(private readonly doc: PDFDocument) {
    try {
      this.initial = sortPagemarks(this.read());
    } catch {
      // Damaged private data never stops annotations; it is replaced by the next pagemark saved.
    }
    this.applied = JSON.stringify(this.initial);
  }

  private read(): Pagemark[] {
    const found: Pagemark[] = [];
    const ctx = this.doc.context;
    const pages = new Map(this.doc.getPages().map((p, i) => [p.ref, i + 1]));
    const info = ctx.lookupMaybe(this.doc.catalog.get(N("PieceInfo")), PDFDict);
    const app = info && ctx.lookupMaybe(info.get(N("DevPDF")), PDFDict);
    const data = app && ctx.lookupMaybe(app.get(N("Private")), PDFDict);
    const list = data && ctx.lookupMaybe(data.get(N("Pagemarks")), PDFArray);
    for (const entry of list?.asArray() ?? []) {
      const pair = ctx.lookup(entry);
      if (!(pair instanceof PDFArray) || pair.size() < 2) continue;
      const ref = pair.get(0);
      const page = ref instanceof PDFRef ? pages.get(ref) : undefined;
      if (page) found.push({ id: this.newId(), name: textOf(pair.get(1), ctx) || `Page ${page}`, page });
    }
    return found;
  }

  newId(): string {
    return `p${this.nextId++}`;
  }

  /** Brings the file in line with `marks`; nothing is touched when they have not changed since the last call. */
  apply(marks: readonly Pagemark[]): void {
    const json = JSON.stringify(marks);
    if (json === this.applied) return;
    this.applied = json;
    const ctx = this.doc.context;
    const pages = this.doc.getPages();
    const old = ctx.lookup(this.doc.catalog.get(N("PieceInfo")));
    const info = old instanceof PDFDict ? old : (ctx.obj({}) as PDFDict);
    info.delete(N("DevPDF"));
    if (marks.length > 0) {
      const list = ctx.obj([]) as PDFArray;
      for (const m of marks) {
        const page = pages[m.page - 1];
        if (page) list.push(ctx.obj([page.ref, PDFHexString.fromText(m.name)]));
      }
      info.set(N("DevPDF"), ctx.obj({ LastModified: PDFString.fromDate(new Date()), Private: { Pagemarks: list } }));
    }
    if (info.keys().length === 0) this.doc.catalog.delete(N("PieceInfo"));
    else if (info !== old) this.doc.catalog.set(N("PieceInfo"), info);
  }
}
