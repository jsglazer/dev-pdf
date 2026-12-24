import { degrees, PDFDocument, PDFName } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { lineQuads, quadFromRect, turnAnnot, type Annot } from "../src/annotations/model";
import { AnnotatedPdf } from "../src/annotations/pdfAnnotations";
import { createMemoryTransportPair } from "../src/bridge/transport";
import { DocumentController } from "../src/controller/documentController";
import { displayedToUserSpace, turnPoint, turnsBetween, turnSize, userSpaceToDisplayed, type PageRotation } from "../src/geometry/coords";
import { parseSidecar, serializeSidecar } from "../src/sidecar/schema";
import { buildPageIndex, findInPage } from "../src/search/textSearch";
import { textUnderQuads } from "../src/components/sidebarData";
import { turnElements } from "../src/sidecar/turnElements";
import { element, FakeScheduler, fakePdfSource } from "./fixtures/fakes";

const size = { width: 600, height: 800 };
const pdfInfo = { fileName: "a.pdf", pageCount: 2, sha256: "x" };
const red = { r: 1, g: 0, b: 0 };
const mark = (): Annot => {
  const rect = { x: 50, y: 100, width: 120, height: 14 };
  return { id: "n1", page: 1, kind: "highlight", color: red, opacity: 1, rect, quads: [quadFromRect(rect)], contents: "" };
};
const box = (): Annot => ({ id: "n2", page: 1, kind: "freetext", color: red, opacity: 1, rect: { x: 100, y: 200, width: 80, height: 20 }, contents: "Hello", fontSize: 14 });

async function pdfBytes(rotation = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([600, 800]).setRotation(degrees(rotation));
  doc.addPage([600, 800]);
  return doc.save();
}

/** An open document; `file()` is the PDF last saved, `sidecar()` the markup last saved. */
async function open(bytes: Uint8Array, sidecarJSON: string | null = null, opts: { canAnnotate?: boolean } = {}) {
  const pair = createMemoryTransportPair();
  const scheduler = new FakeScheduler();
  let pdf = bytes;
  let sidecar = sidecarJSON;
  pair.native.onSend((m) => {
    if (m.type === "savePdf") {
      pdf = new Uint8Array(Buffer.from(m.pdfBase64, "base64"));
      pair.native.deliver({ type: "pdfSaveResult", requestId: m.requestId, ok: true, error: null });
    } else if (m.type === "saveScene") {
      sidecar = m.sidecarJSON;
      pair.native.deliver({ type: "saveResult", requestId: m.requestId, ok: true, storageMode: "sibling", error: null });
    }
  });
  const annotated = opts.canAnnotate === false ? null : await AnnotatedPdf.load(bytes);
  const doc = await PDFDocument.load(bytes);
  const sizes = doc.getPages().map((p) => turnSize({ width: p.getWidth(), height: p.getHeight() }, turnsBetween(0, p.getRotation().angle as PageRotation)));
  const controller = new DocumentController({
    transport: pair.web,
    scheduler,
    openPdf: async () => fakePdfSource(sizes),
    rasterize: async () => null,
    loadAnnotations: async () => ({ bytes, annotated, reason: annotated ? null : "This PDF is encrypted." }),
  });
  controller.start();
  pair.native.deliver({ type: "openDocument", pdfURL: "x", fileName: "a.pdf", sha256: "x", sidecarJSON, platform: "macos", storageMode: "sibling" });
  for (let i = 0; i < 50 && controller.getState().phase !== "ready"; i++) await new Promise((r) => setTimeout(r, 5));
  expect(controller.getState().phase).toBe("ready");
  return { controller, native: pair.native, file: () => pdf, sidecar: () => sidecar };
}

const rotations = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPages().map((p) => p.getRotation().angle);
const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 4);

