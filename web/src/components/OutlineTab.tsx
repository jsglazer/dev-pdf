import { useEffect, useRef, useState } from "react";
import { canNestUnder, flattenOutline, outlineMoves, type OutlineItem, type OutlineMove, type OutlinePlace } from "../annotations/outline";
import type { ControllerState, DocumentController } from "../controller/documentController";

interface Props {
  state: ControllerState;
  controller: DocumentController;
  currentPage: number;
  onNavigate: (page: number) => void;
}

const MOVES: { move: OutlineMove; label: string; title: string }[] = [
  { move: "up", label: "↑", title: "Move up" },
  { move: "down", label: "↓", title: "Move down" },
  { move: "out", label: "⇤", title: "Move out one level" },
  { move: "in", label: "⇥", title: "Move in: under the entry above" },
];

/** The PDF's table of contents as a tree. Update018: entries can be added, edited, moved and deleted; the changes are saved into the PDF. */
export function OutlineTab({ state, controller, currentPage, onNavigate }: Props) {
  const items = state.outline;
  const editable = state.outlineEditable;
  const [chosen, setChosen] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  /** Entries opened or closed by hand; the others follow the PDF. */
  const [opened, setOpened] = useState<ReadonlyMap<string, boolean>>(new Map());
  const selected = flattenOutline(items).find((f) => f.item.id === chosen)?.item ?? null;
  const moves = selected ? outlineMoves(items, selected.id) : null;

  const show = (id: string, open: boolean) => setOpened((m) => new Map(m).set(id, open));
  const add = (place: OutlinePlace) => {
    const id = controller.addOutlineEntry(currentPage, place);
    if (!id) return;
    if (place && "into" in place) show(place.into, true);
    setChosen(id);
    setEditing(id);
  };
  const move = (m: OutlineMove) => {
    if (!selected) return;
    controller.moveOutlineEntry(selected.id, m);
    if (m !== "in") return;
    const parent = flattenOutline(controller.getState().outline).find((f) => f.item.children.some((c) => c.id === selected.id));
    if (parent) show(parent.item.id, true);
  };

  const row = (item: OutlineItem) => {
    const open = opened.get(item.id) ?? item.open;
    const hasKids = item.children.length > 0;
    return (
      <li key={item.id}>
        <div className={`tree-row${item.page === currentPage ? " current" : ""}${selected?.id === item.id && editable ? " chosen" : ""}`}>
          {hasKids ? (
            <button type="button" className="disclosure" aria-label={open ? "Collapse" : "Expand"} aria-expanded={open} onClick={() => show(item.id, !open)}>
              {open ? "▾" : "▸"}
            </button>
          ) : (
            <span className="disclosure" />
          )}
          {editing === item.id ? (
            <EntryForm
              item={item}
              currentPage={currentPage}
              pageCount={state.pageSizes.length}
              onDone={(result) => {
                if (result) controller.editOutlineEntry(item.id, result.title, result.page);
                setEditing(null);
              }}
            />
          ) : (
            <button
              type="button"
              className="row-main"
              disabled={item.page === null && !editable}
              onClick={() => {
                setChosen(item.id);
                if (item.page) onNavigate(item.page);
              }}
              onDoubleClick={() => editable && setEditing(item.id)}
              title={item.title}
            >
              <span className="row-title">{item.title || "Untitled"}</span>
              {item.page !== null && <span className="row-page">{item.page}</span>}
            </button>
          )}
        </div>
        {hasKids && open && <ul>{item.children.map(row)}</ul>}
      </li>
    );
  };

  return (
    <>
      {editable && (
        <div className="sidebar-actions outline-actions" role="toolbar" aria-label="Outline entries">
          <button type="button" onClick={() => add(selected ? { after: selected.id } : null)} title={selected ? "Add an entry after the selected one, for the page you're on" : "Add an entry for the page you're on"}>
            + Entry
          </button>
          <button type="button" disabled={!selected || !canNestUnder(items, selected.id)} onClick={() => selected && add({ into: selected.id })} title="Add an entry under the selected one, for the page you're on">
            + Sub-entry
          </button>
          <span className="outline-edit">
            <button type="button" disabled={!selected} onClick={() => selected && setEditing(selected.id)} title="Edit the title and page" aria-label="Edit">
              ✎
            </button>
            {MOVES.map((m) => (
              <button key={m.move} type="button" disabled={!moves?.[m.move]} onClick={() => move(m.move)} title={m.title} aria-label={m.title}>
                {m.label}
              </button>
            ))}
            <button type="button" disabled={!selected} onClick={() => selected && controller.deleteBookmark(selected.id)} title="Delete the entry; the ones under it move up into its place" aria-label="Delete">
              ×
            </button>
          </span>
        </div>
      )}
      {items.length === 0 ? <p className="sidebar-empty">This PDF has no outline.{editable ? " Add entries to make one; it is saved in the PDF." : ""}</p> : <ul className="sidebar-tree">{items.map(row)}</ul>}
    </>
  );
}

/** Title and page of an entry. Enter or leaving the form keeps the changes, Esc drops them. */
function EntryForm(p: { item: OutlineItem; currentPage: number; pageCount: number; onDone: (result: { title: string; page: number | null } | null) => void }) {
  const [title, setTitle] = useState(p.item.title);
  const [page, setPage] = useState(p.item.page === null ? "" : String(p.item.page));
  const titleRef = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);
  useEffect(() => titleRef.current?.select(), []);
  const finish = (keep: boolean) => {
    if (done.current) return;
    done.current = true;
    const n = Number(page);
    p.onDone(keep ? { title, page: Number.isInteger(n) && n >= 1 && n <= p.pageCount ? n : null } : null);
  };
  return (
    <form
      className="entry-form"
      onSubmit={(e) => {
        e.preventDefault();
        finish(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) finish(true);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") finish(false);
      }}
    >
      <input ref={titleRef} className="rename-field" aria-label="Entry title" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
      <span className="entry-page">
        <label>
          Page <input className="rename-field" aria-label="Entry page" inputMode="numeric" value={page} onChange={(e) => setPage(e.target.value)} />
        </label>
        {/* Keeps the focus in the form (Safari gives buttons none). */}
        <button type="button" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => setPage(String(p.currentPage))} title="Use the page you're on">
          ⤓ {p.currentPage}
        </button>
        <button type="submit" onMouseDown={(e) => e.preventDefault()}>
          OK
        </button>
      </span>
    </form>
  );
}
