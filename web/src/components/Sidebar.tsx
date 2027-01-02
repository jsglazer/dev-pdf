import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bookmarkList } from "../annotations/outline";
import { cssColor, isTextMarkup, type Annot } from "../annotations/model";
import type { ControllerState, DocumentController } from "../controller/documentController";
import type { PdfDocumentSource, TextRun } from "../pdf/pdfSource";
import { OutlineTab } from "./OutlineTab";
import { PageThumbs } from "./PageThumbs";
import type { PreviewCache } from "./previewCache";
import { SplitHandle } from "./SplitHandle";
import { ANNOT_KIND_LABEL, annotSummary, markupSummary, textUnderQuads } from "./sidebarData";

export type SidebarTab = "bookmarks" | "outline" | "annotations" | "markup" | "pagemarks";

const TABS: { tab: SidebarTab; label: string; title: string }[] = [
  { tab: "bookmarks", label: "Bookmarks", title: "Bookmarks: the PDF's outline entries, by page. Add, rename, move or delete them." },
  { tab: "outline", label: "Outline", title: "The PDF's table of contents. Add, edit, move or delete entries." },
  { tab: "annotations", label: "Annotations", title: "Highlights, notes, pen, shapes and text boxes saved in the PDF" },
  { tab: "markup", label: "Markup", title: "Pages with Excalidraw markup" },
  { tab: "pagemarks", label: "Pagemarks", title: "Pages you named. Click one to see it in the thumbnails below." },
];

interface Props {
  tab: SidebarTab;
  onTab: (tab: SidebarTab) => void;
  state: ControllerState;
  controller: DocumentController;
  source: PdfDocumentSource;
  previewCache: PreviewCache;
  currentPage: number;
  /** Scrolls to `page`, optionally to `y` points from its top. */
  onNavigate: (page: number, y?: number) => void;
  /** A bookmark that should start in rename mode (just added with ⌘D or the toolbar). */
  renameRequest: { id: string; nonce: number } | null;
  /** The share of the height the tabs take; the page thumbnails below have the rest. */
  tabsRatio: number;
  onTabsRatio: (ratio: number) => void;
}

/**
 * The document sidebar (Update004): Bookmarks, Outline, Annotations, Excalidraw Markup and Pagemarks, one tab at a
 * time, over a pane with every page's thumbnail. Bookmarks and Outline are two views of the PDF's /Outlines tree; edits are saved into the PDF.
 */
