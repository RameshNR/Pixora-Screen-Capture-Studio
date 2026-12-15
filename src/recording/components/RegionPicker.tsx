import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Maximize, MousePointer2, Move, X } from 'lucide-react';
import type { RelativeRect } from '@/shared/types';
import { Button } from '@/shared/components/Button';
import styles from './RegionPicker.module.css';

interface Props {
  /** The <video> showing the shared screen; the region is measured against its picture. */
  video: HTMLVideoElement | null;
  title: string;
  confirmLabel: string;
  onConfirm: (rect: RelativeRect) => void;
  onCancel: () => void;
  /** Zoom: a click (no drag) chooses the point to zoom 2× into. */
  clickToZoom?: boolean;
  /** Recording a custom area of a screen: how to choose it, and "whole screen / window" in one click. */
  intro?: boolean;
}

type Box = { x: number; y: number; w: number; h: number };
/** What a drag does: draw a new area, move it, or pull one of its edges / corners. */
type Mode = 'new' | 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

const CURSORS: Record<Mode, string> = { new: 'crosshair', move: 'move', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' };
/** Smallest area (share of the picture) and how close to an edge (px) counts as grabbing it. */
const MIN = 0.02;
const GRAB = 10;

/** Where the picture actually sits inside a `object-fit: contain` video element. */
function contentBox(video: HTMLVideoElement): Box {
  const r = video.getBoundingClientRect();
  const vw = video.videoWidth || r.width;
  const vh = video.videoHeight || r.height;
  const scale = Math.min(r.width / vw, r.height / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
}

/** What was shared: a whole screen or a window (for the "select all" button's name). */
function sharedKind(video: HTMLVideoElement | null): 'screen' | 'window' | null {
  const track = (video?.srcObject as MediaStream | null)?.getVideoTracks()[0];
  if (!track) return null;
  const surface = (track.getSettings() as MediaTrackSettings & { displaySurface?: string }).displaySurface;
  if (surface === 'monitor' || /^screen:/i.test(track.label)) return 'screen';
  if (surface === 'window' || /^window:/i.test(track.label)) return 'window';
  return null;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/**
 * Lets the user drag a rectangle over a live video preview, then move it or resize it from its
 * edges and corners (arrow keys nudge it; Enter confirms, Esc cancels). For a custom area of a screen
 * the whole screen / window can be chosen in one click.
 */
export function RegionPicker({ video, title, confirmLabel, onConfirm, onCancel, clickToZoom, intro }: Props) {
  const [box, setBox] = useState<Box | null>(() => (video ? contentBox(video) : null));
  const [rect, setRect] = useState<RelativeRect | null>(null);
  const [showIntro, setShowIntro] = useState(Boolean(intro));
  const [hover, setHover] = useState<Mode>('new');
  const drag = useRef<{ mode: Mode; start: { x: number; y: number }; from: RelativeRect | null } | null>(null);
  const kind = sharedKind(video);
  const wholeLabel = kind === 'window' ? 'Whole window' : kind === 'screen' ? 'Whole screen' : 'Select all';

  const update = useCallback(() => {
    if (video) setBox(contentBox(video));
  }, [video]);

  useEffect(() => {
    if (!video) return;
    update();
    // The preview grows when its first picture arrives: follow the element's size too.
    const ro = new ResizeObserver(update);
    ro.observe(video);
    video.addEventListener('loadedmetadata', update);
    video.addEventListener('resize', update);
    window.addEventListener('resize', update);
    return () => {
      ro.disconnect();
      video.removeEventListener('loadedmetadata', update);
      video.removeEventListener('resize', update);
      window.removeEventListener('resize', update);
    };
  }, [video, update]);

  const confirm = useCallback(() => {
    if (rect && rect.width > 0.005 && rect.height > 0.005) onConfirm(rect);
  }, [rect, onConfirm]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
      if (e.key === 'Enter') confirm();
      // Arrow keys nudge the area (Shift: by more).
      if (rect && box && /^Arrow/.test(e.key)) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = (e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0) / box.w;
        const dy = (e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0) / box.h;
        setRect({ ...rect, x: clamp01(Math.min(1 - rect.width, rect.x + dx)), y: clamp01(Math.min(1 - rect.height, rect.y + dy)) });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rect, box, onCancel, confirm]);

  const toRel = (clientX: number, clientY: number) => (box ? { x: clamp01((clientX - box.x) / box.w), y: clamp01((clientY - box.y) / box.h) } : { x: 0, y: 0 });

  /** What a press at this point would do: grab an edge / corner, move the area, or draw a new one. */
  const modeAt = (clientX: number, clientY: number): Mode => {
    if (!rect || !box || clickToZoom) return 'new';
    const l = box.x + rect.x * box.w;
    const t = box.y + rect.y * box.h;
    const r = l + rect.width * box.w;
    const b = t + rect.height * box.h;
    const inX = clientX > l - GRAB && clientX < r + GRAB;
    const inY = clientY > t - GRAB && clientY < b + GRAB;
    if (!inX || !inY) return 'new';
    const n = Math.abs(clientY - t) <= GRAB;
    const s = Math.abs(clientY - b) <= GRAB;
    const w = Math.abs(clientX - l) <= GRAB;
    const e = Math.abs(clientX - r) <= GRAB;
    if (n && w) return 'nw';
    if (n && e) return 'ne';
    if (s && w) return 'sw';
    if (s && e) return 'se';
    if (n) return 'n';
    if (s) return 's';
    if (w) return 'w';
    if (e) return 'e';
    return clientX > l && clientX < r && clientY > t && clientY < b ? 'move' : 'new';
  };

  const apply = (mode: Mode, from: RelativeRect | null, start: { x: number; y: number }, p: { x: number; y: number }): RelativeRect => {
    if (mode === 'new' || !from) {
      return { x: Math.min(p.x, start.x), y: Math.min(p.y, start.y), width: Math.abs(p.x - start.x), height: Math.abs(p.y - start.y) };
    }
    const dx = p.x - start.x;
    const dy = p.y - start.y;
    if (mode === 'move') {
      return { ...from, x: Math.max(0, Math.min(1 - from.width, from.x + dx)), y: Math.max(0, Math.min(1 - from.height, from.y + dy)) };
    }
    let l = from.x;
    let t = from.y;
    let r = from.x + from.width;
    let b = from.y + from.height;
    if (mode.includes('w')) l = Math.max(0, Math.min(r - MIN, l + dx));
    if (mode.includes('e')) r = Math.min(1, Math.max(l + MIN, r + dx));
    if (mode.includes('n')) t = Math.max(0, Math.min(b - MIN, t + dy));
    if (mode.includes('s')) b = Math.min(1, Math.max(t + MIN, b + dy));
    return { x: l, y: t, width: r - l, height: b - t };
  };

  return (
    <div className={styles.layer} role="dialog" aria-label={title}>
      {box && (
        <div
          className={styles.area}
          data-testid="region-area"
          style={{ left: box.x, top: box.y, width: box.w, height: box.h, cursor: CURSORS[drag.current?.mode ?? hover] }}
          onPointerDown={(e) => {
            // No text selection / native drag: Chrome cancelled the second drag (moving the area).
            e.preventDefault();
            setShowIntro(false);
            e.currentTarget.setPointerCapture(e.pointerId);
            const mode = modeAt(e.clientX, e.clientY);
            const start = toRel(e.clientX, e.clientY);
            drag.current = { mode, start, from: rect };
            if (mode === 'new') setRect({ ...start, width: 0, height: 0 });
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) {
              setHover(modeAt(e.clientX, e.clientY));
              return;
            }
            setRect(apply(d.mode, d.from, d.start, toRel(e.clientX, e.clientY)));
          }}
          onPointerCancel={() => { drag.current = null; }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            if (clickToZoom && d && d.mode === 'new' && (!rect || (rect.width <= 0.01 && rect.height <= 0.01))) {
              const w = 0.5;
              const h = 0.5;
              onConfirm({ x: Math.max(0, Math.min(1 - w, d.start.x - w / 2)), y: Math.max(0, Math.min(1 - h, d.start.y - h / 2)), width: w, height: h });
              return;
            }
            // A click without a drag keeps the area there was (no accidental reset).
            setRect((r) => (r && r.width > 0.01 && r.height > 0.01 ? r : d?.from ?? null));
            setHover(modeAt(e.clientX, e.clientY));
          }}
        >
          {rect && rect.width > 0 && (
            <div
              className={styles.sel}
              data-testid="region-selection"
              style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` }}
            >
              {(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const).map((h) => <span key={h} className={`${styles.handle} ${styles[`h_${h}`]}`} />)}
              {video?.videoWidth ? (
                <span className={styles.dims}>
                  {Math.round(rect.width * video.videoWidth)} × {Math.round(rect.height * video.videoHeight)}
                </span>
              ) : null}
            </div>
          )}
        </div>
      )}
      {showIntro && box && (
        <div className={styles.intro} role="note" aria-label="How to choose the area" style={{ left: box.x + box.w / 2, top: box.y + box.h / 2 }}>
          <strong>Choose the part of the screen to record</strong>
          <ol>
            <li><MousePointer2 size={14} aria-hidden /><span>Drag across the preview to mark the area.</span></li>
            <li><Move size={14} aria-hidden /><span>Drag inside it to move it, or drag its edges and corners to resize — no need to start again. Arrow keys nudge it.</span></li>
            <li><Maximize size={14} aria-hidden /><span><em>{wholeLabel}</em> picks everything you shared in one click (you can still adjust it).</span></li>
            <li><Check size={14} aria-hidden /><span>Press <kbd>Enter</kbd> or <em>{confirmLabel}</em> to start; <kbd>Esc</kbd> cancels.</span></li>
          </ol>
          <Button size="sm" variant="secondary" onClick={() => setShowIntro(false)}>Got it</Button>
        </div>
      )}
      <div className={styles.bar}>
        <span className={styles.title}>{title}</span>
        {intro && (
          <Button size="sm" variant="ghost" icon={<Maximize size={15} />} title={`Record the ${kind ?? 'whole picture'} you shared — adjust the area after if you like`}
            onClick={() => { setShowIntro(false); setRect({ x: 0, y: 0, width: 1, height: 1 }); }}>
            {wholeLabel}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<X size={15} />} onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" icon={<Check size={15} />} disabled={!rect || rect.width <= 0.005 || rect.height <= 0.005} onClick={confirm}>
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
