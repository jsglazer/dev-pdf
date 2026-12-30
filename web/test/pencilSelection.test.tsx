import { cleanup, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentScroller } from "../src/components/DocumentScroller";
import { resetStylusSeen } from "../src/components/inputRouting";
import { runReach } from "../src/components/textCells";
import { caretAtPoint, nearSelectionHandle, startTextSelectionDrag, textRects, usesNativeHandles } from "../src/components/textSelection";
import { fakePdfSource, FakeScheduler } from "./fixtures/fakes";

vi.mock("../src/components/DocumentView", () => ({ DocumentView: () => <div data-testid="paper" /> }));

const CHAR = 10;
/** Text runs with fixed boxes: 10 px per character, 12 px high. jsdom has no layout, so the boxes are mocked. */
const RUNS = [
  { str: "A full line of text in the left column", x: 100, y: 100 },
  { str: "Short end.", x: 100, y: 114 },
  { str: "Another full line in the left column..", x: 100, y: 128 },
  { str: "Right column, set a little lower down", x: 520, y: 107 },
];

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => null }) as DOMRect;

function buildPage(rotation = 0): Text[] {
  document.body.innerHTML = `<div class="page" data-page="1"><div class="annot-layer"><div class="textLayer" data-main-rotation="${rotation}"></div></div></div>`;
  const layer = document.querySelector(".textLayer")!;
  // A page turned 90° clockwise shows the point (x, y) at (1000 - y, x).
  const place = (x: number, y: number, w: number, h: number) => (rotation === 90 ? box(1000 - y - h, x, h, w) : box(x, y, w, h));
  const nodes = RUNS.map((r) => {
    const span = document.createElement("span");
    span.textContent = r.str;
    span.getBoundingClientRect = () => place(r.x, r.y, r.str.length * CHAR, 12);
    layer.append(span);
    return span.firstChild as Text;
  });
  Range.prototype.getBoundingClientRect = function (this: Range) {
    const r = RUNS[nodes.indexOf(this.startContainer as Text)]!;
    return place(r.x + this.startOffset * CHAR, r.y, (this.endOffset - this.startOffset) * CHAR, 12);
  };
  return nodes;
}

const at = (x: number, y: number, previous?: Range | null) => {
  const c = caretAtPoint(x, y, previous);
  return c && [c.startContainer.textContent, c.startOffset];
};

const originalRect = Range.prototype.getBoundingClientRect;
afterEach(() => {
  Range.prototype.getBoundingClientRect = originalRect;
  document.body.innerHTML = "";
});

describe("Update017: the caret stays on the line under the pointer", () => {
  it("picks the nearest character edge on a line", () => {
    buildPage();
    expect(at(134, 106)).toEqual([RUNS[0]!.str, 3]);
    expect(at(136, 106)).toEqual([RUNS[0]!.str, 4]);
  });

  it("past the end of a short line stays on that line", () => {
    buildPage();
    expect(at(450, 120)).toEqual(["Short end.", 10]);
    expect(at(60, 120)).toEqual(["Short end.", 0]);
  });

  it("between two lines takes the nearer one, and never the other column", () => {
    buildPage();
    expect(at(150, 112.5)).toEqual([RUNS[0]!.str, 5]);
    expect(at(150, 113.5)).toEqual(["Short end.", 5]);
    expect(at(540, 113)).toEqual([RUNS[3]!.str, 2]);
  });

  it("is null far from any text", () => {
    buildPage();
    expect(at(150, 400)).toBeNull();
  });

  it("keeps the line of the drag until the pointer clearly leaves it", () => {
    buildPage();
    const last = caretAtPoint(150, 106);
    expect(at(150, 114.5, last)).toEqual([RUNS[0]!.str, 5]);
    expect(at(150, 114.5)).toEqual(["Short end.", 5]);
    expect(at(150, 118, last)).toEqual(["Short end.", 5]);
  });

  it("works on a page turned 90°", () => {
    buildPage(90);
    expect(at(1000 - 120, 450)).toEqual(["Short end.", 10]);
    expect(at(1000 - 106, 150)).toEqual([RUNS[0]!.str, 5]);
  });
});

const pointer = (type: string, pointerId: number, pointerType: string, x: number, y: number) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperties(e, { pointerId: { value: pointerId }, pointerType: { value: pointerType } });
  return e as PointerEvent;
};