export function Sidebar(p: Props) {
  const splitRef = useRef<HTMLDivElement | null>(null);
  const [shown, setShown] = useState<{ page: number; nonce: number } | null>(null);
  // The thumbnails follow the document again once it moves to another page.
  useEffect(() => setShown(null), [p.currentPage]);
  return (
    <aside className="sidebar" aria-label="Sidebar">
      <div className="sidebar-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.tab}
            type="button"
            role="tab"
            aria-selected={p.tab === t.tab}
            className={p.tab === t.tab ? "active" : ""}
            title={t.title}
            onClick={() => p.onTab(t.tab)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="sidebar-split" ref={splitRef}>
        <div className="sidebar-body" role="tabpanel" style={{ flexGrow: p.tabsRatio }}>
          {p.tab === "bookmarks" && <BookmarksTab {...p} />}
          {p.tab === "outline" && <OutlineTab {...p} />}
          {p.tab === "annotations" && <AnnotationsTab {...p} />}
          {p.tab === "markup" && <MarkupTab {...p} />}
          {p.tab === "pagemarks" && <PagemarksTab {...p} onShowPage={(page) => setShown((s) => ({ page, nonce: (s?.nonce ?? 0) + 1 }))} />}
        </div>
        <SplitHandle
          axis="y"
          label="Height of the page thumbnails"
          onDrag={(y) => {
            const box = splitRef.current?.getBoundingClientRect();
            if (box) p.onTabsRatio(Math.max(0.15, Math.min(0.85, (y - box.top) / box.height)));
          }}
        />
        <div className="thumbs-pane" role="region" aria-label="Pages" style={{ flexGrow: 1 - p.tabsRatio }}>
          <PageThumbs state={p.state} controller={p.controller} source={p.source} previewCache={p.previewCache} currentPage={p.currentPage} shown={shown} onNavigate={p.onNavigate} />
        </div>
      </div>
    </aside>
  );
}

// ---- Bookmarks -------------------------------------------------------------------------------------------

function BookmarksTab({ state, controller, currentPage, onNavigate, renameRequest }: Props) {
  const list = useMemo(() => bookmarkList(state.outline).map((b) => ({ id: b.id, name: b.title, page: b.page! })), [state.outline]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const editable = state.outlineEditable;
  useEffect(() => {
    if (renameRequest) setRenaming(renameRequest.id);
  }, [renameRequest?.nonce]);

  const add = () => {
    const id = controller.addBookmark(currentPage);
    if (id) setRenaming(id);
  };

  return (
    <>
      <div className="sidebar-actions">
        <button type="button" onClick={add} disabled={!editable} title={editable ? "Bookmark the page you're on (⌘D)" : undefined}>
          + Bookmark page {currentPage}
        </button>
      </div>
      {!editable && <p className="sidebar-note">This PDF can't be edited here, so its bookmarks are read-only.</p>}
      {list.length === 0 ? (
        <p className="sidebar-empty">No bookmarks yet. Bookmarks are saved in the PDF, so other PDF apps show them too.</p>
      ) : (
        <MarkList
          kind="Bookmark"
          marks={list}
          currentPage={currentPage}
          editable={editable}
          renaming={renaming}
          setRenaming={setRenaming}
          onChoose={onNavigate}
          onRename={controller.renameBookmark}
          onRetarget={controller.retargetBookmark}
          onDelete={controller.deleteBookmark}
        />
      )}
    </>
  );
}

// ---- Pagemarks -------------------------------------------------------------------------------------------

/** Named pages. Clicking one shows its thumbnail in the pane below; the document itself does not move. */
function PagemarksTab({ state, controller, currentPage, onShowPage }: Props & { onShowPage: (page: number) => void }) {
  const [renaming, setRenaming] = useState<string | null>(null);
  /** The page being named, while the name is asked for. */
  const [naming, setNaming] = useState<number | null>(null);
  const editable = state.annot.available;
  return (
    <>
      <div className="sidebar-actions">
        <button type="button" onClick={() => setNaming(currentPage)} disabled={!editable} title={editable ? "Name the page you're on" : undefined}>
          + Pagemark page {currentPage}
        </button>
      </div>
      {!editable && <p className="sidebar-note">This PDF can't be edited here, so its pagemarks are read-only.</p>}
      {state.pagemarks.length === 0 ? (
        <p className="sidebar-empty">No pagemarks yet. Clicking a pagemark shows its page in the thumbnails below and leaves the document where it is.</p>
      ) : (
        <MarkList
          kind="Pagemark"
          marks={state.pagemarks}
          currentPage={currentPage}
          editable={editable}
          renaming={renaming}
          setRenaming={setRenaming}
          onChoose={onShowPage}
          onRename={controller.renamePagemark}
          onRetarget={controller.retargetPagemark}
          onDelete={controller.deletePagemark}
        />
      )}
      {naming !== null && (
        <PagemarkDialog
          page={naming}
          onDone={(name) => {
            if (name !== null) controller.addPagemark(naming, name);
            setNaming(null);
          }}
        />
      )}
    </>
  );
}

/** Asks for a new pagemark's name. */
function PagemarkDialog({ page, onDone }: { page: number; onDone: (name: string | null) => void }) {
  const [name, setName] = useState(`Page ${page}`);
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  // On the body: inside the sidebar it would be clipped to it where the sidebar floats (iPhone).
  return createPortal(
    <div className="eq-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onDone(null)}>
      <form
        className="eq-dialog"
        role="dialog"
        aria-label="New pagemark"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onDone(name);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") onDone(null);
        }}
      >
        <div className="eq-title">New pagemark for page {page}</div>
        <input ref={ref} className="eq-input pagemark-name" aria-label="Pagemark name" value={name} onChange={(e) => setName(e.target.value)} />
        <div className="eq-actions">
          <span className="eq-hint">Saved into the PDF.</span>
          <button type="button" onClick={() => onDone(null)}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!name.trim()}>
            Add
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

// ---- rows of Bookmarks and Pagemarks ---------------------------------------------------------------------

interface MarkListProps {
  kind: "Bookmark" | "Pagemark";
  marks: readonly { id: string; name: string; page: number }[];
  currentPage: number;
  editable: boolean;
  renaming: string | null;
  setRenaming: (id: string | null) => void;
  onChoose: (page: number) => void;
  onRename: (id: string, name: string) => void;
  onRetarget: (id: string, page: number) => void;
  onDelete: (id: string) => void;
}

function MarkList({ kind, marks, currentPage, editable, renaming, setRenaming, onChoose, onRename, onRetarget, onDelete }: MarkListProps) {
  return (
    <ul className="sidebar-list">
      {marks.map((m) => (
        <li key={m.id} className={`sidebar-row${m.page === currentPage ? " current" : ""}`}>
          {renaming === m.id ? (
            <RenameField
              label={`${kind} title`}
              initial={m.name}
              onDone={(name) => {
                if (name !== null) onRename(m.id, name);
                setRenaming(null);
              }}
            />
          ) : (
            <button type="button" className="row-main" onClick={() => onChoose(m.page)} onDoubleClick={() => editable && setRenaming(m.id)} title={m.name}>
              <span className="row-title">{m.name || "Untitled"}</span>
              <span className="row-page">{m.page}</span>
            </button>
          )}
          {editable && renaming !== m.id && (
            <span className="row-tools">
              <button type="button" title="Rename" aria-label={`Rename ${m.name}`} onClick={() => setRenaming(m.id)}>
                ✎
              </button>
              <button
                type="button"
                title={`Point it at page ${currentPage}`}
                aria-label={`Move ${m.name} to page ${currentPage}`}
                disabled={m.page === currentPage}
                onClick={() => onRetarget(m.id, currentPage)}
              >
                ⤓
              </button>
              <button type="button" title="Delete" aria-label={`Delete ${m.name}`} onClick={() => onDelete(m.id)}>
                ×
              </button>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function RenameField({ label, initial, onDone }: { label: string; initial: string; onDone: (title: string | null) => void }) {
  const ref = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      ref={ref}
      className="rename-field"
      aria-label={label}
      defaultValue={initial}
      onBlur={(e) => finish(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(e.currentTarget.value);
        else if (e.key === "Escape") finish(null);
      }}
    />
  );
}

// ---- Annotations -----------------------------------------------------------------------------------------

function AnnotationsTab({ state, controller, source, onNavigate }: Props) {
  const all = controller.allAnnotations();
  // Text under highlights / underlines without a comment: read lazily per page, cached per document.
  const runsCache = useRef(new Map<number, TextRun[]>());
  const [, setLoaded] = useState(0);
  // The runs belong to one document at its current page rotations (Update014).
  const cachedFor = useRef(source.pageSizes);
  if (cachedFor.current !== source.pageSizes) {
    cachedFor.current = source.pageSizes;
    runsCache.current = new Map();
  }
  const needPages = [...new Set(all.filter((a) => isTextMarkup(a.kind) && !a.contents.trim()).map((a) => a.page))].filter(
    (pg) => !runsCache.current.has(pg),
  );
  const needKey = needPages.join(",");
  useEffect(() => {
    if (!source.getTextRuns || needPages.length === 0) return;
    let cancelled = false;
    void (async () => {
      for (const pg of needPages) {
        const runs = await source.getTextRuns!(pg).catch(() => []);
        if (cancelled) return;
        runsCache.current.set(pg, runs);
      }
      setLoaded((n) => n + 1);
    })();
    return () => {
      cancelled = true;
    };
  }, [needKey, source]);

  if (!state.annot.available && all.length === 0) {
    return <p className="sidebar-empty">{state.annot.unavailableReason ?? "Annotations are not available for this PDF."}</p>;
  }
  if (all.length === 0) return <p className="sidebar-empty">No annotations. Use Annotate to highlight, underline, draw or add notes.</p>;

  const byPage = new Map<number, Annot[]>();
  for (const a of all) byPage.set(a.page, [...(byPage.get(a.page) ?? []), a]);
  const pages = [...byPage.keys()].sort((a, b) => a - b);
  const select = (a: Annot) => {
    onNavigate(a.page, a.rect.y);
    if (state.mode === "annotate") controller.selectAnnot(a.id);
  };
  return (
    <div>
      {pages.map((pg) => (
        <section key={pg}>
          <h4 className="sidebar-heading">Page {pg}</h4>
          <ul className="sidebar-list">
            {byPage
              .get(pg)!
              .slice()
              .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
              .map((a) => {
                const runs = runsCache.current.get(a.page);
                const marked = isTextMarkup(a.kind) && runs ? textUnderQuads(runs, a.quads ?? []) : undefined;
                const text = annotSummary(a, marked);
                return (
                  <li key={a.id} className={`sidebar-row${state.annot.selectedId === a.id ? " current" : ""}`}>
                    <button
                      type="button"
                      className="row-main annot-row"
                      onClick={() => select(a)}
                      onDoubleClick={() => controller.openAnnotation(a.id)}
                      title="Click to go to it; double-click to select it in Annotate mode"
                    >
                      <span className="annot-swatch" style={{ background: cssColor(a.color) }} />
                      <span className="row-title">
                        <span className="row-kind">{ANNOT_KIND_LABEL[a.kind]}</span>
                        {text && <span className="row-text">{text}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
          </ul>
        </section>
      ))}
    </div>
  );
}

// ---- Excalidraw markup -------------------------------------------------------------------------------------

function MarkupTab({ state, controller, onNavigate }: Props) {
  const rows = [];
  for (let pg = 1; pg <= state.pageSizes.length; pg++) {
    const summary = markupSummary(pg, controller.elements(pg));
    if (summary) rows.push(summary);
  }
  if (rows.length === 0) return <p className="sidebar-empty">No Excalidraw markup yet. Use Markup to draw on a page.</p>;
  return (
    <ul className="sidebar-list">
      {rows.map((r) => (
        <li key={r.page} className={`sidebar-row${state.mode === "markup" && state.activePage === r.page ? " current" : ""}`}>
          <button
            type="button"
            className="row-main markup-row"
            onClick={() => onNavigate(r.page)}
            onDoubleClick={() => {
              if (state.readOnly) return;
              onNavigate(r.page);
              if (state.mode === "markup") controller.activatePage(r.page);
              else controller.setMode("markup", r.page);
            }}
            title="Click to go to the page; double-click to edit its markup"
          >
            <span className="row-title">
              <span className="row-kind">Page {r.page}</span>
              <span className="row-text">{r.kinds}</span>
              {r.text && <span className="row-text quote">{r.text}</span>}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
