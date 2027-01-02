import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { degrees, PDFDocument, PDFName } from "pdf-lib";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addHighlight, highlightsOverlap, mergeQuads } from "../src/annotations/highlightMerge";
import { eraseInk, erasePath, selectArea, splitArea } from "../src/annotations/inkTools";
import { boundsOfQuads, hitTest, inkBounds, isCircle, quadFromRect, shapeBetween, type Annot } from "../src/annotations/model";
import { moveOutlineItem, outlineMoves, type OutlineItem } from "../src/annotations/outline";
import { AnnotatedPdf } from "../src/annotations/pdfAnnotations";
import { createMemoryTransportPair } from "../src/bridge/transport";
import { DocumentScroller } from "../src/components/DocumentScroller";
import { resetStylusSeen, setToolDrag } from "../src/components/inputRouting";
import { OutlineTab } from "../src/components/OutlineTab";
import { layOutThumbs } from "../src/components/PageThumbs";
import { DocumentController } from "../src/controller/documentController";
import { ZoomController } from "../src/geometry/zoom";
import { FakeScheduler, fakePdfSource } from "./fixtures/fakes";

vi.mock("../src/components/DocumentView", () => ({
  DocumentView: (p: { layout: { scale: number } }) => <div className="page-stack" data-testid="paper" data-scale={p.layout.scale} />,
}));

const yellow = { r: 1, g: 0.85, b: 0.1 };
const red = { r: 0.9, g: 0.15, b: 0.15 };
const mark = (id: string, x: number, y: number, width: number, more: Partial<Annot> = {}): Annot => {
  const quads = [quadFromRect({ x, y, width, height: 12 })];
  return { id, page: 1, kind: "highlight", color: yellow, opacity: 1, rect: boundsOfQuads(quads), quads, contents: "", ...more };
};
const ink = (id: string, paths: { x: number; y: number }[][], strokeWidth = 1): Annot => ({ id, page: 1, kind: "ink", color: red, opacity: 1, rect: inkBounds(paths, strokeWidth), paths, strokeWidth, contents: "" });
const stroke = (y: number) => [{ x: 0, y }, { x: 100, y }];
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function boot(pages = 3) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]);
  const bytes = await doc.save();
  const pair = createMemoryTransportPair();
  const controller = new DocumentController({
    transport: pair.web,
    openPdf: async () => fakePdfSource(Array.from({ length: pages }, () => ({ width: 612, height: 792 }))),
    rasterize: async () => null,
    scheduler: new FakeScheduler(),
    loadAnnotations: async () => ({ bytes, annotated: await AnnotatedPdf.load(bytes), reason: null }),
  });
  controller.start();
  pair.native.deliver({ type: "openDocument", pdfURL: "x", fileName: "a.pdf", sha256: "s", sidecarJSON: null, platform: "ios", storageMode: "sibling" });
  await tick();
  return { controller, native: pair.native };
}

afterEach(cleanup);

describe("Update018: overlapping highlights", () => {
  it("become one in the last colour, keeping the first id and every comment", () => {
    const list = [mark("a", 0, 10, 50, { contents: "one" }), mark("b", 200, 10, 20)];
    const out = addHighlight(list, mark("c", 40, 10, 50, { color: red, contents: "two" }));
    expect(out.map((a) => a.id)).toEqual(["a", "b"]);
    expect(out[0]).toMatchObject({ color: red, contents: "one\ntwo", rect: { x: 0, y: 10, width: 90, height: 12 } });
    expect(out[0]!.quads).toHaveLength(1);
  });

  it("a new highlight can join several", () => {
    const out = addHighlight([mark("a", 0, 10, 50), mark("b", 80, 10, 50)], mark("c", 40, 10, 50));
    expect(out).toHaveLength(1);
    expect(out[0]!.rect.width).toBe(130);
  });

  it("leaves neighbouring lines, other pages and other kinds alone", () => {
    expect(highlightsOverlap(mark("a", 0, 10, 50).quads!, mark("b", 0, 21, 50).quads!)).toBe(false);
    const list = [mark("a", 0, 10, 50, { page: 2 }), mark("b", 0, 10, 50, { kind: "underline" })];
    expect(addHighlight(list, mark("c", 0, 10, 50))).toHaveLength(3);
  });

  it("merges line by line", () => {
    const quads = mergeQuads([0, 30].flatMap((x) => [10, 30].map((y) => quadFromRect({ x, y, width: 40, height: 12 }))));
    expect(quads.map((q) => boundsOfQuads([q]))).toEqual([{ x: 0, y: 10, width: 70, height: 12 }, { x: 0, y: 30, width: 70, height: 12 }]);
  });

  it("resizing one merges too, and undo brings both back", async () => {
    const { controller } = await boot();
    controller.addTextMarkup(1, "highlight", mark("", 0, 10, 50).quads!);
    controller.addTextMarkup(1, "highlight", mark("", 100, 10, 50).quads!);
    const [a] = controller.annotationsFor(1);
    controller.resizeTextMarkup(a!.id, mark("", 0, 10, 120).quads!);
    expect(controller.annotationsFor(1).map((x) => x.rect.width)).toEqual([150]);
    controller.undoAnnot();
    expect(controller.annotationsFor(1).map((x) => x.rect.width)).toEqual([50, 50]);
  });
});

