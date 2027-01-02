import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnnotatedPdf } from "../src/annotations/pdfAnnotations";
import { createMemoryTransportPair } from "../src/bridge/transport";
import { PreviewCache } from "../src/components/previewCache";
import { Sidebar } from "../src/components/Sidebar";
import { DocumentController } from "../src/controller/documentController";
import { FakeScheduler, fakePdfSource } from "./fixtures/fakes";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const N = PDFName.of;
const SIZES = Array.from({ length: 30 }, () => ({ width: 612, height: 792 }));

async function blank(pages = 30) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  return doc;
}
const marksIn = async (bytes: Uint8Array) => (await AnnotatedPdf.load(bytes)).pagemarks.initial.map((m) => [m.name, m.page]);

async function boot(bytes: Uint8Array, writable = true) {
  const pair = createMemoryTransportPair();
  const scheduler = new FakeScheduler();
  const source = fakePdfSource(SIZES);
  const controller = new DocumentController({
    transport: pair.web,
    openPdf: async () => source,
    rasterize: async () => null,
    scheduler,
    loadAnnotations: async () => ({ bytes, annotated: writable ? await AnnotatedPdf.load(bytes) : null, reason: writable ? null : "encrypted" }),
  });
  controller.start();
  const written: Uint8Array[] = [];
  pair.native.onSend((m) => {
    if (m.type !== "savePdf") return;
    written.push(Uint8Array.from(atob(m.pdfBase64), (c) => c.charCodeAt(0)));
    queueMicrotask(() => pair.native.deliver({ type: "pdfSaveResult", requestId: m.requestId, ok: true, error: null }));
  });
  pair.native.deliver({ type: "openDocument", pdfURL: "x", fileName: "a.pdf", sha256: "s", sidecarJSON: null, platform: "ios", storageMode: "sibling" });
  await tick();
  const save = async () => {
    scheduler.advance(1000);
    await tick();
    return written[written.length - 1]!;
  };
  return { controller, source, written, save };
}

afterEach(cleanup);

describe("Pagemarks in the PDF", () => {
  it("are saved, read back, and follow their page when another app reorders pages", async () => {
    const pdf = await AnnotatedPdf.load(await (await blank(3)).save());
    expect(pdf.pagemarks.initial).toEqual([]);
    const out = await pdf.save([], undefined, undefined, [{ id: "p1", name: "Résumé – β", page: 1 }, { id: "p2", name: "End", page: 3 }]);
    expect(await marksIn(out)).toEqual([["Résumé – β", 1], ["End", 3]]);

    const other = await PDFDocument.load(out);
    const last = other.getPage(2);
    other.removePage(2);
    other.insertPage(0, last);
    expect(await marksIn(await other.save())).toEqual([["End", 1], ["Résumé – β", 2]]);
    other.removePage(0);
    expect(await marksIn(await other.save())).toEqual([["Résumé – β", 1]]);
  });

  it("leave other apps' private data and the outline alone", async () => {
    const doc = await blank(2);
    doc.catalog.set(N("PieceInfo"), doc.context.obj({ OtherApp: { Private: 1 } }));
    const pdf = await AnnotatedPdf.load(await doc.save());
    const keys = async (bytes: Uint8Array) => {
      const d = await PDFDocument.load(bytes);
      expect(d.catalog.get(N("Outlines"))).toBeUndefined();
      return d.context.lookup(d.catalog.get(N("PieceInfo")), PDFDict).keys().map((k) => k.asString());
    };
    expect(await keys(await pdf.save([], [], undefined, [{ id: "p1", name: "A", page: 2 }]))).toEqual(["/OtherApp", "/DevPDF"]);
    expect(await keys(await pdf.save([], [], undefined, []))).toEqual(["/OtherApp"]);
  });
});