describe("turning coordinates", () => {
  it("agrees with the page's own rotation at every start and turn", () => {
    const page = { x: 5, y: 7, width: 600, height: 800 };
    const user = { x: 130, y: 260 };
    for (const from of [0, 90, 180, 270] as PageRotation[]) {
      for (const to of [0, 90, 180, 270] as PageRotation[]) {
        const before = userSpaceToDisplayed(user, page, from);
        const got = turnPoint(before, turnsBetween(from, to), turnSize(size, turnsBetween(0, from)));
        const back = displayedToUserSpace(got, page, to);
        near(back.x, user.x);
        near(back.y, user.y);
      }
    }
  });

  it("keeps a text box upright and on the page", () => {
    const a = { ...box(), rect: { x: 10, y: 5, width: 300, height: 20 } };
    expect(turnAnnot(a, 1, size).rect).toEqual({ x: 500, y: 150, width: 300, height: 20 });
  });
});

describe("turning markup", () => {
  it("turns shapes about their centre and lines by their points", () => {
    const [shape, line] = turnElements(
      [
        element("s", { x: 100, y: 200, width: 40, height: 20, angle: 0 }),
        element("l", { type: "line", x: 100, y: 200, width: 40, height: 20, angle: 0.3, points: [[0, 0], [40, 20]] }),
      ],
      1,
      size,
    );
    expect(shape).toMatchObject({ x: 570, y: 110, width: 40, height: 20, version: 2 });
    near(Number(shape!.angle), Math.PI / 2);
    expect(line).toMatchObject({ x: 600, y: 100, width: 20, height: 40, angle: 0.3 });
    const points = line!.points as number[][];
    near(points[1]![0]!, -20);
    near(points[1]![1]!, 40);
  });

  it("comes back to where it was after four quarter turns", () => {
    const start = [element("s"), element("l", { type: "freedraw", points: [[0, 0], [7, 3]] })];
    let els = start;
    let s = size;
    for (let i = 0; i < 4; i++) {
      els = turnElements(els, 1, s);
      s = turnSize(s, 1);
    }
    els.forEach((e, i) => {
      near(Number(e.x), Number(start[i]!.x));
      near(Number(e.y), Number(start[i]!.y));
      near(Number(e.angle), 0);
    });
  });
});

