import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Platform } from "../bridge/protocol";
import type { AnnotState, DocumentController, Mode } from "../controller/documentController";
import { ZoomController, type ScrollPosition } from "../geometry/zoom";
import type { PdfDocumentSource } from "../pdf/pdfSource";
import type { Scheduler } from "../sidecar/sceneStore";
import {
  computeLayout,
  PAGE_GAP_PT,
  pageWithLargestVisibleArea,
  renderWindow,
  scrollTopForPage,
} from "../virtualization/layout";
import { DocumentView } from "./DocumentView";
import { CANCEL_ANNOT_DRAG_EVENT, fingersOf, Glide, noteStylus, pinchOf, routePointer, routeWheel, stylusSeen, toolDragActive, wheelZoomFactor } from "./inputRouting";
import type { PreviewCache } from "./previewCache";
import type { EquationRenderer } from "../equations/equation";
import type { SearchHighlights } from "./FindBar";
import { ARROW_SCROLL_PX, arrowStep, textColumn } from "./pageNav";
import { nearSelectionHandle } from "./textSelection";

/** Toolbar zoom: in / out, Fit Width, and (Update009) Fit Page and Fit Text. */
export type ZoomKind = "in" | "out" | "fit" | "fitPage" | "fitText";

/** Margin kept on each side by Fit Width / Fit Text, in screen pixels. */
const FIT_MARGIN_PX = 16;

/** After scrolling settles in markup mode, the live instance follows the most visible page (D5). */
export const ACTIVE_PAGE_SETTLE_MS = 150;

/** Two fingers that change their distance by less than this fraction scroll the document without zooming it. */
const PINCH_SLOP = 0.03;

/** The mode changed in the middle of a pinch: drop it. */
function endPinchQuietly(zoom: ZoomController, stack: HTMLElement | null): void {
  zoom.cancelGesture();
  if (stack) stack.style.transform = "";
}

interface Props {
  controller: DocumentController;
  source: PdfDocumentSource;
  platform: Platform;
  mode: Mode;
  /** iPad, Annotate mode, text selected: touches reach the text, for the handles iPadOS draws (see usesNativeHandles). */
  nativeSelection?: boolean;
  activePage: number | null;
  readOnly: boolean;
  sceneEpoch: number;
  previewCache: PreviewCache;
  scheduler: Scheduler;
  zoomCommand: { kind: ZoomKind; nonce: number } | null;
  /** `y`: points from the top of the page to bring into view (an annotation in the sidebar). `end`: scroll to the very end of the document (End / ⌘↓). */
  navigateTo: { page: number; y?: number; end?: boolean; nonce: number } | null;
  /** The page turned last (Update014). */
  turned: { page: number; nonce: number } | null;
  /** ↑ (-1) / ↓ (1), Update011: scroll, or jump a page in Fit Page. */
  arrowCommand?: { direction: 1 | -1; nonce: number } | null;
  onCurrentPageChange: (page: number) => void;
  equations: EquationRenderer;
  annot: AnnotState;
  /** Find (Update006): the find bar's matches, drawn on the pages. */
  search?: SearchHighlights | null;
  /** Split view (Update018): false in the view without focus, which hosts neither the live Excalidraw editor nor a text field. */
  focused?: boolean;
  /** The page to open at (the second view of a split starts where the first one is). */
  initialPage?: number;
  /** Changes when the split view opens, closes or turns: the last fit is applied again for the new size. */
  refitKey?: string;
}

interface GestureEventLike extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

