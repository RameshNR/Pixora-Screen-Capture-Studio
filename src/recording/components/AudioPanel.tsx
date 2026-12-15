import { useEffect, useRef, useState, type RefObject } from 'react';
import { Crosshair, FileAudio, Mic, Music, Pause, Play, Square, Trash2, Upload, Volume2, VolumeX } from 'lucide-react';
import { Button, IconButton } from '@/shared/components/Button';
import { Checkbox } from '@/shared/components/FormControls';
import { useToast } from '@/shared/components/Toast';
import { stripExtension } from '@/shared/utils/filename';
import { AUDIO_ACCEPT, audioDuration, clipEnd, clipGain, fitClip, newAudioClip, type AudioClip } from '../services/audio-clips';
import { formatPrecise } from './VideoTools';
import type { VideoPlayerHandle } from './VideoPlayer';
import tools from './VideoTools.module.css';
import styles from './AudioPanel.module.css';
import ui from './EditPanels.module.css';

const CLIP_COLOR: Record<AudioClip['kind'], string> = { file: '#1f9d8b', voice: '#e0548a' };
const FADE = 0.5;

/* ------------------------------------------------------------------ preview ------------------------------------------------------------------ */

/**
 * Plays the added audio with the video: every clip is an <audio> element kept in step with the video's
 * time while it plays (Web Audio gain, so a clip can be louder than recorded).
 */
export function useAudioPreview(clips: readonly AudioClip[], player: RefObject<VideoPlayerHandle | null>, master: number, silenced: boolean): void {
  const els = useRef(new Map<string, { audio: HTMLAudioElement; url: string; blob: Blob; gain: GainNode | null }>());
  const ctxRef = useRef<AudioContext | null>(null);
  const state = useRef({ clips, master, silenced });
  state.current = { clips, master, silenced };

  // One element per clip (made again when its sound changes).
  useEffect(() => {
    const map = els.current;
    const keep = new Set(clips.map((c) => c.id));
    for (const [id, e] of map) {
      if (keep.has(id) && clips.find((c) => c.id === id)?.blob === e.blob) continue;
      e.audio.pause();
      e.gain?.disconnect();
      URL.revokeObjectURL(e.url);
      map.delete(id);
    }
    for (const c of clips) {
      if (map.has(c.id)) continue;
      const url = URL.createObjectURL(c.blob);
      const audio = new Audio(url);
      audio.preload = 'auto';
      map.set(c.id, { audio, url, blob: c.blob, gain: null });
    }
  }, [clips]);

  useEffect(() => () => {
    for (const e of els.current.values()) { e.audio.pause(); URL.revokeObjectURL(e.url); }
    els.current.clear();
    void ctxRef.current?.close().catch(() => undefined);
  }, []);

  // Kept in step with the video a few times a second, and at once on play / pause / seek.
  useEffect(() => {
    let video: HTMLVideoElement | null = null;
    const sync = () => {
      const v = player.current?.element() ?? null;
      if (!v) return;
      const playing = !v.paused && !v.ended;
      const { clips: list, master: vol, silenced: quiet } = state.current;
      const t = v.currentTime;
      for (const c of list) {
        const e = els.current.get(c.id);
        if (!e) continue;
        const at = t - c.start;
        const on = playing && !c.muted && at >= 0 && at < c.length;
        if (!on) {
          if (!e.audio.paused) e.audio.pause();
          continue;
        }
        if (!e.gain && playing) {
          try {
            ctxRef.current ??= new AudioContext();
            const node = ctxRef.current.createGain();
            ctxRef.current.createMediaElementSource(e.audio).connect(node).connect(ctxRef.current.destination);
            e.gain = node;
          } catch { /* plays at element volume */ }
        }
        if (ctxRef.current?.state === 'suspended') void ctxRef.current.resume();
        const g = quiet ? 0 : vol * clipGain({ length: c.length, volume: c.volume, fadeIn: c.fadeIn ?? 0, fadeOut: c.fadeOut ?? 0 }, at);
        if (e.gain) e.gain.gain.value = g;
        else e.audio.volume = Math.max(0, Math.min(1, g));
        e.audio.playbackRate = v.playbackRate;
        const want = c.offset + at;
        if (e.audio.paused || Math.abs(e.audio.currentTime - want) > 0.12) e.audio.currentTime = want;
        if (e.audio.paused) void e.audio.play().catch(() => undefined);
      }
    };
    const attach = () => {
      const v = player.current?.element() ?? null;
      if (v === video) return;
      for (const ev of ['play', 'pause', 'seeked', 'ratechange', 'ended'] as const) video?.removeEventListener(ev, sync);
      video = v;
      for (const ev of ['play', 'pause', 'seeked', 'ratechange', 'ended'] as const) video?.addEventListener(ev, sync);
    };
    const timer = setInterval(() => { attach(); sync(); }, 100);
    attach();
    return () => {
      clearInterval(timer);
      for (const ev of ['play', 'pause', 'seeked', 'ratechange', 'ended'] as const) video?.removeEventListener(ev, sync);
      for (const e of els.current.values()) e.audio.pause();
    };
  }, [player]);
}