describe("Update018: eraser", () => {
  it("cuts a stroke in two where it passes", () => {
    const left = erasePath(stroke(0), { x: 50, y: -10 }, { x: 50, y: 10 }, 5)!;
    expect(left).toHaveLength(2);
    expect(left[0]![1]!.x).toBeCloseTo(45, 1);
    expect(left[1]![0]!.x).toBeCloseTo(55, 1);
  });

  it("returns the same list when nothing is touched, and removes a stroke rubbed out whole", () => {
    const list = [ink("a", [stroke(0)])];
    expect(eraseInk(list, 1, { x: 50, y: 40 }, { x: 60, y: 40 }, 5)).toBe(list);
    expect(eraseInk(list, 2, { x: 0, y: 0 }, { x: 100, y: 0 }, 5)).toBe(list);
    expect(eraseInk(list, 1, { x: 0, y: 0 }, { x: 100, y: 0 }, 5)).toEqual([]);
  });
});

describe("Update018: area selection", () => {
  const box = { x: 10, y: -5, width: 20, height: 10 };

  it("takes pen strokes and shapes only", () => {
    const line: Annot = { ...ink("l", [stroke(2)]), kind: "line" };
    const rect: Annot = { ...ink("r", []), kind: "rect", paths: undefined, rect: { x: 5, y: -2, width: 50, height: 50 } };
    const list = [mark("h", 0, -5, 50), ink("i", [stroke(0), stroke(90)]), line, rect];
    expect(selectArea(list, 1, box)).toEqual({ page: 1, items: [{ id: "i", paths: [0] }, { id: "l" }, { id: "r" }] });
    expect(selectArea(list, 1, { ...box, y: 300 })).toBeNull();
  });

  it("splits off the strokes chosen from a pen annotation", () => {
    const list = [ink("i", [stroke(0), stroke(90)])];
    const { list: out, ids } = splitArea(list, selectArea(list, 1, box)!, () => "new");
    expect([...ids]).toEqual(["new"]);
    expect(out.map((a) => [a.id, a.paths![0]![0]!.y])).toEqual([["i", 90], ["new", 0]]);
  });

  it("moves and deletes as single undo steps", async () => {
    const { controller } = await boot();
    controller.setMode("annotate", null);
    controller.addShape(1, shapeBetween("rect", { x: 10, y: 10 }, { x: 40, y: 40 }, 1));
    controller.addShape(1, shapeBetween("line", { x: 10, y: 60 }, { x: 40, y: 60 }, 1));
    controller.selectArea(1, { x: 0, y: 0, width: 100, height: 100 });
    controller.moveArea(5, 0);
    expect(controller.annotationsFor(1)[0]!.rect.x).toBe(15);
    controller.deleteSelectedAnnot();
    expect(controller.annotationsFor(1)).toHaveLength(0);
    controller.undoAnnot();
    controller.undoAnnot();
    expect(controller.annotationsFor(1)[0]!.rect.x).toBe(10);
  });
});