describe("rotating a page", () => {
  it("is written into the PDF, on that page only, and undone", async () => {
    const d = await open(await pdfBytes());
    d.controller.rotatePage(1, "right");
    expect(d.controller.getState().pageSizes[0]).toEqual({ width: 800, height: 600 });
    expect(d.controller.getState().turned?.page).toBe(1);
    await d.controller.flush("manual");
    expect(await rotations(d.file())).toEqual([90, 0]);
    d.controller.undoAnnot();
    await d.controller.flush("manual");
    expect(await rotations(d.file())).toEqual([0, 0]);
    expect(d.controller.getState().pageSizes[0]).toEqual(size);
    d.controller.redoAnnot();
    d.controller.rotatePage(1, "left");
    d.controller.rotatePage(1, "left");
    await d.controller.flush("manual");
    expect(await rotations(d.file())).toEqual([270, 0]);
  });

  it("leaves marks where they are in the file and rewrites text boxes upright", async () => {
    const first = await AnnotatedPdf.load(await pdfBytes());
    const bytes = await first.save([mark(), box()]);
    const d = await open(bytes);
    d.controller.rotatePage(1, "right");
    await d.controller.flush("manual");
    const dictOf = async (b: Uint8Array, i: number) => {
      const doc = await PDFDocument.load(b);
      const annots = doc.getPages()[0]!.node.Annots()!;
      const dict = annots.lookup(i) as unknown as { get(n: PDFName): unknown };
      return { quads: String(dict.get(PDFName.of("QuadPoints"))), ap: String(dict.get(PDFName.of("AP"))), rect: String(dict.get(PDFName.of("Rect"))) };
    };
    expect(await dictOf(d.file(), 0)).toEqual(await dictOf(bytes, 0));
    const again = await AnnotatedPdf.load(d.file());
    const [highlight, text] = again.initial;
    near(highlight!.rect.x, 800 - 114);
    near(highlight!.rect.y, 50);
    expect(text!.rect.width).toBeCloseTo(80, 1);
    near(text!.rect.x + 40, 800 - 210);
    near(text!.rect.y + 10, 140);
  });

  it("undoes older annotation edits in the right place afterwards", async () => {
    const d = await open(await pdfBytes());
    d.controller.addTextMarkup(1, "highlight", mark().quads!);
    d.controller.rotatePage(1, "right");
    expect(d.controller.annotationsFor(1)[0]!.rect.y).toBe(50);
    d.controller.undoAnnot();
    expect(d.controller.annotationsFor(1)[0]!.rect).toEqual(mark().rect);
    d.controller.undoAnnot();
    expect(d.controller.annotationsFor(1)).toEqual([]);
  });

  it("turns the page's drawings and saves the rotation they belong to", async () => {
    const pages = new Map([[1, [element("s", { x: 100, y: 200, width: 40, height: 20 })]]]);
    const d = await open(await pdfBytes(), serializeSidecar({ schemaVersion: 1, pdf: pdfInfo, pages }));
    d.controller.rotatePage(1, "right");
    expect(d.controller.elements(1)[0]).toMatchObject({ x: 570, y: 110 });
    await d.controller.flush("manual");
    const saved = parseSidecar(d.sidecar(), pdfInfo).sidecar;
    expect(saved.rotations?.get(1)).toBe(90);
    expect(saved.pages.get(1)![0]).toMatchObject({ x: 570, y: 110 });
  });

  it("puts drawings right when only one of the two files was saved, or another app turned the page", async () => {
    const pages = new Map([[1, [element("s", { x: 100, y: 200, width: 40, height: 20 })]]]);
    const at = (rotation: PageRotation) => serializeSidecar({ schemaVersion: 1, pdf: pdfInfo, pages, rotations: new Map([[1, rotation]]) });
    const pdfTurned = await open(await pdfBytes(90), at(0));
    expect(pdfTurned.controller.elements(1)[0]).toMatchObject({ x: 570, y: 110 });
    const markupTurned = await open(await pdfBytes(0), at(90));
    expect(markupTurned.controller.elements(1)[0]).toMatchObject({ x: 190, y: 670 });
  });

  it("says why when it can't", async () => {
    const locked = await open(await pdfBytes(), null, { canAnnotate: false });
    locked.controller.rotatePage(1, "right");
    expect(locked.controller.getState().notice).toContain("encrypted");
    const noFolder = await open(await pdfBytes());
    noFolder.native.deliver({ type: "markupAccess", needsGrant: true, startInMarkup: false });
    await new Promise((r) => setTimeout(r, 5));
    noFolder.controller.rotatePage(1, "right");
    expect(noFolder.controller.getState().notice).toContain("folder");
    expect(noFolder.controller.getState().pageSizes[0]).toEqual(size);
  });
});

describe("text on a turned page (reads downwards)", () => {
  const run = { str: "abcdefghij", rect: { x: 500, y: 40, width: 10, height: 100 }, dir: 1 as const };

  it("find marks only the matching letters", () => {
    const [match] = findInPage(buildPageIndex([run]), 1, "cd");
    const [r] = match!.rects;
    near(r!.y, 60);
    near(r!.height, 20);
    expect(r!.width).toBeLessThan(14);
  });

  it("selected lines stay apart, with their underline edge under the letters", () => {
    const quads = lineQuads([{ x: 500, y: 40, width: 10, height: 60 }, { x: 480, y: 40, width: 10, height: 90 }], 1);
    expect(quads).toHaveLength(2);
    const [ul, ur, ll] = quads[0]!;
    near(ul.x, 510);
    near(ul.y, 40);
    near(ur.y, 100);
    near(ll.x, 500);
    expect(textUnderQuads([run], [lineQuads([{ x: 500, y: 60, width: 10, height: 20 }], 1)[0]!])).toBe("cd");
  });
});