describe("Update017: a palm next to the Pencil", () => {
  it("does not move or end the Pencil's selection", () => {
    const nodes = buildPage();
    const sel = window.getSelection()!;
    startTextSelectionDrag(pointer("pointerdown", 1, "pen", 100, 106));
    window.dispatchEvent(pointer("pointermove", 1, "pen", 200, 106));
    expect([sel.focusNode, sel.focusOffset]).toEqual([nodes[0], 10]);
    window.dispatchEvent(pointer("pointermove", 2, "touch", 300, 134));
    window.dispatchEvent(pointer("pointerup", 2, "touch", 300, 134));
    expect([sel.focusNode, sel.focusOffset]).toEqual([nodes[0], 10]);
    window.dispatchEvent(pointer("pointermove", 1, "pen", 250, 106));
    expect([sel.focusNode, sel.focusOffset]).toEqual([nodes[0], 15]);
    window.dispatchEvent(pointer("pointerup", 1, "pen", 250, 106));
    window.dispatchEvent(pointer("pointermove", 1, "pen", 300, 106));
    expect(sel.focusOffset).toBe(15);
  });

  describe("scrolling", () => {
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
    });
    afterEach(() => {
      cleanup();
      resetStylusSeen();
      vi.restoreAllMocks();
    });

    it("the page holds still until the Pencil lifts; then a finger scrolls again", () => {
      const props = {
        controller: {},
        source: fakePdfSource([{ width: 612, height: 792 }]),
        platform: "ios",
        mode: "annotate",
        scheduler: new FakeScheduler(),
        zoomCommand: null,
        navigateTo: null,
        arrowCommand: null,
        onCurrentPageChange: () => undefined,
      } as unknown as ComponentProps<typeof DocumentScroller>;
      const view = render(<DocumentScroller {...props} />);
      const paper = view.getByTestId("paper");
      const scrollBy = vi.fn();
      view.container.querySelector<HTMLElement>(".scroller")!.scrollBy = scrollBy;
      paper.dispatchEvent(pointer("pointerdown", 1, "pen", 100, 100));
      paper.dispatchEvent(pointer("pointerdown", 2, "touch", 300, 300));
      paper.dispatchEvent(pointer("pointermove", 2, "touch", 300, 280));
      expect(scrollBy).not.toHaveBeenCalled();
      paper.dispatchEvent(pointer("pointerup", 2, "touch", 300, 280));
      paper.dispatchEvent(pointer("pointerup", 1, "pen", 100, 100));
      paper.dispatchEvent(pointer("pointerdown", 3, "touch", 300, 300));
      paper.dispatchEvent(pointer("pointermove", 3, "touch", 300, 280));
      expect(scrollBy).toHaveBeenCalledWith(0, 20);
    });
  });
});

describe("Update017: the iPad's own selection handles in Annotate mode", () => {
  it("get the text for Select and the text markup tools on iPad only", () => {
    expect((["select", "highlight", "underline", "strikeout"] as const).every((t) => usesNativeHandles("ios", t))).toBe(true);
    expect((["ink", "note", "freetext"] as const).some((t) => usesNativeHandles("ios", t))).toBe(false);
    expect(usesNativeHandles("macos", "select")).toBe(false);
  });

  it("a touch on a handle is told apart from a touch elsewhere", () => {
    const nodes = buildPage();
    Range.prototype.getClientRects = () => [box(200, 100, 50, 12)] as unknown as DOMRectList;
    expect(nearSelectionHandle(250, 118)).toBe(false); // nothing selected
    window.getSelection()!.setBaseAndExtent(nodes[0]!, 10, nodes[0]!, 15);
    expect(nearSelectionHandle(250, 118)).toBe(true);
    expect(nearSelectionHandle(200, 90)).toBe(true);
    expect(nearSelectionHandle(400, 300)).toBe(false);
  });
});

describe("Update017: hit areas for the selection handles", () => {
  const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const page = rect(0, 0, 600, 800);

  it("reach halfway to the neighbours, else to the page edge", () => {
    const [a, b, c] = runReach([rect(100, 100, 200, 12), rect(100, 120, 80, 12), rect(184, 120, 40, 12)], page);
    expect(a).toEqual({ left: 100, right: 300, top: 100, bottom: 4 });
    expect(b).toEqual({ left: 100, right: 2, top: 4, bottom: 668 });
    expect(c).toEqual({ left: 2, right: 376, top: 4, bottom: 668 });
  });

  it("stop halfway to the other column", () => {
    const [l, r] = runReach([rect(50, 100, 200, 12), rect(290, 105, 200, 12)], page);
    expect(l!.right).toBe(20);
    expect(r!.left).toBe(20);
  });

  it("never cover the letter under an accent", () => {
    const [, accent] = runReach([rect(100, 100, 8, 12), rect(101, 97, 5, 12), rect(120, 100, 50, 12)], page);
    expect(accent!.top + accent!.bottom).toBe(0);
  });
});

describe("Update017: marking a selection", () => {
  it("measures the letters, not the padded elements", () => {
    const nodes = buildPage();
    const measured: (Node | null)[] = [];
    Range.prototype.getClientRects = function (this: Range) {
      measured.push(this.startContainer === this.endContainer ? this.startContainer : null);
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    };
    const range = document.createRange();
    range.setStart(nodes[0]!, 7);
    range.setEnd(nodes[2]!, 7);
    expect(textRects(range).map((r) => [r.left, r.top, r.width])).toEqual([
      [170, 100, 310],
      [100, 114, 100],
      [100, 128, 70],
    ]);
    expect(measured).toEqual([nodes[0], nodes[1], nodes[2]]);
  });
});
