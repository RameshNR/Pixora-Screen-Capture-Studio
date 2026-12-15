import { useEffect, useRef, useState, useMemo } from 'react';
import {ChevronLeft, ChevronRight, ClipboardCopy, Film, Download, EyeOff, Flag, Pause, Play, PlayCircle, Plus, ScanSearch, Scissors, SkipBack, SkipForward, Trash2, X, Clapperboard } from 'lucide-react';
import type { Marker, RelativeRect, VideoRedaction } from '@/shared/types';
import { Button, IconButton } from '@/shared/components/Button';
import { ColorSwatches, RadioGroup, Slider, TextField } from '@/shared/components/FormControls';
import { SensitiveDialog } from '@/shared/components/SensitiveDialog';
import { formatMediaTime } from '@/shared/utils/format';
import { createId } from '@/shared/utils/misc';
import { cutSeconds, fitCut, type CutRange, type JoinClip } from '../services/join-service';
import { chapterRange, chaptersText, chaptersVtt } from '../services/chapters';
import { activeRedactions } from '../services/redaction';
import type { SensitiveMatch } from '@/screenshot/services/sensitive-detect';
import type { TrimRange, VideoPlayerHandle } from './VideoPlayer';
import { RegionPicker } from './RegionPicker';
import styles from './VideoTools.module.css';
import { formatKeys } from '@/shared/utils/keys';

/** "m:ss.mmm" with millisecond precision. */
export function formatPrecise(seconds: number): string {
  const t = Math.max(0, seconds);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
}

/** Parses "1:02.5", "62.5" or "00:01:02.500" into seconds (null when invalid). */
export function parseTime(text: string): number | null {
  const parts = text.trim().split(':').map((p) => p.trim());
  if (!parts.length || parts.some((p) => p === '' || Number.isNaN(Number(p)))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0)) return null;
  return nums.reduce((acc, n) => acc * 60 + n, 0);
}