/* ------------------------------------------------------------------ voice-over ------------------------------------------------------------------ */

interface Take {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  start: number;
  wasMuted: boolean;
  analyser: AnalyserNode;
  ctx: AudioContext;
}

function pickAudioMime(): string {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']) if (MediaRecorder.isTypeSupported(m)) return m;
  return '';
}

/* ------------------------------------------------------------------ side panel ------------------------------------------------------------------ */

interface PanelProps {
  clips: AudioClip[];
  onChange: (next: AudioClip[]) => void;
  sourceVolume: number;
  onSourceVolume: (v: number) => void;
  /** The recording has its own sound. */
  hasSourceAudio: boolean;
  time: number;
  duration: number;
  player: RefObject<VideoPlayerHandle | null>;
  micDeviceId?: string;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** A voice-over is being recorded (the preview of the other clips is silenced meanwhile). */
  onRecording: (recording: boolean) => void;
}

/** The Audio tab: add an audio file, record a voice-over while the video plays, and set each clip's volume. */
export function AudioPanel({ clips, onChange, sourceVolume, onSourceVolume, hasSourceAudio, time, duration, player, micDeviceId, selectedId, onSelect, onRecording }: PanelProps) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [muteVideo, setMuteVideo] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  // Whether the video (and so the clips) is playing: each clip's Play button turns into Pause.
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const video = player.current?.element();
    if (!video) return;
    const sync = () => setPlaying(!video.paused && !video.ended);
    sync();
    for (const ev of ['play', 'pause', 'ended'] as const) video.addEventListener(ev, sync);
    return () => { for (const ev of ['play', 'pause', 'ended'] as const) video.removeEventListener(ev, sync); };
  }, [player]);
  const [take, setTake] = useState<Take | null>(null);
  const takeRef = useRef<Take | null>(null);
  takeRef.current = take;
  const [level, setLevel] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const clipsRef = useRef(clips);
  clipsRef.current = clips;

  async function addFiles(files: FileList | File[] | null | undefined) {
    const list = Array.from(files ?? []);
    if (!list.length) return;
    setBusy(true);
    try {
      let next = clipsRef.current;
      for (const file of list) {
        if (file.type && !file.type.startsWith('audio/') && file.type !== 'video/webm') {
          toast.error('That is not an audio file', `${file.name}: pick an MP3, WAV, M4A, OGG or WebM file.`);
          continue;
        }
        const secs = await audioDuration(file);
        if (!secs) {
          toast.error('This audio can’t be played', `${file.name} could not be read. Try an MP3, WAV or M4A file.`);
          continue;
        }
        const clip = newAudioClip({ name: stripExtension(file.name) || 'Audio', kind: 'file', blob: file, start: time, fileDuration: secs, videoDuration: duration });
        next = [...next, clip];
        onSelect(clip.id);
        toast.success('Audio added', `${clip.name} starts at ${formatPrecise(clip.start)}.`);
      }
      onChange(next);
    } finally {
      setBusy(false);
    }
  }

  async function startTake() {
    const v = player.current?.element();
    if (!v) return;
    if (duration && time >= duration - 0.2) player.current?.seek(0);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...(micDeviceId ? { deviceId: { ideal: micDeviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      toast.error(denied ? 'Microphone blocked' : 'No microphone', denied ? 'Allow the microphone for Pixora (the icon in the address bar), then try again.' : 'Connect a microphone and try again.');
      return;
    }
    const mime = pickAudioMime();
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 128_000 } : undefined);
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const t: Take = { recorder, stream, chunks: [], start: v.currentTime, wasMuted: v.muted, analyser, ctx };
    recorder.ondataavailable = (e) => { if (e.data.size) t.chunks.push(e.data); };
    recorder.onstart = () => {
      // The take starts where the video is when the microphone really starts.
      t.start = v.currentTime;
      if (muteVideo) v.muted = true;
      player.current?.play();
    };
    recorder.onstop = () => void finishTake(t);
    setTake(t);
    onRecording(true);
    onSelect(null);
    recorder.start(250);
  }

  function stopTake() {
    const t = takeRef.current;
    if (!t || t.recorder.state === 'inactive') return;
    t.recorder.stop();
    player.current?.pause();
  }

  async function finishTake(t: Take) {
    t.stream.getTracks().forEach((tr) => tr.stop());
    void t.ctx.close().catch(() => undefined);
    const v = player.current?.element();
    if (v) v.muted = t.wasMuted;
    setTake(null);
    setLevel(0);
    setElapsed(0);
    onRecording(false);
    const blob = new Blob(t.chunks, { type: t.recorder.mimeType || 'audio/webm' });
    const secs = blob.size ? await audioDuration(blob) : null;
    if (!secs || secs < 0.2) {
      toast.info('Nothing recorded', 'The voice-over was too short.');
      return;
    }
    const n = clipsRef.current.filter((c) => c.kind === 'voice').length + 1;
    const clip = newAudioClip({ name: `Voice-over ${n}`, kind: 'voice', blob, start: t.start, fileDuration: secs, videoDuration: duration });
    onChange([...clipsRef.current, clip]);
    onSelect(clip.id);
    toast.success('Voice-over added', `${formatPrecise(clip.start)} – ${formatPrecise(clipEnd(clip))}`);
  }

  // While recording: the level meter, the time, and stop when the video pauses or ends.
  useEffect(() => {
    if (!take) return;
    const buf = new Uint8Array(new ArrayBuffer(take.analyser.fftSize));
    let raf = 0;
    const tick = () => {
      take.analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (const b of buf) sum += ((b - 128) / 128) ** 2;
      setLevel(Math.min(1, Math.sqrt(sum / buf.length) * 3));
      const v = player.current?.element();
      if (v) setElapsed(Math.max(0, v.currentTime - take.start));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const v = player.current?.element();
    const stop = () => { if (take.recorder.state === 'recording') take.recorder.stop(); };
    v?.addEventListener('pause', stop);
    v?.addEventListener('ended', stop);
    return () => {
      cancelAnimationFrame(raf);
      v?.removeEventListener('pause', stop);
      v?.removeEventListener('ended', stop);
    };
  }, [take, player]);

  // Leaving the tab or the page ends the take (what was recorded is kept).
  useEffect(() => () => {
    const t = takeRef.current;
    if (t && t.recorder.state !== 'inactive') t.recorder.stop();
  }, []);

  const update = (c: AudioClip, patch: Partial<AudioClip>) => onChange(clips.map((x) => (x.id === c.id ? fitClip({ ...x, ...patch }, duration) : x)));
  const remove = (c: AudioClip) => { onChange(clips.filter((x) => x.id !== c.id)); if (selectedId === c.id) onSelect(null); };
  const sorted = [...clips].sort((a, b) => a.start - b.start);

  return (
    <div className={ui.panel}>
      {/* ------------------------------ add sound ------------------------------ */}
      <section className={ui.section} aria-label="Add sound">
        <div className={ui.sectionHead}>
          <span className={ui.sectionIcon} data-tone="teal"><Music size={16} /></span>
          <div className={ui.sectionText}>
            <h3 className={ui.sectionTitle}>Add sound</h3>
            <p className={ui.sectionSub}>Music or narration, played with the video and mixed into the export.</p>
          </div>
        </div>

        <div className={ui.actions}>
          <Button icon={<Upload size={16} />} loading={busy} disabled={Boolean(take)} onClick={() => fileRef.current?.click()}>Upload audio…</Button>
          {take ? (
            <Button variant="danger" icon={<Square size={14} />} onClick={stopTake}>Stop recording</Button>
          ) : (
            <Button variant="primary" icon={<Mic size={16} />} onClick={() => void startTake()} title="Plays the video from the playhead and records your microphone; stop or pause to finish">Record voice-over</Button>
          )}
        </div>
        <input ref={fileRef} type="file" accept={AUDIO_ACCEPT} multiple hidden aria-label="Audio file" onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />

        {take ? (
          <div className={styles.recording} role="status" aria-live="polite">
            <span className={styles.recDot} aria-hidden />
            <span>Recording from {formatPrecise(take.start)} · <strong>{formatPrecise(elapsed)}</strong></span>
            <span className={styles.meter} aria-label="Microphone level"><span style={{ width: `${Math.round(level * 100)}%` }} /></span>
          </div>
        ) : (
          <Checkbox checked={muteVideo} onChange={setMuteVideo} label="Mute the video while recording" description="Recording starts at the playhead. Use headphones so the microphone doesn't pick up the video." />
        )}

        <div
          className={`${ui.empty} ${dragOver ? ui.dropOver : ''}`}
          onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); void addFiles(e.dataTransfer.files); }}
        >
          <FileAudio size={18} aria-hidden /> Drop audio files here (MP3, WAV, M4A, OGG). They start at the playhead.
        </div>
      </section>

      {/* ------------------------------ mix ------------------------------ */}
      {(hasSourceAudio || sorted.length > 0) && (
        <section className={ui.section} aria-label="Audio clips">
          <div className={ui.sectionHead}>
            <span className={ui.sectionIcon}><Volume2 size={16} /></span>
            <div className={ui.sectionText}>
              <h3 className={ui.sectionTitle}>Mix</h3>
              <p className={ui.sectionSub}>Click a clip to select it on the timeline; drag it there to move it.</p>
            </div>
            {sorted.length > 0 && <span className={ui.count}>{sorted.length}</span>}
          </div>

          {hasSourceAudio && (
            <label className={ui.volumeRow}>
              <span className={ui.volumeLabel}>{sourceVolume ? <Volume2 size={14} /> : <VolumeX size={14} />} Recording’s sound</span>
              <input type="range" min={0} max={1} step={0.05} value={sourceVolume} onChange={(e) => onSourceVolume(Number(e.target.value))} aria-label="Volume of the recording’s own sound" />
              <span className={ui.volumeValue}>{Math.round(sourceVolume * 100)}%</span>
            </label>
          )}

          {sorted.length > 0 && (
            <ul className={ui.list}>
              {sorted.map((c) => (
                <li key={c.id} className={`${ui.item} ${selectedId === c.id ? ui.itemOn : ''}`} onClick={() => onSelect(c.id)}>
                  <div className={ui.itemRow}>
                    <span className={styles.clipIcon} style={{ background: CLIP_COLOR[c.kind] }}>{c.kind === 'voice' ? <Mic size={12} /> : <Music size={12} />}</span>
                    <input className={ui.itemName} value={c.name} aria-label="Clip name" onChange={(e) => update(c, { name: e.target.value })} />
                    {playing && time >= c.start && time < clipEnd(c) ? (
                      <IconButton size="sm" label={`Pause ${c.name}`} icon={<Pause size={14} />} onClick={(e) => { e.stopPropagation(); player.current?.pause(); }} />
                    ) : (
                      <IconButton size="sm" label={`Play ${c.name}`} icon={<Play size={14} />} onClick={(e) => {
                        e.stopPropagation();
                        // Carry on from the playhead when it is inside the clip, else from the clip's start.
                        if (!(time >= c.start && time < clipEnd(c) - 0.05)) player.current?.seek(c.start + 0.01);
                        player.current?.play();
                      }} />
                    )}
                    <IconButton size="sm" label={c.muted ? `Unmute ${c.name}` : `Mute ${c.name}`} icon={c.muted ? <VolumeX size={14} /> : <Volume2 size={14} />} onClick={() => update(c, { muted: !c.muted })} />
                    <IconButton size="sm" tone="danger" label={`Delete ${c.name}`} icon={<Trash2 size={14} />} onClick={(e) => { e.stopPropagation(); remove(c); }} />
                  </div>
                  <div className={ui.itemRow}>
                    <span className={ui.mono}>{formatPrecise(c.start)} – {formatPrecise(clipEnd(c))}</span>
                    <span className={`${ui.meta} ${ui.grow}`}>{formatPrecise(c.length)}{c.length < c.fileDuration - 0.05 ? ` of ${formatPrecise(c.fileDuration)}` : ''}</span>
                    <Button size="sm" variant="ghost" icon={<Crosshair size={13} />} title="Start this clip at the playhead" onClick={() => update(c, { start: time })}>Start here</Button>
                  </div>
                  <label className={ui.volumeRow}>
                    <span className={ui.volumeLabel}>Volume</span>
                    <input type="range" min={0} max={2} step={0.05} value={c.volume} onChange={(e) => update(c, { volume: Number(e.target.value) })} aria-label={`Volume of ${c.name}`} />
                    <span className={ui.volumeValue}>{Math.round(c.volume * 100)}%</span>
                  </label>
                  <div className={styles.fades}>
                    <Checkbox checked={(c.fadeIn ?? 0) > 0} onChange={(on) => update(c, { fadeIn: on ? FADE : 0 })} label="Fade in" />
                    <Checkbox checked={(c.fadeOut ?? 0) > 0} onChange={(on) => update(c, { fadeOut: on ? FADE : 0 })} label="Fade out" />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ timeline ------------------------------------------------------------------ */

/** Audio clips on the timeline: drag to move, drag an edge to cut the start or end of the clip. */
export function AudioTracks({ clips, duration, time, selectedId, onChange, onSelect }: {
  clips: AudioClip[]; duration: number; time: number; selectedId: string | null;
  onChange: (next: AudioClip[]) => void; onSelect: (id: string) => void;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const pct = (t: number) => `${duration ? (t / duration) * 100 : 0}%`;
  const set = (c: AudioClip, patch: Partial<AudioClip>) => onChange(clips.map((x) => (x.id === c.id ? fitClip({ ...x, ...patch }, duration) : x)));
  const drag = (c: AudioClip, part: 'move' | 'start' | 'end') => (e: React.PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    e.preventDefault();
    onSelect(c.id);
    setDragging(c.id);
    const lane = (e.currentTarget.closest('[data-track]') as HTMLElement).getBoundingClientRect();
    const x0 = e.clientX;
    const { start, offset, length } = c;
    const move = (ev: PointerEvent) => {
      const dt = ((ev.clientX - x0) / lane.width) * duration;
      if (part === 'move') set(c, { start: Math.max(0, Math.min(duration - 0.05, start + dt)) });
      // Cutting the start keeps the sound where it was on the video.
      if (part === 'start') {
        const d = Math.max(-Math.min(offset, start), Math.min(length - 0.1, dt));
        set(c, { start: start + d, offset: offset + d, length: length - d });
      }
      if (part === 'end') set(c, { length: Math.max(0.1, length + dt) });
    };
    const up = () => { setDragging(null); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const onKey = (c: AudioClip) => (e: React.KeyboardEvent) => {
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); onChange(clips.filter((x) => x.id !== c.id)); return; }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    set(c, { start: Math.max(0, c.start + (e.shiftKey ? 1 : 0.1) * (e.key === 'ArrowLeft' ? -1 : 1)) });
  };
  return (
    <div className={tools.tracks} aria-label="Audio tracks">
      {[...clips].sort((a, b) => a.start - b.start).map((c) => (
        <div key={c.id} className={`${tools.trackRow} ${selectedId === c.id ? tools.trackRowOn : ''}`} onKeyDown={onKey(c)}>
          <IconButton size="sm" label={c.muted ? `Unmute ${c.name}` : `Mute ${c.name}`} icon={c.muted ? <VolumeX size={14} /> : <Volume2 size={14} />} onClick={() => set(c, { muted: !c.muted })} />
          <button type="button" className={tools.trackName} onClick={() => onSelect(c.id)} title={`${c.name} · ${formatPrecise(c.start)} – ${formatPrecise(clipEnd(c))}`}>
            <span className={tools.trackDot} style={{ background: CLIP_COLOR[c.kind] }}>{c.kind === 'voice' ? <Mic size={11} /> : <Music size={11} />}</span>
            {c.name}
          </button>
          <div className={tools.trackLane} data-track>
            <div className={`${tools.trackBar} ${styles.audioBar} ${c.muted ? tools.trackBarHidden : ''}`} style={{ left: pct(c.start), width: `calc(${pct(clipEnd(c))} - ${pct(c.start)})`, background: CLIP_COLOR[c.kind] }}
              onPointerDown={drag(c, 'move')} role="slider" aria-label={`${c.name} time`} aria-valuetext={`${formatPrecise(c.start)} to ${formatPrecise(clipEnd(c))}`} tabIndex={0}>
              <span className={tools.trackGrip} onPointerDown={drag(c, 'start')} aria-hidden />
              <span className={`${tools.trackGrip} ${tools.trackGripEnd}`} onPointerDown={drag(c, 'end')} aria-hidden />
            </div>
            {(dragging === c.id || selectedId === c.id) && (
              <>
                <span className={`${tools.trackTime} ${tools.trackTimeStart}`} style={{ left: pct(c.start) }}>{formatPrecise(c.start)}</span>
                <span className={`${tools.trackTime} ${tools.trackTimeEnd}`} style={{ left: pct(clipEnd(c)) }}>{formatPrecise(clipEnd(c))}</span>
              </>
            )}
            <div className={tools.trackHead} style={{ left: pct(time) }} aria-hidden />
          </div>
          <IconButton size="sm" label={`Delete ${c.name}`} icon={<Trash2 size={14} />} onClick={() => onChange(clips.filter((x) => x.id !== c.id))} />
        </div>
      ))}
    </div>
  );
}
