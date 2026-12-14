// The file tree's right edge, which the reader drags to widen the tree and read long file names, as Graphite's: ← and →
// move it too (with Shift, further), Home and End to its narrowest and widest, and a double-click or Enter puts it back.
// The width is kept in this browser, as the shortcut legend's hidden state is (PrPage.tsx): it suits a screen, so it is
// no setting to sync. files.css lays the tree out at it (`--files-tree-width`).
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';

/** The tree's width until the reader sets one; files.css falls back to it too. */
const DEFAULT_TREE_WIDTH = 240;
const MIN_TREE_WIDTH = 180;
/** However wide the files view, the tree takes at most this, and at most half of it (files.css too), the diffs the rest. */
const MAX_TREE_WIDTH = 600;
const STORAGE_KEY = 'gg:file-tree-width';

export function TreeResizeHandle({ width, onResize }: { width: number; onResize: (width: number) => void }) {
  const handle = useRef<HTMLDivElement | null>(null);
  // The files view (the grid the handle sits in), followed as the window changes.
  const [filesWidth, setFilesWidth] = useState(Infinity);
  useLayoutEffect(() => {
    const files = handle.current?.parentElement;
    if (!files) return;
    const observer = new ResizeObserver(() => setFilesWidth(files.clientWidth));
    observer.observe(files);
    return () => observer.disconnect();
  }, []);
  const max = Math.min(MAX_TREE_WIDTH, Math.floor(filesWidth / 2));
  // A width kept on a wider screen shows at the widest this one allows, and moves from there.
  const shown = Math.min(width, max);
  const drag = useRef<{ x: number; from: number; to: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  /** Sets the tree's width within its bounds and keeps it for next time. */
  function resize(to: number) {
    const next = Math.round(Math.min(Math.max(to, MIN_TREE_WIDTH), max));
    onResize(next);
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // Storage can be unavailable (blocked site data); the tree then opens at its default width next time.
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const step = event.shiftKey ? 64 : 16;
    const widths: Partial<Record<string, number>> = { ArrowLeft: shown - step, ArrowRight: shown + step, Home: MIN_TREE_WIDTH, End: max, Enter: DEFAULT_TREE_WIDTH };
    const to = widths[event.key];
    if (to === undefined) return;
    // Nor the page's scroll (Home, End) or keybindings.
    event.preventDefault();
    resize(to);
  }

  return (
    <div
      ref={handle}
      className={`files-tree-resize ${dragging ? 'is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize file tree"
      aria-controls="pr-file-tree"
      aria-valuenow={shown}
      aria-valuemin={MIN_TREE_WIDTH}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        // No text selection starts at the edge, and the drag follows the pointer wherever it goes until it is released.
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, from: shown, to: shown };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        drag.current.to = drag.current.from + event.clientX - drag.current.x;
        // Each step goes straight to the layout (files.css reads `--files-tree-width`), not through React: rendering every
        // file's diff again at each move of the pointer would make a long PR's drag stutter. React has it on release.
        const width = Math.round(Math.min(Math.max(drag.current.to, MIN_TREE_WIDTH), max));
        event.currentTarget.parentElement?.style.setProperty('--files-tree-width', `${width}px`);
        event.currentTarget.setAttribute('aria-valuenow', String(width));
      }}
      onLostPointerCapture={() => {
        // Released, or taken by the browser: the width the drag left is kept, if it moved.
        if (drag.current && drag.current.to !== drag.current.from) resize(drag.current.to);
        drag.current = null;
        setDragging(false);
      }}
      onDoubleClick={() => resize(DEFAULT_TREE_WIDTH)}
      onKeyDown={onKeyDown}
    />
  );
}

/** The width the reader last gave the tree in this browser, or the default: anything else stored is ignored. */
export function storedTreeWidth(): number {
  try {
    const stored = Number(localStorage.getItem(STORAGE_KEY));
    return stored >= MIN_TREE_WIDTH && stored <= MAX_TREE_WIDTH ? stored : DEFAULT_TREE_WIDTH;
  } catch {
    return DEFAULT_TREE_WIDTH;
  }
}
