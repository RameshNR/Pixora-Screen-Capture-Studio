import { cloneElement, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';

interface Layer {
  key: string;
  el: ReactElement;
}

/** How long the previous editor stays in front at least, and in animation frames. */
const HOLD_MS = 250;
const HOLD_FRAMES = 4;

/**
 * Switching images mounts a new editor (keyed by the image). The editor shown before stays in front,
 * exactly as it was, until the new one has been on screen for a moment; then it is removed. On slow
 * machines (Remote Desktop) a freshly mounted editor was first seen laid out small in a corner, with
 * the narrow-window controls, and then jumped to full size: the flicker when switching images.
 *
 * The kept editor gets `frozenProps` (no keys, no callbacks into the page) and lets clicks through to
 * the new one under it.
 */
export function HoldPrevious({ itemKey, children, frozenProps, layerClassName }: {
  itemKey: string;
  children: ReactElement;
  frozenProps: Record<string, unknown>;
  /** Each editor sits in a layer of its own (position / size come from the page's CSS). */
  layerClassName?: string;
}) {
  const [shownKey, setShownKey] = useState(itemKey);
  const [held, setHeld] = useState<Layer | null>(null);
  /** The element last shown for `shownKey` (what is kept when the image changes). */
  const lastEl = useRef(children);
  if (shownKey !== itemKey) {
    // Render-time switch (no frame in between): the previous editor stays mounted, frozen.
    setHeld({ key: shownKey, el: cloneElement(lastEl.current, frozenProps) });
    setShownKey(itemKey);
  }
  useLayoutEffect(() => {
    lastEl.current = children;
  });

  useEffect(() => {
    if (!held) return;
    const start = performance.now();
    let frames = 0;
    let raf = 0;
    const tick = () => {
      frames++;
      if (frames >= HOLD_FRAMES && performance.now() - start >= HOLD_MS) { setHeld(null); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [held]);

  const layers: Array<Layer & { kept: boolean }> = [{ key: itemKey, el: children, kept: false }];
  if (held && held.key !== itemKey) layers.unshift({ ...held, kept: true });
  return (
    <>
      {layers.map((l) => (
        <div
          key={l.key}
          className={layerClassName}
          data-editor-layer={l.kept ? 'kept' : 'current'}
          aria-hidden={l.kept || undefined}
          // The kept editor is drawn over the new one; clicks go through to the new one.
          style={{ zIndex: l.kept ? 2 : 1, pointerEvents: l.kept ? 'none' : undefined }}
        >
          {l.el}
        </div>
      ))}
    </>
  );
}
