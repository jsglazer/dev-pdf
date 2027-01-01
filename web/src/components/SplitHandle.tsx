import { useRef } from "react";

interface Props {
  /** The direction it is dragged in: `x` between left and right, `y` between top and bottom. */
  axis: "x" | "y";
  label: string;
  /** The pointer's position on that axis, in client px. */
  onDrag: (at: number) => void;
}

/** A bar between two panels that is dragged to resize them (Update018), with a mouse, a finger or the Pencil. */
export function SplitHandle({ axis, label, onDrag }: Props) {
  const pointer = useRef<number | null>(null);
  const end = () => {
    pointer.current = null;
  };
  return (
    <div
      className={`split-handle ${axis}`}
      role="separator"
      aria-label={label}
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        pointer.current = e.pointerId;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (e.pointerId === pointer.current) onDrag(axis === "x" ? e.clientX : e.clientY);
      }}
      onPointerUp={end}
      onPointerCancel={end}
    />
  );
}
