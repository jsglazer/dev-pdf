import { cssColor, FREETEXT_SIZES, INK_WIDTHS, isShape, isTextMarkup, PALETTE, sameColor, type Annot, type AnnotKind, type RGB } from "../annotations/model";
import { kindOfTool, type AnnotState, type AnnotTool, type ColorTarget } from "../controller/documentController";

interface Props {
  annot: AnnotState;
  /** The selected annotation, or those of an area selection (their colour / size controls show). */
  selected: readonly Annot[];
  /** PDF text is selected (Update009): a colour marks it, with the Highlight / Underline / Strike tool, or a highlight under the other tools. */
  textSelected: boolean;
  onTool: (tool: AnnotTool) => void;
  onColor: (color: (typeof PALETTE)[number]["color"]) => void;
  onWidth: (w: number) => void;
  onColorTarget: (target: ColorTarget) => void;
  onFill: (fill: RGB | null) => void;
  onFillOpacity: (opacity: number) => void;
  onTextSize: (s: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onDelete: () => void;
  onEditText: () => void;
}

const TOOLS: { tool: AnnotTool; label: string; title: string; name?: string }[] = [
  { tool: "select", label: "↖ Select", title: "Select, move, recolour or delete annotations" },
  { tool: "highlight", label: "Highlight", title: "Highlight text (drag across it)" },
  { tool: "underline", label: "U̲nderline", title: "Underline text" },
  { tool: "strikeout", label: "S̶trike", title: "Strike through text" },
  { tool: "ink", label: "✎ Pen", title: "Freehand pen, saved as a PDF ink annotation" },
  { tool: "eraser", label: "⌫ Erase", title: "Eraser: rub out the parts of pen strokes it passes over" },
  { tool: "line", label: "╱", name: "Line", title: "Line (hold ⇧ for multiples of 45°)" },
  { tool: "rect", label: "▭", name: "Rectangle", title: "Rectangle (hold ⇧ for a square)" },
  { tool: "oval", label: "⬭", name: "Oval", title: "Oval" },
  { tool: "circle", label: "◯", name: "Circle", title: "Circle" },
  { tool: "area", label: "⬚ Area", title: "Drag a box around pen strokes and shapes to select them; then move, recolour or delete them together" },
  { tool: "note", label: "▤ Note", title: "Sticky note: click where it goes" },
  { tool: "freetext", label: "T Text", title: "Text box: click where it goes" },
];

/** Choices for the background's transparency, in percent. */
const TRANSPARENCIES = [0, 25, 50, 75, 90];

/** Second toolbar row in Annotate mode: tools, colours, pen width / text size, undo, delete. */
export function AnnotationToolbar(p: Props) {
  const { annot, selected } = p;
  const selectionKind: AnnotKind = isTextMarkup(annot.tool) ? annot.tool : "highlight";
  /** What the controls apply to: the selection, or what the tool makes. */
  const toolKind = kindOfTool(annot.tool);
  const kinds: readonly AnnotKind[] = selected.length > 0 ? selected.map((a) => a.kind) : toolKind ? [toolKind] : [];
  const first = selected[0];
  const canFill = !p.textSelected && kinds.some((k) => k === "rect" || k === "oval");
  const target: ColorTarget = canFill ? annot.colorTarget : "line";
  const colorKind: AnnotKind | null = p.textSelected ? selectionKind : (kinds[0] ?? null);
  const withFill = selected.find((a) => a.kind === "rect" || a.kind === "oval");
  const fill = withFill ? (withFill.fill ?? null) : annot.shapeFill;
  const current = target === "fill" ? fill : p.textSelected || !first ? colorKind && annot.colors[colorKind] : first.color;
  const showWidth = kinds.some((k) => k === "ink" || isShape(k));
  const width = first?.strokeWidth ?? (toolKind && isShape(toolKind) ? annot.shapeWidth : annot.inkWidth);
  const widths = [...new Set<number>([...INK_WIDTHS, width])].sort((a, b) => a - b);
  const showSize = selected.length < 2 && kinds[0] === "freetext";
  const opacity = withFill?.fill ? (withFill.fillOpacity ?? 1) : annot.shapeFillOpacity;
  const transparencies = [...new Set([...TRANSPARENCIES, Math.round((1 - opacity) * 100)])].sort((a, b) => a - b);

  return (
    <div
      className="toolbar annot-toolbar"
      role="toolbar"
      aria-label="Annotation tools"
      onMouseDown={(e) => {
        // Buttons keep the PDF text selection (Update009): select text, then a tool, then a colour.
        if ((e.target as HTMLElement).closest("button")) e.preventDefault();
      }}
    >
      {TOOLS.map((t) => (
        <button
          key={t.tool}
          type="button"
          title={t.title}
          aria-label={t.name}
          className={annot.tool === t.tool ? "active" : ""}
          aria-pressed={annot.tool === t.tool}
          onClick={() => p.onTool(t.tool)}
        >
          {t.label}
        </button>
      ))}
      <span className="annot-sep" />
      {canFill && (
        <span className="annot-target" role="group" aria-label="The colours set the">
          {(["line", "fill"] as const).map((k) => (
            <button key={k} type="button" className={target === k ? "active" : ""} aria-pressed={target === k} title={k === "line" ? "The colours set the outline" : "The colours set the background"} onClick={() => p.onColorTarget(k)}>
              {k === "line" ? "Line" : "Fill"}
            </button>
          ))}
        </span>
      )}
      {target === "fill" && (
        <button type="button" className={`swatch none${fill ? "" : " active"}`} title="No background" aria-label="No background" onClick={() => p.onFill(null)} />
      )}
      {PALETTE.map((c) => (
        <button
          key={c.name}
          type="button"
          className={`swatch${current && sameColor(current, c.color) ? " active" : ""}`}
          title={p.textSelected ? `${c.name}: ${selectionKind === "highlight" ? "highlight" : selectionKind === "underline" ? "underline" : "strike through"} the selected text` : c.name}
          aria-label={c.name}
          disabled={!colorKind}
          style={{ ["--swatch" as string]: cssColor(c.color) }}
          onClick={() => p.onColor(c.color)}
        />
      ))}
      {showWidth && (
        <select aria-label="Line width" title="Line width" value={width} onChange={(e) => p.onWidth(Number(e.target.value))}>
          {widths.map((w) => (
            <option key={w} value={w}>
              {Math.round(w * 100) / 100} pt
            </option>
          ))}
        </select>
      )}
      {canFill && (
        <select
          aria-label="Background transparency"
          title="Background transparency"
          value={Math.round((1 - opacity) * 100)}
          disabled={!fill}
          onChange={(e) => p.onFillOpacity(1 - Number(e.target.value) / 100)}
        >
          {transparencies.map((t) => (
            <option key={t} value={t}>
              {t === 0 ? "Solid" : `${t}% clear`}
            </option>
          ))}
        </select>
      )}
      {showSize && (
        <select aria-label="Text size" value={annot.textSize} onChange={(e) => p.onTextSize(Number(e.target.value))}>
          {FREETEXT_SIZES.map((s) => (
            <option key={s} value={s}>
              {s} pt
            </option>
          ))}
        </select>
      )}
      <span className="spacer" />
      {selected.length === 1 && (first?.kind === "note" || first?.kind === "freetext") && (
        <button type="button" onClick={p.onEditText}>
          Edit text
        </button>
      )}
      <button type="button" onClick={p.onDelete} disabled={selected.length === 0} title="Delete what is selected (⌫)">
        Delete
      </button>
      <button type="button" onClick={p.onUndo} disabled={!annot.canUndo} title="Undo (⌘Z)" aria-label="Undo">
        ↶
      </button>
      <button type="button" onClick={p.onRedo} disabled={!annot.canRedo} title="Redo (⇧⌘Z)" aria-label="Redo">
        ↷
      </button>
    </div>
  );
}