describe("Update018: shapes", () => {
  it("an even oval is a circle; an unfilled shape is hit on its outline only", () => {
    const g = shapeBetween("oval", { x: 0, y: 0 }, { x: 40, y: 20 }, 1, true);
    expect(g.rect).toEqual({ x: 0, y: 0, width: 40, height: 40 });
    expect(isCircle(g)).toBe(true);
    const a: Annot = { id: "s", page: 1, color: red, opacity: 1, strokeWidth: 1, contents: "", ...g };
    expect(hitTest([a], { x: 20, y: 20 }, 3)).toBeNull();
    expect(hitTest([{ ...a, fill: yellow }], { x: 20, y: 20 }, 3)?.id).toBe("s");
  });

  it("are written to the PDF and read back, also on a turned page", async () => {
    for (const turn of [0, 90]) {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]).setRotation(degrees(turn));
      const ap = await AnnotatedPdf.load(await doc.save());
      const shapes = (["line", "rect", "oval"] as const).map((kind, i): Annot => ({
        id: ap.newId(), page: 1, color: red, opacity: 1, strokeWidth: 0.25, contents: "",
        ...shapeBetween(kind, { x: 20, y: 30 + i * 100 }, { x: 90, y: 70 + i * 100 }, 0.25),
        ...(kind === "line" ? {} : { fill: yellow, fillOpacity: 0.5 }),
      }));
      const back = (await AnnotatedPdf.load(await ap.save(shapes))).initial;
      expect(back.map((a) => a.kind)).toEqual(["line", "rect", "oval"]);
      back.forEach((a, i) => {
        expect(a.strokeWidth).toBe(0.25);
        for (const k of ["x", "y", "width", "height"] as const) expect(a.rect[k]).toBeCloseTo(shapes[i]!.rect[k], 1);
      });
      expect(back[1]!.fill!.g).toBeCloseTo(0.85, 2);
      expect(back[1]!.fillOpacity).toBeCloseTo(0.5, 2);
      expect(back[0]!.fill).toBeUndefined();
    }
  });

  it("leaves another app's arrow to PDF.js", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const arrow = doc.context.obj({ Type: "Annot", Subtype: "Line", Rect: [10, 10, 100, 100], L: [10, 10, 100, 100], C: [1, 0, 0], LE: ["None", "OpenArrow"] });
    page.node.set(PDFName.of("Annots"), doc.context.obj([doc.context.register(arrow)]));
    expect((await AnnotatedPdf.load(await doc.save())).initial).toEqual([]);
  });
});

describe("Update018: outline entries", () => {
  const item = (id: string, children: OutlineItem[] = []): OutlineItem => ({ id, title: id, page: 1, children, open: false });
  const shape = (items: readonly OutlineItem[]): string => items.map((i) => i.id + (i.children.length ? `(${shape(i.children)})` : "")).join(" ");
  const items = [item("a", [item("a1"), item("a2")]), item("b")];

  it("move one step at a time, with what is under them", () => {
    expect(shape(moveOutlineItem(items, "b", "up"))).toBe("b a(a1 a2)");
    expect(shape(moveOutlineItem(items, "b", "in"))).toBe("a(a1 a2 b)");
    expect(shape(moveOutlineItem(items, "a1", "out"))).toBe("a(a2) a1 b");
    expect(shape(moveOutlineItem(items, "a1", "down"))).toBe("a(a2 a1) b");
    expect(outlineMoves(items, "a")).toEqual({ up: false, down: true, in: false, out: false });
  });

  it("are added, edited, moved and deleted in the sidebar", async () => {
    const { controller } = await boot();
    const view = () => <OutlineTab state={controller.getState()} controller={controller} currentPage={2} onNavigate={() => undefined} />;
    const r = render(view());
    const press = (name: string) => {
      act(() => void fireEvent.click(r.getByRole("button", { name })));
      r.rerender(view());
    };
    const fill = (title: string, page: string) => {
      fireEvent.change(r.getByLabelText("Entry title"), { target: { value: title } });
      fireEvent.change(r.getByLabelText("Entry page"), { target: { value: page } });
      press("OK");
    };
    press("+ Entry");
    fill("Intro", "1");
    press("+ Entry");
    fill("Results", "3");
    press("Move in: under the entry above");
    expect(controller.getState().outline).toMatchObject([{ title: "Intro", page: 1, children: [{ title: "Results", page: 3 }] }]);
    fireEvent.click(r.getByText("Intro"));
    r.rerender(view());
    press("Delete");
    expect(controller.getState().outline).toMatchObject([{ title: "Results", children: [] }]);
  });
});

