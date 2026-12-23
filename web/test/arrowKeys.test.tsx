import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentScroller, type ZoomKind } from "../src/components/DocumentScroller";
import { ARROW_SCROLL_PX } from "../src/components/pageNav";
import type { ComponentProps } from "react";
import { fakePdfSource, FakeScheduler } from "./fixtures/fakes";

vi.mock("../src/components/DocumentView", () => ({ DocumentView: () => null }));

type ScrollerProps = ComponentProps<typeof DocumentScroller>;

/** Three letter pages in a 1000×800 viewport: in Fit Page the scale is 800 / 816, so page n starts at (n - 1) × 804 × scale. */
const PAGE = { width: 612, height: 792 };
const FIT = 800 / 816;
const pageTop = (n: number) => (n - 1) * 804 * FIT;

describe("Update011: ↑ / ↓ in the scroller", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const setup = () => {
    let nonce = 0;
    let props = {
      controller: {},
      source: fakePdfSource([PAGE, PAGE, PAGE]),
      platform: "macos",
      mode: "reading",
      scheduler: new FakeScheduler(),
      zoomCommand: null,
      navigateTo: null,
      arrowCommand: null,
      onCurrentPageChange: () => undefined,
    } as unknown as ScrollerProps;
    const view = render(<DocumentScroller {...props} />);
    const update = (next: Partial<ScrollerProps>) => {
      props = { ...props, ...next };
      view.rerender(<DocumentScroller {...props} />);
    };
    return {
      top: () => screen.getByTestId("scroller").scrollTop,
      arrow: (direction: 1 | -1) => update({ arrowCommand: { direction, nonce: ++nonce } }),
      zoom: (kind: ZoomKind) => update({ zoomCommand: { kind, nonce: ++nonce } }),
    };
  };

  it("jumps a page at a time in Fit Page (the default on open) and stops at both ends", () => {
    const s = setup();
    s.arrow(1);
    expect(s.top()).toBeCloseTo(pageTop(2), 3);
    s.arrow(1);
    s.arrow(1);
    expect(s.top()).toBeCloseTo(pageTop(3), 3);
    s.arrow(-1);
    expect(s.top()).toBeCloseTo(pageTop(2), 3);
    s.arrow(-1);
    s.arrow(-1);
    expect(s.top()).toBe(0);
  });

  it("scrolls at any other zoom, and jumps again after Fit Page", () => {
    const s = setup();
    s.zoom("fit");
    s.arrow(1);
    expect(s.top()).toBe(ARROW_SCROLL_PX);
    s.arrow(1);
    s.arrow(-1);
    expect(s.top()).toBe(ARROW_SCROLL_PX);
    s.zoom("fitPage");
    s.arrow(1);
    expect(s.top()).toBeCloseTo(pageTop(2), 3);
  });
});