describe("Damaged pagemark data", () => {
  it("does not turn annotations off, and the next pagemark replaces it", async () => {
    for (const bad of [5, { DevPDF: 7 }, { DevPDF: { Private: { Pagemarks: [1, [2], ["x", "y"]] } } }]) {
      const doc = await blank(2);
      doc.catalog.set(N("PieceInfo"), doc.context.obj(bad as never));
      const pdf = await AnnotatedPdf.load(await doc.save());
      expect(pdf.pagemarks.initial).toEqual([]);
      expect(await marksIn(await pdf.save([], undefined, undefined, [{ id: "p1", name: "A", page: 2 }]))).toEqual([["A", 2]]);
    }
  });
});

describe("Pagemarks in the sidebar", () => {
  function show(controller: DocumentController, source: ReturnType<typeof fakePdfSource>, onNavigate = vi.fn()) {
    const view = (currentPage: number) => (
      <Sidebar tab="pagemarks" onTab={() => undefined} state={controller.getState()} controller={controller} source={source} previewCache={new PreviewCache(async () => null)} currentPage={currentPage} onNavigate={onNavigate} renameRequest={null} tabsRatio={0.4} onTabsRatio={() => undefined} />
    );
    const r = render(view(2));
    return { r, onNavigate, at: (page: number) => r.rerender(view(page)) };
  }

  it("asks for a name, and Cancel or Esc adds nothing", async () => {
    const { controller, source, save } = await boot(await (await blank()).save());
    const { r, at } = show(controller, source);
    for (const close of [() => fireEvent.click(r.getByText("Cancel")), () => fireEvent.keyDown(r.getByLabelText("Pagemark name"), { key: "Escape" })]) {
      fireEvent.click(r.getByText("+ Pagemark page 2"));
      act(close);
      expect(r.queryByRole("dialog")).toBeNull();
    }
    expect(controller.getState().pagemarks).toEqual([]);

    fireEvent.click(r.getByText("+ Pagemark page 2"));
    const name = r.getByLabelText("Pagemark name") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "  " } });
    expect((r.getByText("Add") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(name, { target: { value: " Key result " } });
    act(() => fireEvent.submit(r.getByRole("dialog")));
    at(2);
    expect(r.getByText("Key result")).toBeTruthy();
    expect(await marksIn(await save())).toEqual([["Key result", 2]]);
  });

  it("clicking one scrolls the thumbnails, not the document; a thumbnail moves the document", async () => {
    const { controller, source } = await boot(await (await blank()).save());
    controller.addPagemark(25, "Appendix");
    const { r, onNavigate, at } = show(controller, source);
    const pane = r.getByRole("region", { name: "Pages" });
    const before = pane.scrollTop;
    act(() => fireEvent.click(r.getByText("Appendix")));
    expect(onNavigate).not.toHaveBeenCalled();
    expect(pane.scrollTop).toBeGreaterThan(before + 1000);
    act(() => fireEvent.scroll(pane));
    const thumb = r.getByLabelText("Page 25");
    expect(thumb.className).toContain("shown");
    fireEvent.click(thumb);
    expect(onNavigate).toHaveBeenCalledWith(25);
    at(25);
    expect(r.getByLabelText("Page 25").className).toBe("thumb current");
  });

  it("can be renamed, moved and deleted, and are saved each time", async () => {
    const { controller, save } = await boot(await (await blank()).save());
    const id = controller.addPagemark(9, "Nine")!;
    controller.addPagemark(4, "Four");
    expect(controller.getState().pagemarks.map((m) => m.page)).toEqual([4, 9]);
    controller.renamePagemark(id, "First");
    controller.renamePagemark(id, "  ");
    controller.retargetPagemark(id, 1);
    controller.retargetPagemark(id, 99);
    expect(await marksIn(await save())).toEqual([["First", 1], ["Four", 4]]);
    controller.deletePagemark(id);
    expect(await marksIn(await save())).toEqual([["Four", 4]]);
  });

  it("are off in a PDF that can't be written", async () => {
    const { controller, source } = await boot(new Uint8Array(), false);
    const { r } = show(controller, source);
    expect((r.getByText("+ Pagemark page 2") as HTMLButtonElement).disabled).toBe(true);
    expect(controller.addPagemark(1, "x")).toBeNull();
  });
});