export function DocumentScroller(props: Props) {
  const { controller, source, platform, mode, focused = true } = props;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef<ZoomController | null>(null);
  const pendingScroll = useRef<ScrollPosition | null>(null);
  const stackRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ width: 1024, height: 768 });
  /** Where the document is scrolled to. Not state: a scroll renders again only when other pages come into the window (Update018). */
  const scrollTop = useRef(0);
  const [, renderAgain] = useReducer((n: number) => n + 1, 0);
  const [scale, setScale] = useState(1);
  const [fitted, setFitted] = useState(false);
  /** The fit in force (Fit Page on open) until any other zoom (Update011). */
  const fit = useRef<"fit" | "fitPage" | "fitText" | null>("fitPage");

  zoomRef.current ??= new ZoomController(1);
  const zoom = zoomRef.current;

  const maxPageWidth = useMemo(() => source.pageSizes.reduce((m, s) => Math.max(m, s.width), 0), [source.pageSizes]);
  const layout = useMemo(() => computeLayout(source.pageSizes, scale), [source.pageSizes, scale]);
  const look = () => {
    const at = { scrollTop: scrollTop.current, height: viewport.height };
    return { range: renderWindow(layout, at), current: pageWithLargestVisibleArea(layout, at) };
  };
  const { range, current } = look();

  const settleTimer = useRef<unknown>(null);
  /** In markup mode the live instance moves to the page in view once scrolling settles (D5). */
  const settle = (page: number | null) => {
    props.scheduler.clearTimeout(settleTimer.current);
    if (mode !== "markup" || !focused || page === null) return;
    settleTimer.current = props.scheduler.setTimeout(() => controller.activatePage(page), ACTIVE_PAGE_SETTLE_MS);
  };
  const onScrolled = () => {
    scrollTop.current = scrollerRef.current?.scrollTop ?? 0;
    const next = look();
    if (next.range?.first !== range?.first || next.range?.last !== range?.last || next.current !== current) renderAgain();
    settle(next.current);
  };
  /** The listeners below live across renders; this is always the current one. */
  const scrolled = useRef(onScrolled);
  scrolled.current = onScrolled;

  // Viewport size.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const measure = () => setViewport({ width: el.clientWidth || 1024, height: el.clientHeight || 768 });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** The viewport size as it is now (the `viewport` state can lag one render behind the first layout). */
  const viewportNow = () => {
    const el = scrollerRef.current;
    return { width: el?.clientWidth || viewport.width, height: el?.clientHeight || viewport.height };
  };

  /** Scale at which `page` fits whole in the viewport (Fit Page). */
  const fitPageScaleFor = (page: number) => {
    const vp = viewportNow();
    return zoom.fitPageScale(vp.width, vp.height, maxPageWidth, source.pageSizes[page - 1]?.height ?? 0, PAGE_GAP_PT, FIT_MARGIN_PX);
  };

  // Initial fit: the whole first page (Fit Page is the default on open, Update009).
  useEffect(() => {
    if (fitted || maxPageWidth <= 0) return;
    const page = Math.min(Math.max(1, props.initialPage ?? 1), source.pageSizes.length);
    const next = zoom.zoomTo(fitPageScaleFor(page), { x: 0, y: 0 }, { left: 0, top: 0 }).scale;
    applyZoom(next, { left: 0, top: scrollTopForPage(computeLayout(source.pageSizes, next), page) });
    setFitted(true);
  }, [fitted, maxPageWidth, viewport.width, zoom]);

  // Apply scroll correction after a committed zoom re-lays out the stack.
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    const target = pendingScroll.current;
    if (!el || !target) return;
    pendingScroll.current = null;
    const stack = el.querySelector<HTMLElement>(".page-stack");
    if (stack) stack.style.transform = ""; // the pinch preview, now that the pages have that size
    el.scrollLeft = target.left;
    el.scrollTop = target.top;
    onScrolled();
  }, [scale]);

  /** Commits `next` (already applied to the ZoomController) and scrolls to `scroll` once the stack is re-laid out. */
  const applyZoom = (next: number, scroll: ScrollPosition) => {
    const el = scrollerRef.current;
    if (next === scale) {
      // Same scale: no re-layout, so scroll now.
      if (el) {
        el.scrollLeft = scroll.left;
        el.scrollTop = scroll.top;
        scrolled.current();
      }
      return;
    }
    pendingScroll.current = scroll;
    scrollTop.current = scroll.top; // so the first render at the new scale has the right pages
    setScale(next);
  };

  const commitZoom = (target: number, anchor: { x: number; y: number }) => {
    fit.current = null;
    const el = scrollerRef.current;
    const scroll = { left: el?.scrollLeft ?? 0, top: el?.scrollTop ?? 0 };
    const commit = zoom.zoomTo(target, anchor, scroll);
    applyZoom(commit.scale, commit.scroll);
  };

  /** The page with the largest visible area right now. */
  const pageShowing = () => {
    const el = scrollerRef.current;
    return pageWithLargestVisibleArea(layout, { scrollTop: el?.scrollTop ?? scrollTop.current, height: viewportNow().height }) ?? 1;
  };

  /** Runs a toolbar zoom; returns a function that stops one still waiting for the page's text. */
  const runZoom = (kind: ZoomKind): (() => void) | undefined => {
    const vp = viewportNow();
    if (kind === "fit") {
      commitZoom(zoom.fitWidthScale(vp.width, maxPageWidth, FIT_MARGIN_PX), { x: 0, y: 0 });
      fit.current = "fit";
    } else if (kind === "fitPage") {
      // Fit Page: the page showing, whole, at the top of the viewport.
      const page = pageShowing();
      fit.current = "fitPage";
      const next = zoom.zoomTo(fitPageScaleFor(page), { x: 0, y: 0 }, { left: 0, top: 0 }).scale;
      applyZoom(next, { left: 0, top: scrollTopForPage(computeLayout(source.pageSizes, next), page) });
    } else if (kind === "fitText") {
      // Fit Text: the text column of the page showing fills the width (the page margins scroll out of view).
      const page = pageShowing();
      const el = scrollerRef.current;
      const before = layout.slots[page - 1];
      const offsetInPage = before && el ? (el.scrollTop - before.top) / layout.scale : 0;
      let cancelled = false;
      const size = source.pageSizes[page - 1];
      void (source.getTextRuns?.(page) ?? Promise.resolve([])).then((runs) => {
        if (cancelled || !size) return;
        const column = textColumn(runs, size.width);
        if (!column) {
          commitZoom(zoom.fitWidthScale(vp.width, maxPageWidth, FIT_MARGIN_PX), { x: 0, y: 0 });
          fit.current = "fit";
          return;
        }
        fit.current = "fitText";
        const next = zoom.zoomTo(zoom.fitTextScale(vp.width, column.right - column.left, FIT_MARGIN_PX), { x: 0, y: 0 }, { left: 0, top: 0 }).scale;
        const slot = computeLayout(source.pageSizes, next).slots[page - 1];
        if (!slot) return;
        applyZoom(next, {
          left: Math.max(0, slot.left + column.left * next - FIT_MARGIN_PX),
          top: Math.max(0, slot.top + offsetInPage * next),
        });
      });
      return () => {
        cancelled = true;
      };
    } else {
      commitZoom(zoom.scale * (kind === "in" ? 1.25 : 0.8), { x: vp.width / 2, y: vp.height / 2 });
    }
    return undefined;
  };

  // Toolbar zoom commands.
  useEffect(() => (props.zoomCommand ? runZoom(props.zoomCommand.kind) : undefined), [props.zoomCommand?.nonce]);

  // The split view opened, closed or turned (Update018): the same fit for the new size.
  const refitted = useRef(props.refitKey);
  useEffect(() => {
    if (refitted.current === props.refitKey) return;
    refitted.current = props.refitKey;
    return fit.current ? runZoom(fit.current) : undefined;
  }, [props.refitKey]);

  // A page was turned (Update014): it stays in view, and whole in Fit Page.
  useLayoutEffect(() => {
    if (!props.turned || !focused) return;
    const { page } = props.turned;
    const next = fit.current === "fitPage" ? zoom.zoomTo(fitPageScaleFor(page), { x: 0, y: 0 }, { left: 0, top: 0 }).scale : scale;
    applyZoom(next, { left: scrollerRef.current?.scrollLeft ?? 0, top: scrollTopForPage(computeLayout(source.pageSizes, next), page) });
  }, [props.turned?.nonce]);

  // Page navigation.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!props.navigateTo || !el) return;
    const { page, y, end } = props.navigateTo;
    if (end) el.scrollTop = el.scrollHeight;
    else el.scrollTop = scrollTopForPage(layout, page) + (y !== undefined ? Math.max(0, y * layout.scale - el.clientHeight / 4) : 0);
    onScrolled();
  }, [props.navigateTo?.nonce]);

  // ↑ / ↓ (Update011): a page at a time in Fit Page, otherwise a short scroll.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!props.arrowCommand || !el) return;
    const { direction } = props.arrowCommand;
    const page = pageShowing();
    if (arrowStep(fit.current === "fitPage", layout.slots[page - 1]?.height ?? 0, viewportNow().height) === "page") {
      const target = Math.min(Math.max(1, page + direction), layout.slots.length);
      el.scrollTop = scrollTopForPage(layout, target);
    } else {
      el.scrollTop += direction * ARROW_SCROLL_PX;
    }
    onScrolled();
  }, [props.arrowCommand?.nonce]);

  // Report the current page; the live markup instance follows it.
  const { onCurrentPageChange } = props;
  useEffect(() => {
    if (current !== null) onCurrentPageChange(current);
  }, [current, onCurrentPageChange]);
  useEffect(() => {
    settle(current);
    return () => props.scheduler.clearTimeout(settleTimer.current);
  }, [layout, viewport.height, mode, focused, controller, props.scheduler]);

  // Gesture + wheel routing (D3/D4). Capture phase on window/stack so Excalidraw never sees these events.
  useEffect(() => {
    const scroller = scrollerRef.current;
    const stack = stackRef.current;
    if (!scroller || !stack) return;
    const pageStack = () => stack.querySelector<HTMLElement>(".page-stack");
    const anchorOf = (clientX: number, clientY: number) => {
      const r = scroller.getBoundingClientRect();
      return { x: clientX - r.left, y: clientY - r.top };
    };

    // ---- two fingers on the screen, or a trackpad pinch: move and zoom (Update018)
    const glide = new Glide();
    let frame: number | null = null;
    let latest: { factor: number; anchor: { x: number; y: number } } | null = null;
    const position = () => ({ left: scroller.scrollLeft, top: scroller.scrollTop });
    const beginPinch = (x: number, y: number) => {
      glide.stop();
      latest = null;
      zoom.beginGesture(anchorOf(x, y), position(), {
        content: { width: scroller.scrollWidth, height: scroller.scrollHeight },
        viewport: { width: scroller.clientWidth, height: scroller.clientHeight },
      });
    };
    const showPinch = () => {
      frame = null;
      const ps = pageStack();
      // One transform: PDF canvas + markup move together.
      if (latest && zoom.isGestureActive && ps) ps.style.transform = zoom.updateGesture(latest.factor, latest.anchor, position()).transform;
    };
    const updatePinch = (factor: number, x: number, y: number) => {
      latest = { factor, anchor: anchorOf(x, y) };
      frame ??= requestAnimationFrame(showPinch); // at most once per frame
    };
    /** Returns true when the pinch only moved the document. */
    const endPinch = (): boolean => {
      if (frame !== null) cancelAnimationFrame(frame);
      showPinch();
      const before = zoom.scale;
      const { scale: next, scroll } = zoom.endGesture();
      const ps = pageStack();
      if (next === before) {
        if (ps) ps.style.transform = "";
        scroller.scrollLeft = scroll.left;
        scroller.scrollTop = scroll.top;
        scrolled.current();
        return true;
      }
      fit.current = null;
      pendingScroll.current = scroll;
      scrollTop.current = scroll.top;
      // In one go with the scroll position, or a frame would show the old size without the preview.
      flushSync(() => setScale(next));
      return false;
    };

    // Trackpad (Mac). On iPad and iPhone the same events come with two fingers, which the touch handlers follow more closely.
    const ownGesture = (e: Event) => platform !== "ios" && scroller.contains(e.target as Node | null);
    const onGestureStart = (e: Event) => {
      const g = e as GestureEventLike;
      e.preventDefault();
      e.stopPropagation();
      if (ownGesture(e)) beginPinch(g.clientX, g.clientY);
    };
    const onGestureChange = (e: Event) => {
      const g = e as GestureEventLike;
      e.preventDefault();
      e.stopPropagation();
      if (platform !== "ios" && zoom.isGestureActive) updatePinch(g.scale, g.clientX, g.clientY);
    };
    const onGestureEnd = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      if (platform !== "ios" && zoom.isGestureActive) endPinch();
    };

    /** The Pencil on the page in Annotate or Markup. Until it lifts, touches (a resting palm) neither scroll nor zoom, or the page would move under it (Update017). */
    let penDown: number | null = null;
    /** A touch on a handle of the selected text belongs to iPadOS. */
    let onHandle = false;
    /** The distance between the fingers when the pinch started. */
    let startSpan = 0;
    let zooming = false;
    const onTouchStart = (e: TouchEvent) => {
      glide.stop();
      const fingers = fingersOf(e.touches);
      // Excalidraw cancels every touch on its canvas, which would stop the finger scroll.
      if (mode === "markup" && fingers.length === e.touches.length) e.stopPropagation();
      const pinch = pinchOf(fingers);
      if (!pinch || penDown !== null || zoom.isGestureActive) return;
      startSpan = pinch.span;
      zooming = false;
      beginPinch(pinch.x, pinch.y);
    };
    const onTouchMove = (e: TouchEvent) => {
      const pinch = startSpan > 0 && zoom.isGestureActive ? pinchOf(fingersOf(e.touches)) : null;
      if (pinch) {
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        // A small change of the distance is a two-finger scroll, not a zoom.
        if (!zooming && Math.abs(pinch.span / startSpan - 1) > PINCH_SLOP) {
          zooming = true;
          startSpan = pinch.span; // zoom on from here, without a step
        }
        updatePinch(zooming ? pinch.span / startSpan : 1, pinch.x, pinch.y);
        glide.track(pinch.x, pinch.y, e.timeStamp);
        return;
      }
      // Whatever a tool or the Pencil does must not scroll; every other finger scrolls natively.
      if (mode !== "reading" && !onHandle && (penDown !== null || toolDragActive()) && e.cancelable) e.preventDefault();
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) onHandle = false;
      if (startSpan === 0 || fingersOf(e.touches).length >= 2) return;
      startSpan = 0;
      if (!zoom.isGestureActive) return;
      const moved = endPinch();
      if (moved && e.type === "touchend") glide.start(scroller);
      else glide.stop();
    };
    const onWheel = (e: WheelEvent) => {
      if (routeWheel(e.ctrlKey) === "zoom") {
        e.preventDefault();
        e.stopPropagation();
        commitZoom(zoom.scale * wheelZoomFactor(e.deltaY), anchorOf(e.clientX, e.clientY));
        return;
      }
      glide.stop();
      // Plain wheel: keep it away from Excalidraw; the browser's default scroll moves the document.
      if ((e.target as Element | null)?.closest?.(".markup-live")) e.stopPropagation();
    };

    /** Fingers on the page (by pointer id), and whether a second one has made this a two-finger scroll or pinch. */
    const fingers = new Set<number>();
    let multiTouch = false;
    /** Keeps finger pointers from the tools: in Markup and, once a Pencil is used, in Annotate fingers only scroll; otherwise the first finger is the tool and two fingers scroll. */
    const onPointer = (e: PointerEvent) => {
      const down = e.type === "pointerdown";
      if (down) {
        noteStylus(e.pointerType);
        if (e.pointerType === "pen" && mode !== "reading") penDown = e.pointerId;
        if (nearSelectionHandle(e.clientX, e.clientY)) onHandle = true;
      }
      const route = routePointer(e.pointerType, platform, mode, stylusSeen());
      if (route === "documentPan") e.stopPropagation();
      if (route !== "fingerTool") return;
      if (down) fingers.add(e.pointerId);
      if (down && fingers.size > 1) {
        if (!multiTouch) window.dispatchEvent(new Event(CANCEL_ANNOT_DRAG_EVENT));
        multiTouch = true;
      }
      if (multiTouch) e.stopPropagation();
      if (e.type === "pointerup" || e.type === "pointercancel") fingers.delete(e.pointerId);
      if (fingers.size === 0) multiTouch = false;
    };
    // On window: the Pencil may lift anywhere.
    const onPenUp = (e: PointerEvent) => {
      if (e.pointerId === penDown) penDown = null;
    };

    const POINTER_EVENTS = ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const;
    window.addEventListener("gesturestart", onGestureStart, { capture: true, passive: false });
    window.addEventListener("gesturechange", onGestureChange, { capture: true, passive: false });
    window.addEventListener("gestureend", onGestureEnd, { capture: true, passive: false });
    window.addEventListener("pointerup", onPenUp, { capture: true });
    window.addEventListener("pointercancel", onPenUp, { capture: true });
    stack.addEventListener("wheel", onWheel, { capture: true, passive: false });
    for (const type of POINTER_EVENTS) stack.addEventListener(type, onPointer, { capture: true });
    scroller.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    scroller.addEventListener("touchend", onTouchEnd, { capture: true });
    scroller.addEventListener("touchcancel", onTouchEnd, { capture: true });
    return () => {
      glide.stop();
      if (frame !== null) cancelAnimationFrame(frame);
      if (zoom.isGestureActive) endPinchQuietly(zoom, pageStack());
      window.removeEventListener("gesturestart", onGestureStart, { capture: true });
      window.removeEventListener("gesturechange", onGestureChange, { capture: true });
      window.removeEventListener("gestureend", onGestureEnd, { capture: true });
      window.removeEventListener("pointerup", onPenUp, { capture: true });
      window.removeEventListener("pointercancel", onPenUp, { capture: true });
      stack.removeEventListener("wheel", onWheel, { capture: true });
      for (const type of POINTER_EVENTS) stack.removeEventListener(type, onPointer, { capture: true });
      scroller.removeEventListener("touchstart", onTouchStart, { capture: true });
      scroller.removeEventListener("touchmove", onTouchMove, { capture: true });
      scroller.removeEventListener("touchend", onTouchEnd, { capture: true });
      scroller.removeEventListener("touchcancel", onTouchEnd, { capture: true });
    };
  }, [platform, mode, zoom]);

  return (
    <div
      ref={scrollerRef}
      className={`scroller mode-${mode}${platform === "ios" ? " ios" : ""}${props.nativeSelection ? " native-selection" : ""}`}
      data-testid="scroller"
      onScroll={onScrolled}
    >
      <div ref={stackRef}>
        <DocumentView
          source={source}
          layout={layout}
          range={range}
          mode={mode}
          activePage={focused ? props.activePage : null}
          readOnly={props.readOnly}
          penMode={platform === "ios"}
          sceneEpoch={props.sceneEpoch}
          devicePixelRatio={typeof window === "undefined" ? 1 : window.devicePixelRatio || 1}
          previewCache={props.previewCache}
          elementsFor={(p) => controller.elements(p)}
          revisionFor={(p) => controller.revision(p)}
          onElementsChange={controller.updatePage}
          onActivatePage={(p) => controller.activatePage(p)}
          equations={props.equations}
          onLiveEditor={controller.setLiveEditor}
          onSelectedRichChange={controller.setSelectedRich}
          onEditRichRequest={controller.requestRichEdit}
          annotations={{ controller, state: props.annot, focused }}
          search={props.search ?? null}
        />
      </div>
    </div>
  );
}