describe("Update018: Apple Pencil double-tap", () => {
  it("opens Annotate from reading, then goes to Select and stays", async () => {
    const { controller, native } = await boot();
    native.deliver({ type: "pencilDoubleTap" });
    expect(controller.getState().mode).toBe("annotate");
    controller.setAnnotTool("ink");
    native.deliver({ type: "pencilDoubleTap" });
    expect(controller.getState()).toMatchObject({ mode: "annotate", annot: { tool: "select" } });
  });
});

describe("Update018: page thumbnails", () => {
  it("the widest page fills the panel", () => {
    const { thumbs, zoom } = layOutThumbs([{ width: 600, height: 800 }, { width: 300, height: 300 }], 150);
    expect(zoom).toBe(0.25);
    expect(thumbs[1]).toMatchObject({ page: 2, width: 75, height: 75 });
    expect(thumbs[1]!.top).toBeGreaterThan(thumbs[0]!.top + 200);
  });
});

describe("Update018: pinch and finger scrolling", () => {
  it("the preview ends exactly where the commit puts the page", () => {
    const z = new ZoomController(1);
    z.beginGesture({ x: 100, y: 100 }, { left: 0, top: 500 }, { content: { width: 800, height: 5000 }, viewport: { width: 800, height: 600 } });
    const t = z.updateGesture(2, { x: 120, y: 90 }, { left: 0, top: 510 });
    const end = z.endGesture();
    expect(end).toEqual({ scale: 2, scroll: { left: 80, top: 1110 } });
    expect(t.transform).toBe("translate(-80px, -600px) scale(2)");
  });

  it("holds the page inside the document", () => {
    const z = new ZoomController(1);
    z.beginGesture({ x: 0, y: 0 }, { left: 0, top: 0 }, { content: { width: 800, height: 1000 }, viewport: { width: 800, height: 600 } });
    z.updateGesture(1, { x: 50, y: 200 });
    expect(z.endGesture().scroll).toEqual({ left: 0, top: 0 });
  });

  describe("in the scroller", () => {
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
    });
    afterEach(() => {
      cleanup();
      setToolDrag(false);
      resetStylusSeen();
      vi.restoreAllMocks();
    });

    const mount = (mode = "annotate") =>
      render(
        <DocumentScroller
          {...({
            controller: { activatePage: () => undefined },
            source: fakePdfSource([{ width: 612, height: 792 }]),
            platform: "ios",
            mode,
            scheduler: new FakeScheduler(),
            zoomCommand: null,
            navigateTo: null,
            arrowCommand: null,
            onCurrentPageChange: () => undefined,
          } as unknown as ComponentProps<typeof DocumentScroller>)}
        />,
      ).getByTestId("paper");
    const touch = (type: string, at: [number, number][]) =>
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches: at.map(([clientX, clientY]) => ({ clientX, clientY, touchType: "direct" })) });

    it("one finger scrolls natively unless a tool is being dragged", () => {
      const paper = mount();
      expect(paper.dispatchEvent(touch("touchmove", [[10, 10]]))).toBe(true);
      setToolDrag(true);
      expect(paper.dispatchEvent(touch("touchmove", [[10, 10]]))).toBe(false);
    });

    it("two fingers zoom by the change of their distance", () => {
      const paper = mount("reading");
      const before = Number(paper.dataset.scale);
      act(() => {
        paper.dispatchEvent(touch("touchstart", [[100, 100], [200, 100]]));
        paper.dispatchEvent(touch("touchmove", [[95, 100], [205, 100]])); // over the threshold: zooming starts here
        paper.dispatchEvent(touch("touchmove", [[40, 100], [260, 100]]));
        paper.dispatchEvent(touch("touchend", []));
      });
      expect(Number(paper.dataset.scale) / before).toBeCloseTo(2, 5);
      expect(paper.style.transform).toBe("");
    });

    it("two fingers that keep their distance do not zoom", () => {
      const paper = mount("reading");
      const before = paper.dataset.scale;
      act(() => {
        paper.dispatchEvent(touch("touchstart", [[100, 100], [200, 100]]));
        paper.dispatchEvent(touch("touchmove", [[100, 160], [202, 160]]));
        paper.dispatchEvent(touch("touchend", []));
      });
      expect(paper.dataset.scale).toBe(before);
    });
  });
});