/* --------------------------------- filmstrip -------------------------------- */
function useFilmstrip(src: string, duration: number, count = 12): string[] {
  const [frames, setFrames] = useState<string[]>([]);
  useEffect(() => {
    if (!duration) return;
    let alive = true;
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    video.src = src;
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext('2d')!;
    const out: string[] = [];
    const grab = async () => {
      await new Promise<void>((r) => (video.readyState >= 1 ? r() : video.addEventListener('loadedmetadata', () => r(), { once: true })));
      for (let i = 0; i < count && alive; i++) {
        const t = ((i + 0.5) / count) * duration;
        await new Promise<void>((r) => {
          const done = () => r();
          video.addEventListener('seeked', done, { once: true });
          setTimeout(done, 1500);
          video.currentTime = t;
        });
        const scale = Math.min(canvas.width / (video.videoWidth || 160), canvas.height / (video.videoHeight || 90));
        const w = (video.videoWidth || 160) * scale;
        const h = (video.videoHeight || 90) * scale;
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(video, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
        out.push(canvas.toDataURL('image/jpeg', 0.6));
        if (alive) setFrames([...out]);
      }
    };
    void grab().catch(() => undefined);
    return () => {
      alive = false;
      video.removeAttribute('src');
      video.load();
    };
  }, [src, duration, count]);
  return frames;
}

/** Filmstrip of one part of the timeline (none for a part that has no video yet). */
function SegmentFrames({ src, duration, count }: { src?: string; duration: number; count: number }) {
  const frames = useFilmstrip(src ?? '', src ? duration : 0, count);
  return (
    <div className={styles.frames} style={{ gridTemplateColumns: `repeat(${count}, 1fr)` }}>
      {Array.from({ length: count }, (_, i) => (frames[i] ? <img key={i} src={frames[i]} alt="" draggable={false} /> : <span key={i} className={styles.framePh} />))}
    </div>
  );
}

/* -------------------------------- trim editor ------------------------------- */
interface TrimProps {
  src: string;
  duration: number;
  trim: TrimRange | null;
  onTrim: (range: TrimRange | null) => void;
  time: number;
  playing: boolean;
  player: React.RefObject<VideoPlayerHandle | null>;
  markers: Marker[];
  onExport: () => void;
  /** Annotation tracks under the ruler (Advanced Video Editor). */
  tracks?: React.ReactNode;
  /** Parts cut out in Cut & join: shown struck through on the strip. */
  cuts?: CutRange[];
  /** Set: parts can be cut by dragging across the strip, and removed from it. */
  onCutsChange?: (cuts: CutRange[]) => void;
  /** Videos joined before / after the recording (Cut & join): shown in order under the timeline. */
  joins?: Array<Pick<JoinClip, 'id' | 'name' | 'durationSec' | 'position'> & { url?: string }>;
  /** Opens Cut & join (clicking a joined video on the timeline). */
  onJoinsClick?: () => void;
}

/** Visual trimming: filmstrip timeline, draggable start / end, precise times, preview and export. */
export function TrimEditor({ src, duration, trim, onTrim, time, playing, player, markers, onExport, tracks, cuts = [], onCutsChange, joins = [], onJoinsClick }: TrimProps) {
  /** Cut mode: dragging across the strip marks a part to cut out (instead of moving the playhead). */
  const [cutMode, setCutMode] = useState(false);
  const [draft, setDraft] = useState<{ a: number; b: number } | null>(null);
  const [draftSeg, setDraftSeg] = useState<string | undefined>(undefined);
  /** Playhead inside a joined video (set by clicking it on the timeline). */
  const [joinHead, setJoinHead] = useState<{ clipId: string; t: number } | null>(null);
  useEffect(() => { if (playing) setJoinHead(null); }, [playing]);
  const cutsRef = useRef(cuts);
  cutsRef.current = cuts;
  useEffect(() => {
    if (!cutMode) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setCutMode(false); setDraft(null); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cutMode]);
  const stripRef = useRef<HTMLDivElement>(null);
  const range = trim ?? { start: 0, end: duration };
  // The strip shows the whole exported video: joined videos before, this recording, joined videos after.
  const segments = useMemo(() => {
    const list: Array<{ id: string; clipId?: string; name: string; src?: string; offset: number; dur: number }> = [];
    let at = 0;
    const add = (j: { id: string; name: string; durationSec: number; url?: string }, clipId?: string) => {
      list.push({ id: j.id, clipId, name: j.name, src: j.url, offset: at, dur: Math.max(0.1, j.durationSec) });
      at += Math.max(0.1, j.durationSec);
    };
    joins.filter((j) => j.position === 'before').forEach((j) => add(j, j.id));
    add({ id: 'main', name: 'This recording', durationSec: duration, url: src });
    joins.filter((j) => j.position === 'after').forEach((j) => add(j, j.id));
    return list;
  }, [joins, duration, src]);
  const total = segments.reduce((sum, g) => sum + g.dur, 0) || duration;
  const mainSeg = segments.find((g) => !g.clipId)!;
  const segOf = (clipId?: string) => segments.find((g) => g.clipId === clipId) ?? mainSeg;
  const gpct = (g: number) => `${total ? (g / total) * 100 : 0}%`;
  /** Position of a time in this recording. */
  const pct = (t: number) => gpct(mainSeg.offset + t);
  /** Position of a time in a part (the recording or a joined video). */
  const cpct = (clipId: string | undefined, t: number) => gpct(segOf(clipId).offset + t);
  const posToGlobal = (clientX: number) => {
    const r = stripRef.current?.getBoundingClientRect();
    if (!r || !total) return 0;
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * total;
  };
  /** Time in this recording under the pointer (clamped to it). */
  const posToTime = (clientX: number) => Math.max(0, Math.min(duration, posToGlobal(clientX) - mainSeg.offset));
  const lengthOf = (clipId?: string) => (clipId ? segOf(clipId).dur : duration);
  const MIN = 0.1;
  const setStart = (t: number) => onTrim({ start: Math.max(0, Math.min(t, range.end - MIN)), end: range.end });
  const setEnd = (t: number) => onTrim({ start: range.start, end: Math.min(duration, Math.max(t, range.start + MIN)) });

  const drag = (kind: 'start' | 'end' | 'seek') => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (kind === 'seek' && cutMode && onCutsChange) {
      const seg = segments.find((g) => { const x = posToGlobal(e.clientX); return x >= g.offset && x <= g.offset + g.dur; }) ?? mainSeg;
      const local = (x: number) => Math.max(0, Math.min(seg.dur, posToGlobal(x) - seg.offset));
      const a = local(e.clientX);
      let b = a;
      setDraftSeg(seg.clipId);
      setDraft({ a, b });
      const move = (ev: PointerEvent) => { b = local(ev.clientX); setDraft({ a, b }); if (!seg.clipId) player.current?.seek(b); };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        setDraft(null);
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        if (end - start < MIN) return;
        if (end - start >= seg.dur - MIN) return;
        const fitted = fitCut(cutsRef.current, { id: createId('c_'), start, end, ...(seg.clipId ? { clipId: seg.clipId } : {}) } as CutRange, seg.dur, { start: a, end: a });
        if (!fitted) return;
        onCutsChange([...cutsRef.current, fitted]);
        setCutMode(false);
        if (!seg.clipId) player.current?.seek(Math.max(0, start - 1));
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      return;
    }
    const apply = (x: number) => {
      const t = posToTime(x);
      if (kind === 'start') { setStart(t); player.current?.seek(t); }
      else if (kind === 'end') { setEnd(t); player.current?.seek(t); }
      else {
        // In a joined video the playhead stays there (the player plays only the recording).
        const gx = posToGlobal(x);
        const seg = segments.find((g) => g.clipId && gx >= g.offset && gx <= g.offset + g.dur);
        if (seg) { setJoinHead({ clipId: seg.clipId!, t: gx - seg.offset }); player.current?.pause?.(); }
        else { setJoinHead(null); player.current?.seek(t); }
      }
    };
    apply(e.clientX);
    const move = (ev: PointerEvent) => apply(ev.clientX);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** Drags one edge of a cut on the strip (the video follows, to see where it lands). */
  const dragCutEdge = (cut: CutRange, edge: 'start' | 'end') => (e: React.PointerEvent) => {
    if (!onCutsChange) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    let current = cut;
    const seg = segOf(cut.clipId);
    const apply = (x: number) => {
      const t = posToGlobal(x) - seg.offset;
      const next = edge === 'start'
        ? { ...current, start: Math.max(0, Math.min(t, current.end - MIN)) }
        : { ...current, end: Math.min(seg.dur, Math.max(t, current.start + MIN)) };
      const fitted = fitCut(cutsRef.current, next, seg.dur, cut);
      if (!fitted) return;
      onCutsChange(cutsRef.current.map((c) => (c.id === current.id ? fitted : c)));
      current = fitted;
      if (!cut.clipId) player.current?.seek(edge === 'start' ? next.start : next.end);
    };
    const move = (ev: PointerEvent) => apply(ev.clientX);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  /** The cut the playhead is in, if any (the Cut here button is hidden there). */
  const headClip = joinHead && segments.some((g) => g.clipId === joinHead.clipId) ? joinHead.clipId : undefined;
  const headT = headClip ? joinHead!.t : time;
  const headPct = cpct(headClip, headT);
  const inCut = cuts.some((c) => c.clipId === headClip && headT >= c.start && headT < c.end);
  const cutHere = () => {
    if (!onCutsChange || inCut) return;
    const len = lengthOf(headClip);
    const next = cuts.filter((c) => c.clipId === headClip && c.start > headT).sort((a, b) => a.start - b.start)[0];
    const end = Math.min(len, headT + 2, next ? next.start : Infinity);
    if (end - headT < MIN) return;
    const fitted = fitCut(cuts, { id: createId('c_'), start: headT, end, ...(headClip ? { clipId: headClip } : {}) } as CutRange, len);
    if (fitted) onCutsChange([...cuts, fitted]);
  };
  /** Trim of a joined video: kept as a cut from its start / to its end. */
  const trimOf = (clipId: string) => {
    const len = lengthOf(clipId);
    return { start: cuts.find((c) => c.id === `trimS:${clipId}`)?.end ?? 0, end: cuts.find((c) => c.id === `trimE:${clipId}`)?.start ?? len };
  };
  const setJoinTrim = (clipId: string, edge: 'start' | 'end', t: number) => {
    if (!onCutsChange) return;
    const len = lengthOf(clipId);
    const cur = trimOf(clipId);
    const v = edge === 'start' ? Math.max(0, Math.min(t, cur.end - MIN)) : Math.min(len, Math.max(t, cur.start + MIN));
    const id = edge === 'start' ? `trimS:${clipId}` : `trimE:${clipId}`;
    const rest = cutsRef.current.filter((c) => c.id !== id);
    const empty = edge === 'start' ? v < 0.05 : v > len - 0.05;
    const old = cutsRef.current.find((c) => c.id === id);
    const want: CutRange = edge === 'start' ? { id, clipId, start: 0, end: v } : { id, clipId, start: v, end: len };
    const fitted = empty ? null : fitCut(cutsRef.current, want, len, old ?? { start: edge === 'start' ? 0 : len - 1e-3, end: edge === 'start' ? 1e-3 : len });
    if (!empty && !fitted) return;
    onCutsChange(empty ? rest : [...rest, fitted!]);
    setJoinHead({ clipId, t: v });
  };
  const dragJoinTrim = (clipId: string, edge: 'start' | 'end') => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const seg = segOf(clipId);
    const apply = (x: number) => setJoinTrim(clipId, edge, posToGlobal(x) - seg.offset);
    const move = (ev: PointerEvent) => apply(ev.clientX);
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <section className={styles.trim} aria-label="Trim">
      <h2 className={styles.trimTitle}><Film size={16} /> Timeline
        {joins.length > 0 && <span className={styles.trimTotal}>Total {formatPrecise(total - cutSeconds(cuts.filter((c) => !c.clipId), 0, duration) - joins.reduce((sum, j) => sum + cutSeconds(cuts.filter((c) => c.clipId === j.id), 0, j.durationSec), 0))} · {joins.length + 1} parts</span>}
      </h2>
      <div className={styles.videoTrack}>
      <span className={styles.trackTag}><Film size={14} /> Video</span>
      <div className={styles.stripWrap}>
      <div className={styles.ruler} aria-hidden>
        {rulerDots(total).map((d) => (d.label
          ? <span key={d.t} className={styles.rulerTick} style={{ left: gpct(d.t) }}>{formatTick(d.t)}</span>
          : <i key={d.t} className={styles.rulerDot} style={{ left: gpct(d.t) }} />))}
        <b className={styles.headTime} style={{ left: `clamp(34px, ${headPct}, calc(100% - 34px))` }}>{formatPrecise(segOf(headClip).offset + headT).replace(/^0:/, '')}</b>
      </div>
      <span className={styles.handleLabel} style={{ left: `clamp(30px, ${pct(range.start)}, calc(100% - 30px))` }}>{formatPrecise(range.start)}</span>
      <span className={styles.handleLabel} style={{ left: `clamp(30px, ${pct(range.end)}, calc(100% - 30px))`, opacity: Math.abs(range.end - range.start) < duration * 0.12 ? 0 : 1 }}>{formatPrecise(range.end)}</span>
      {onCutsChange && !cutMode && !inCut && duration > 0 && (
        <button type="button" className={styles.cutHere} style={{ left: `clamp(40px, ${headPct}, calc(100% - 40px))` }} onClick={cutHere}
          title="Cut 2 seconds from the playhead; drag the red block's edges to adjust">
          <Scissors size={11} /> Cut here
        </button>
      )}
      <div className={`${styles.strip} ${cutMode ? styles.stripCutting : ''}`} ref={stripRef} onPointerDown={drag('seek')} role="slider" aria-label="Timeline" aria-valuemin={0} aria-valuemax={Math.round(total)} aria-valuenow={Math.round(time)} tabIndex={0}>
        {segments.map((g) => (
          <div key={g.id} className={`${styles.segment} ${g.clipId ? styles.segmentJoin : ''}`} style={{ left: `calc(${gpct(g.offset)} + ${g.offset ? 3 : 0}px)`, width: `calc(${gpct(g.dur)} - ${g.offset ? 3 : 0}px - ${g.offset + g.dur < total - 1e-6 ? 3 : 0}px)` }}>
            <SegmentFrames src={g.src} duration={g.dur} count={Math.max(1, Math.round((12 * g.dur) / total))} />
            <em className={styles.segmentLen}>{formatTick(Math.round(g.dur * 10) / 10)}</em>
            {g.clipId && <span className={styles.segmentName} title={g.name} onPointerDown={(e) => e.stopPropagation()} onClick={onJoinsClick}><Clapperboard size={11} /> {g.name}</span>}
          </div>
        ))}
        <div className={styles.dim} style={{ left: pct(0), width: `calc(${pct(range.start)} - ${pct(0)})` }} />
        <div className={styles.dim} style={{ left: pct(range.end), width: `calc(${pct(duration)} - ${pct(range.end)})` }} />
        <div className={styles.sel} style={{ left: pct(range.start), width: `calc(${pct(range.end)} - ${pct(range.start)})` }} />
        {cuts.filter((c) => !c.id.startsWith('trim')).map((c, i) => (
          <div key={c.id ?? i} className={styles.cut} style={{ left: cpct(c.clipId, c.start), width: `calc(${cpct(c.clipId, c.end)} - ${cpct(c.clipId, c.start)})` }} title={`Cut out: ${formatPrecise(c.start)} – ${formatPrecise(c.end)}`}>
            {onCutsChange && (
              <>
                <span className={`${styles.cutEdge} ${styles.cutEdgeStart}`} role="slider" aria-label="Cut start" aria-valuenow={Math.round(c.start * 10) / 10} tabIndex={0} title="Drag to change where the cut starts"
                  onPointerDown={dragCutEdge(c, 'start')}
                  onKeyDown={(e) => { const d = e.key === 'ArrowLeft' ? -0.1 : e.key === 'ArrowRight' ? 0.1 : 0; if (d) { const f = fitCut(cuts, { ...c, start: Math.max(0, Math.min(c.start + d, c.end - MIN)) }, lengthOf(c.clipId), c); if (f) onCutsChange(cuts.map((x) => (x.id === c.id ? f : x))); } }} />
                <span className={`${styles.cutEdge} ${styles.cutEdgeEnd}`} role="slider" aria-label="Cut end" aria-valuenow={Math.round(c.end * 10) / 10} tabIndex={0} title="Drag to change where the cut ends"
                  onPointerDown={dragCutEdge(c, 'end')}
                  onKeyDown={(e) => { const d = e.key === 'ArrowLeft' ? -0.1 : e.key === 'ArrowRight' ? 0.1 : 0; if (d) { const f = fitCut(cuts, { ...c, end: Math.min(lengthOf(c.clipId), Math.max(c.end + d, c.start + MIN)) }, lengthOf(c.clipId), c); if (f) onCutsChange(cuts.map((x) => (x.id === c.id ? f : x))); } }} />
              </>
            )}
            {onCutsChange ? (
              <button type="button" className={styles.cutRemove} aria-label={`Undo the cut ${formatPrecise(c.start)} – ${formatPrecise(c.end)}`} title="Undo this cut"
                onPointerDown={(e) => e.stopPropagation()} onClick={() => onCutsChange(cuts.filter((x) => x !== c))}>
                <X size={11} />
              </button>
            ) : <Scissors size={12} aria-hidden />}
          </div>
        ))}
        {draft && (
          <div className={`${styles.cut} ${styles.cutDraft}`} style={{ left: cpct(draftSeg, Math.min(draft.a, draft.b)), width: `calc(${cpct(draftSeg, Math.max(draft.a, draft.b))} - ${cpct(draftSeg, Math.min(draft.a, draft.b))})` }}>
            <span className={styles.cutDraftLabel}>{formatPrecise(Math.abs(draft.b - draft.a))}</span>
          </div>
        )}
        {markers.map((m) => <span key={m.id} className={styles.mark} style={{ left: pct(m.timeMs / 1000) }} title={m.name} />)}
        <div className={styles.handle} style={{ left: pct(range.start) }} onPointerDown={drag('start')} role="slider" aria-label="Trim start" aria-valuenow={Math.round(range.start * 10) / 10} tabIndex={0}
          onKeyDown={(e) => { if (e.key === 'ArrowLeft') setStart(range.start - 0.1); if (e.key === 'ArrowRight') setStart(range.start + 0.1); }} />
        <div className={`${styles.handle} ${styles.handleEnd}`} style={{ left: pct(range.end) }} onPointerDown={drag('end')} role="slider" aria-label="Trim end" aria-valuenow={Math.round(range.end * 10) / 10} tabIndex={0}
          onKeyDown={(e) => { if (e.key === 'ArrowLeft') setEnd(range.end - 0.1); if (e.key === 'ArrowRight') setEnd(range.end + 0.1); }} />
        <div className={styles.head} style={{ left: headPct }} />
        {segments.filter((g) => g.clipId && onCutsChange).map((g) => {
          const tr = trimOf(g.clipId!);
          return (
            <span key={`t${g.id}`}>
              <div className={styles.dim} style={{ left: cpct(g.clipId, 0), width: `calc(${cpct(g.clipId, tr.start)} - ${cpct(g.clipId, 0)})` }} />
              <div className={styles.dim} style={{ left: cpct(g.clipId, tr.end), width: `calc(${cpct(g.clipId, g.dur)} - ${cpct(g.clipId, tr.end)})` }} />
              <div className={`${styles.handle} ${styles.handleJoin}`} style={{ left: cpct(g.clipId, tr.start) }} onPointerDown={dragJoinTrim(g.clipId!, 'start')} role="slider" aria-label={`Trim start of ${g.name}`} tabIndex={0}
                title={`Drag to trim the start of ${g.name}`}
                onKeyDown={(e) => { if (e.key === 'ArrowLeft') setJoinTrim(g.clipId!, 'start', tr.start - 0.1); if (e.key === 'ArrowRight') setJoinTrim(g.clipId!, 'start', tr.start + 0.1); }} />
              <div className={`${styles.handle} ${styles.handleEnd} ${styles.handleJoin}`} style={{ left: cpct(g.clipId, tr.end) }} onPointerDown={dragJoinTrim(g.clipId!, 'end')} role="slider" aria-label={`Trim end of ${g.name}`} tabIndex={0}
                title={`Drag to trim the end of ${g.name}`}
                onKeyDown={(e) => { if (e.key === 'ArrowLeft') setJoinTrim(g.clipId!, 'end', tr.end - 0.1); if (e.key === 'ArrowRight') setJoinTrim(g.clipId!, 'end', tr.end + 0.1); }} />
            </span>
          );
        })}
      </div>
      </div>
      </div>
      {tracks}

      {/* Groups that wrap as a whole on narrow screens (never splitting the play buttons). */}
      <div className={styles.trimRow}>
        <div className={styles.trimGroup}>
          <span className={styles.trimLabel}><Scissors size={15} /> Trim range</span>
          <TimeField label="Start" value={range.start} onChange={setStart} onNow={() => setStart(time)} />
          <TimeField label="End" value={range.end} onChange={setEnd} onNow={() => setEnd(time)} />
          <div className={styles.selected} aria-label="Selected duration">
            <span>Selected</span>
            <strong>{formatPrecise(range.end - range.start)}</strong>
          </div>
        </div>
        <div className={styles.trimGroup}>
          <div className={styles.trimTransport} role="group" aria-label="Playback">
            <IconButton label="Back 1 s" icon={<SkipBack size={16} />} onClick={() => player.current?.seek(time - 1)} />
            <IconButton label={playing ? 'Pause' : 'Play'} icon={playing ? <Pause size={16} /> : <Play size={16} />} onClick={() => player.current?.toggle()} />
            <IconButton label="Forward 1 s" icon={<SkipForward size={16} />} onClick={() => player.current?.seek(time + 1)} />
          </div>
          {onCutsChange && (
            <IconButton label={cutMode ? 'Stop cutting (Esc)' : 'Cut out a part: drag across the timeline'} icon={<Scissors size={16} />} active={cutMode}
              onClick={() => { setCutMode((on) => !on); setDraft(null); }} />
          )}
          <Button size="sm" icon={<PlayCircle size={15} />} disabled={!trim} onClick={() => player.current?.previewRange()}>
            Preview selection
          </Button>
          <Button size="sm" variant="ghost" disabled={!trim} onClick={() => onTrim(null)}>
            Reset
          </Button>
          <Button size="sm" variant="primary" icon={<Scissors size={15} />} disabled={!trim} onClick={onExport}>
            Export trimmed
          </Button>
        </div>
      </div>
      {cutMode && <p className={`${styles.hint} ${styles.cutHint}`} role="status"><Scissors size={13} /> Drag across the timeline over the part to cut out. Esc to stop.</p>}
      <p className={styles.hint}>Drag the yellow handles at both ends of the timeline (or type exact times) to choose the part to keep. The original recording is never changed; turn on “Frame-accurate cut” when exporting for cuts between key frames.</p>
    </section>
  );
}

/** Ruler ticks: a round step giving about ten labels across the timeline. */
/** Ruler marks: labelled ticks with small dots between them. */
function rulerDots(duration: number): Array<{ t: number; label: boolean }> {
  const ticks = rulerTicks(duration);
  if (ticks.length < 2) return ticks.map((t) => ({ t, label: true }));
  const step = ticks[1]! - ticks[0]!;
  const out: Array<{ t: number; label: boolean }> = [];
  for (const t of ticks) {
    out.push({ t, label: true });
    for (let k = 1; k < 4; k++) if (t + (step * k) / 4 < duration) out.push({ t: t + (step * k) / 4, label: false });
  }
  return out;
}

export function rulerTicks(duration: number): number[] {
  if (!(duration > 0)) return [];
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find((s) => duration / s <= 12) ?? 3600;
  const out: number[] = [];
  for (let t = 0; t <= duration + 1e-6; t += step) out.push(Math.round(t * 1000) / 1000);
  return out;
}

function formatTick(t: number): string {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${(Number.isInteger(s) ? String(s) : s.toFixed(1)).padStart(2, '0')}`;
}

function TimeField({ label, value, onChange, onNow }: { label: string; value: number; onChange: (t: number) => void; onNow: () => void }) {
  const [text, setText] = useState(formatPrecise(value));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(formatPrecise(value));
  }, [value, editing]);
  const commit = () => {
    const t = parseTime(text);
    if (t !== null) onChange(t);
    setEditing(false);
  };
  return (
    <div className={styles.timeField}>
      <span>{label}</span>
      <IconButton size="sm" label={`${label} −0.1 s`} icon={<ChevronLeft size={14} />} onClick={() => onChange(value - 0.1)} />
      <input
        className={styles.timeInput}
        value={editing ? text : formatPrecise(value)}
        aria-label={`${label} time`}
        onFocus={() => setEditing(true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <IconButton size="sm" label={`${label} +0.1 s`} icon={<ChevronRight size={14} />} onClick={() => onChange(value + 0.1)} />
      <Button size="sm" variant="ghost" onClick={onNow}>
        Set to playhead
      </Button>
    </div>
  );
}

/* ---------------------------------- chapters --------------------------------- */
interface ChaptersProps {
  markers: Marker[];
  onChange: (markers: Marker[]) => void;
  time: number;
  duration: number;
  onSeek: (t: number) => void;
  onExportRange: (range: TrimRange) => void;
  fileBase: string;
  onDownload: (blob: Blob, name: string) => void;
  onCopied: () => void;
}

export function ChaptersPanel({ markers, onChange, time, duration, onSeek, onExportRange, fileBase, onDownload, onCopied }: ChaptersProps) {
  const sorted = [...markers].sort((a, b) => a.timeMs - b.timeMs);
  const currentIdx = sorted.reduce((acc, m, i) => (m.timeMs / 1000 <= time + 0.05 ? i : acc), -1);
  const update = (id: string, patch: Partial<Marker>) => onChange(markers.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  const add = () => onChange([...markers, { id: createId('m_'), timeMs: Math.round(time * 1000), name: `Chapter ${markers.length + 1}` }]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea')) return;
      if (e.key.toLowerCase() === 'm' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); add(); }
      if (e.key === 'PageDown' || (e.shiftKey && e.key === 'ArrowRight')) { const n = sorted[currentIdx + 1]; if (n) { e.preventDefault(); onSeek(n.timeMs / 1000); } }
      if (e.key === 'PageUp' || (e.shiftKey && e.key === 'ArrowLeft')) { const p = sorted[Math.max(0, currentIdx - (time - (sorted[currentIdx]?.timeMs ?? 0) / 1000 > 1 ? 0 : 1))]; if (p) { e.preventDefault(); onSeek(p.timeMs / 1000); } }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className={styles.panel}>
      <div className={styles.panelHead}>
        <Button size="sm" icon={<Plus size={15} />} onClick={add}>
          Add at {formatMediaTime(time)}
        </Button>
        <IconButton size="sm" label="Previous chapter (Page Up)" icon={<ChevronLeft size={16} />} disabled={currentIdx <= 0 && !(sorted[0] && time > sorted[0].timeMs / 1000 + 1)} onClick={() => { const p = sorted[Math.max(0, currentIdx - 1)]; if (p) onSeek(p.timeMs / 1000); }} />
        <IconButton size="sm" label="Next chapter (Page Down)" icon={<ChevronRight size={16} />} disabled={currentIdx >= sorted.length - 1} onClick={() => { const n = sorted[currentIdx + 1]; if (n) onSeek(n.timeMs / 1000); }} />
      </div>
      {sorted.length === 0 ? (
        <p className={styles.hint}>{formatKeys('No chapters yet. Add markers while recording (M in the control bar, Alt+Shift+M in the page) or here with M. They appear on the timeline.')}</p>
      ) : (
        <ol className={styles.chapters} aria-label="Chapters">
          {sorted.map((m, i) => (
            <li key={m.id} className={i === currentIdx ? styles.chapterOn : undefined}>
              <button type="button" className={styles.chapterTime} onClick={() => onSeek(m.timeMs / 1000)} aria-label={`Go to ${m.name}`}>
                <Flag size={12} /> {formatMediaTime(m.timeMs / 1000)}
              </button>
              <TextField value={m.name} aria-label="Chapter name" onChange={(e) => update(m.id, { name: e.target.value })} />
              <textarea className={styles.desc} value={m.description ?? ''} placeholder="Description (optional)" aria-label="Chapter description" rows={1} onChange={(e) => update(m.id, { description: e.target.value })} />
              <div className={styles.chapterActions}>
                <Button size="sm" variant="ghost" onClick={() => update(m.id, { timeMs: Math.round(time * 1000) })}>Move to playhead</Button>
                <Button size="sm" variant="ghost" icon={<Scissors size={13} />} onClick={() => onExportRange(chapterRange(markers, m, duration))}>Export chapter</Button>
                <IconButton size="sm" tone="danger" label="Delete chapter" icon={<Trash2 size={14} />} onClick={() => onChange(markers.filter((x) => x.id !== m.id))} />
              </div>
            </li>
          ))}
        </ol>
      )}
      {sorted.length > 0 && (
        <div className={styles.panelFoot}>
          <Button size="sm" icon={<Download size={14} />} onClick={() => onDownload(new Blob([chaptersVtt(sorted, duration)], { type: 'text/vtt' }), `${fileBase} chapters.vtt`)}>
            Chapters (.vtt)
          </Button>
          <Button size="sm" icon={<ClipboardCopy size={14} />} onClick={() => void navigator.clipboard.writeText(chaptersText(sorted)).then(onCopied)}>
            Copy chapter list
          </Button>
        </div>
      )}
      <p className={styles.hint}>Exports keep chapters in the file description (MP4 / WebM metadata, “00:00 Title” format). The .vtt file works with most web players.</p>
    </div>
  );
}

/* ---------------------------------- privacy --------------------------------- */
interface PrivacyProps {
  regions: VideoRedaction[];
  onChange: (regions: VideoRedaction[]) => void;
  time: number;
  duration: number;
  player: React.RefObject<VideoPlayerHandle | null>;
}

export function PrivacyPanel({ regions, onChange, time, duration, player }: PrivacyProps) {
  const [picking, setPicking] = useState(false);
  const [scan, setScan] = useState<{ open: boolean; matches: SensitiveMatch[] | null; progress: number; error: string | null; size: { w: number; h: number }; hidden?: number }>({ open: false, matches: null, progress: 0, error: null, size: { w: 1, h: 1 } });
  const update = (id: string, patch: Partial<VideoRedaction>) => onChange(regions.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const add = (rect: RelativeRect, kind: VideoRedaction['kind'] = 'blur') =>
    ({ id: createId('r_'), rect, kind, strength: kind === 'pixelate' ? 0.03 : 0.02, color: '#000000', start: null, end: null } satisfies VideoRedaction);

  async function findText() {
    const v = player.current?.element();
    if (!v || !v.videoWidth || v.readyState < 2) {
      setScan({ open: true, matches: null, progress: 0, error: 'The video frame is not ready yet. Play or seek the video a moment, then try again.', size: { w: 1, h: 1 } });
      return;
    }
    player.current?.pause();
    const canvas = new OffscreenCanvas(v.videoWidth, v.videoHeight);
    canvas.getContext('2d')!.drawImage(v, 0, 0);
    setScan({ open: true, matches: null, progress: 0, error: null, size: { w: v.videoWidth, h: v.videoHeight } });
    try {
      const { detectSensitive, excludeHidden } = await import('@/screenshot/services/sensitive-detect');
      const found = await detectSensitive(await canvas.convertToBlob({ type: 'image/png' }), (p) => setScan((s) => ({ ...s, progress: p })));
      // Regions active at this time already hide their text: do not list it again.
      const t = v.currentTime;
      const W = v.videoWidth;
      const H = v.videoHeight;
      const covers = regions
        .filter((r) => (r.start === null || r.start <= t + 0.05) && (r.end === null || t <= r.end + 0.05))
        .map((r) => ({ x: r.rect.x * W, y: r.rect.y * H, w: r.rect.width * W, h: r.rect.height * H }));
      const { visible, hidden } = excludeHidden(found, covers);
      setScan((s) => ({ ...s, matches: visible, hidden }));
    } catch (err) {
      setScan((s) => ({ ...s, error: err instanceof Error ? err.message : 'Text could not be read.' }));
    }
  }

  return (
    <div className={styles.panel}>
      <div className={styles.panelHead}>
        <Button size="sm" icon={<Plus size={15} />} onClick={() => { player.current?.pause(); setPicking(true); }}>
          Add region
        </Button>
        <Button size="sm" icon={<ScanSearch size={15} />} onClick={() => void findText()}>
          Find sensitive text in this frame
        </Button>
      </div>
      {regions.length === 0 ? (
        <p className={styles.hint}>Hide passwords, email addresses, account numbers and other private details. Draw a region over the video; it is blurred, pixelated or masked in exports. Everything stays on this device.</p>
      ) : (
        <ol className={styles.chapters} aria-label="Privacy regions">
          {regions.map((r, i) => {
            const active = activeRedactions([r], time).length > 0;
            return (
              <li key={r.id} className={active ? styles.chapterOn : undefined}>
                <div className={styles.regionHead}>
                  <EyeOff size={14} /> Region {i + 1}
                  <IconButton size="sm" tone="danger" label={`Remove region ${i + 1}`} icon={<Trash2 size={14} />} onClick={() => onChange(regions.filter((x) => x.id !== r.id))} />
                </div>
                <RadioGroup label={`Region ${i + 1} style`} size="sm" value={r.kind} onChange={(kind) => update(r.id, { kind })} options={[{ value: 'blur', label: 'Blur' }, { value: 'pixelate', label: 'Pixelate' }, { value: 'mask', label: 'Mask' }]} />
                {r.kind === 'mask' ? (
                  <ColorSwatches label={`Region ${i + 1} colour`} alpha={false} colors={['#000000', '#FFFFFF', '#202938', '#E05252', '#4F8DF7']} value={r.color} onChange={(color) => update(r.id, { color })} />
                ) : (
                  <Slider label={r.kind === 'blur' ? 'Blur strength' : 'Pixel size'} min={0.005} max={0.08} step={0.005} value={r.strength} format={(v) => `${Math.round(v * 1000) / 10}%`} onChange={(strength) => update(r.id, { strength })} />
                )}
                <RadioGroup
                  label={`Region ${i + 1} timing`}
                  size="sm"
                  value={r.start === null && r.end === null ? 'all' : 'range'}
                  onChange={(v) => update(r.id, v === 'all' ? { start: null, end: null } : { start: time, end: Math.min(duration, time + 5) })}
                  options={[{ value: 'all', label: 'Whole video' }, { value: 'range', label: 'Part of it' }]}
                />
                {(r.start !== null || r.end !== null) && (
                  <div className={styles.rangeRow}>
                    <span>{formatPrecise(r.start ?? 0)} → {formatPrecise(r.end ?? duration)}</span>
                    <Button size="sm" variant="ghost" onClick={() => update(r.id, { start: Math.min(time, r.end ?? duration) })}>Start here</Button>
                    <Button size="sm" variant="ghost" onClick={() => update(r.id, { end: Math.max(time, r.start ?? 0) })}>End here</Button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <p className={styles.hint}>Exports burn these regions into the video (re-encoded). The original recording is not changed.</p>
      {picking && (
        <RegionPicker
          video={player.current?.element() ?? null}
          title="Drag over the private area"
          confirmLabel="Hide this area"
          onCancel={() => setPicking(false)}
          onConfirm={(rect) => {
            onChange([...regions, add(rect)]);
            setPicking(false);
          }}
        />
      )}
      <SensitiveDialog
        open={scan.open}
        matches={scan.matches}
        progress={scan.progress}
        error={scan.error}
        alreadyHidden={scan.hidden}
        onClose={() => setScan((s) => ({ ...s, open: false }))}
        onApply={(selected, kind) => {
          const pad = 4;
          const { w, h } = scan.size;
          onChange([
            ...regions,
            ...selected.map((m) => add({ x: Math.max(0, (m.box.x - pad) / w), y: Math.max(0, (m.box.y - pad) / h), width: Math.min(1, (m.box.w + pad * 2) / w), height: Math.min(1, (m.box.h + pad * 2) / h) }, kind)),
          ]);
          setScan((s) => ({ ...s, open: false }));
        }}
      />
    </div>
  );
}

/** Live preview of privacy regions over the player (blur / pixelate approximated with CSS). */
export function RedactionPreview({ regions, time }: { regions: VideoRedaction[]; time: number }) {
  return (
    <>
      {activeRedactions(regions, time).map((r) => (
        <div
          key={r.id}
          className={styles.preview}
          style={{
            left: `${r.rect.x * 100}%`,
            top: `${r.rect.y * 100}%`,
            width: `${r.rect.width * 100}%`,
            height: `${r.rect.height * 100}%`,
            ...(r.kind === 'mask' ? { background: r.color } : { backdropFilter: `blur(${r.kind === 'blur' ? 10 : 5}px)` }),
          }}
          data-kind={r.kind}
        />
      ))}
    </>
  );
}
