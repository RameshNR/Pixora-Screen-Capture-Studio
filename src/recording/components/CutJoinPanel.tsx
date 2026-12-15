import { useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowDown, ArrowLeftToLine, ArrowRightToLine, ArrowUp, Check, ChevronRight, Film, Link, Play, Scissors, Trash2, Upload, X } from 'lucide-react';
import { Button, IconButton } from '@/shared/components/Button';
import { TextField } from '@/shared/components/FormControls';
import { useToast } from '@/shared/components/Toast';
import { formatMediaTime } from '@/shared/utils/format';
import { createId } from '@/shared/utils/misc';
import { clipCuts, fitCut, cutSeconds, recordingCuts, sequenceLength, fetchVideo, JOIN_ACCEPT, normalizeCuts, probeJoinVideo, skipCut, type CutRange, type JoinClip } from '../services/join-service';
import type { VideoPlayerHandle } from './VideoPlayer';
import ui from './EditPanels.module.css';

interface Props {
  cuts: CutRange[];
  onCuts: (cuts: CutRange[]) => void;
  joins: JoinClip[];
  onJoins: (joins: JoinClip[]) => void;
  time: number;
  duration: number;
  onSeek: (t: number) => void;
}

/** Cut parts out of the middle of the recording, and join other videos before or after it. */
export function CutJoinPanel({ cuts, onCuts, joins, onJoins, time, duration, onSeek }: Props) {
  const toast = useToast();
  const [markStart, setMarkStart] = useState<number | null>(null);
  const [url, setUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [preview, setPreview] = useState<{ id: string; src: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const own = recordingCuts(cuts);
  // Cuts in this recording first, then those in each joined video.
  const sorted = [...cuts].filter((c) => !c.id.startsWith('trim')).sort((a, b) => (a.clipId ? 1 : 0) - (b.clipId ? 1 : 0) || (a.clipId ?? '').localeCompare(b.clipId ?? '') || a.start - b.start);
  const removed = cutSeconds(own, 0, duration) + joins.reduce((sum, j) => sum + cutSeconds(clipCuts(cuts, j.id), 0, j.durationSec), 0);
  const totalLength = sequenceLength(cuts, 0, duration, joins);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.src); }, [preview]);

  function endCut() {
    if (markStart === null) return;
    const start = Math.min(markStart, time);
    const end = Math.max(markStart, time);
    setMarkStart(null);
    if (end - start < 0.1) return void toast.error('Move the playhead to where the cut should end', 'The cut is shorter than a tenth of a second.');
    if (cutSeconds([...own, { start, end }], 0, duration) >= duration - 0.1) return void toast.error('That would cut the whole video');
    const fitted = fitCut(cuts, { id: createId('c_'), start, end }, duration, { start: markStart, end: markStart });
    if (!fitted) return void toast.error('That part is already cut', 'Cuts can’t overlap; start a cut outside the red parts.');
    onCuts([...cuts, fitted]);
  }

  async function addClip(file: Blob, name: string) {
    const info = await probeJoinVideo(file);
    onJoins([...joins, { id: createId('j_'), name, file, ...info, position: 'after' }]);
  }

  async function addFiles(files: FileList | null) {
    if (!files?.length) return;
    setAdding(true);
    for (const f of Array.from(files)) {
      try {
        await addClip(f, f.name);
      } catch {
        toast.error(`“${f.name}” can’t be opened`, 'Use an MP4, WebM or MOV video.');
      }
    }
    setAdding(false);
  }

  function addFromUrl() {
    let parsed: URL;
    try {
      parsed = new URL(url.trim());
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('scheme');
    } catch {
      return void toast.error('Enter a web address that starts with https://');
    }
    // Asked in the click itself: Chrome only shows the access prompt for a user action.
    const granted = chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
    setAdding(true);
    void (async () => {
      try {
        if (!(await granted)) throw new Error(`Pixora needs access to ${parsed.host} to download the video.`);
        const { file, name } = await fetchVideo(parsed.href);
        await addClip(file, name);
        setUrl('');
      } catch (err) {
        toast.error('The video could not be added', err instanceof Error ? err.message : String(err));
      } finally {
        setAdding(false);
      }
    })();
  }

  const move = (i: number, d: -1 | 1) => {
    const list = [...joins];
    const [x] = list.splice(i, 1);
    list.splice(i + d, 0, x!);
    onJoins(list);
  };
  const update = (id: string, patch: Partial<JoinClip>) => onJoins(joins.map((j) => (j.id === id ? { ...j, ...patch } : j)));

  const before = joins.filter((j) => j.position === 'before');
  const after = joins.filter((j) => j.position === 'after');
  const parts = normalizeCuts(own, duration).length + joins.reduce((n, j) => n + normalizeCuts(clipCuts(cuts, j.id), j.durationSec).length, 0);

  return (
    <div className={ui.panel}>
      {/* ------------------------------ cut out parts ------------------------------ */}
      <section className={ui.section} aria-label="Cut out parts">
        <div className={ui.sectionHead}>
          <span className={ui.sectionIcon} data-tone="red"><Scissors size={16} /></span>
          <div className={ui.sectionText}>
            <h3 className={ui.sectionTitle}>Cut out parts</h3>
            <p className={ui.sectionSub}>Remove a part from the middle; the rest is joined up.</p>
          </div>
          {sorted.length > 0 && <span className={ui.count}>{sorted.length}</span>}
        </div>

        {markStart === null ? (
          <div className={ui.actions}>
            <Button variant="primary" icon={<Scissors size={15} />} onClick={() => setMarkStart(time)}>Start cut at {formatMediaTime(time)}</Button>
          </div>
        ) : (
          <div className={ui.pending} role="status">
            <span>Cutting <strong className={ui.mono}>{formatMediaTime(Math.min(markStart, time))} – {formatMediaTime(Math.max(markStart, time))}</strong></span>
            <span className={ui.note}>Move the playhead to where the cut ends.</span>
            <div className={ui.itemRow} style={{ width: '100%' }}>
              <Button variant="primary" size="sm" icon={<Check size={14} />} onClick={endCut}>Cut this part</Button>
              <Button variant="ghost" size="sm" icon={<X size={14} />} onClick={() => setMarkStart(null)}>Cancel</Button>
            </div>
          </div>
        )}

        {sorted.length === 0 ? (
          markStart === null && (
            <div className={ui.empty}><Scissors size={18} /> No cuts yet. Cut parts show in red on the timeline and are skipped while you play.</div>
          )
        ) : (
          <>
            <ol className={ui.list} aria-label="Cut parts">
              {sorted.map((c) => (
                <li key={c.id} className={ui.item}>
                  {c.clipId && <div className={ui.cutIn}>In {joins.find((j) => j.id === c.clipId)?.name ?? 'a joined video'}</div>}
                  <div className={ui.itemRow}>
                    <button type="button" className={ui.chip} onClick={() => { if (!c.clipId) onSeek(Math.max(0, c.start - 1)); }}
                      title={c.clipId ? `In ${joins.find((j) => j.id === c.clipId)?.name ?? 'a joined video'}` : 'Play from just before this cut'}>
                      <Scissors size={12} /> {formatMediaTime(c.start)} – {formatMediaTime(c.end)}
                      <span className={ui.chipLen}>{(c.end - c.start).toFixed(1)} s</span>
                    </button>
                    <span className={ui.grow} />
                    <span className={ui.tools}>
                    {!c.clipId && <IconButton size="sm" label="Move the cut start to the playhead" icon={<ArrowLeftToLine size={14} />} onClick={() => { const f = fitCut(cuts, { ...c, start: Math.min(time, c.end - 0.1) }, duration, c); if (f) onCuts(cuts.map((x) => (x.id === c.id ? f : x))); }} />}
                    {!c.clipId && <IconButton size="sm" label="Move the cut end to the playhead" icon={<ArrowRightToLine size={14} />} onClick={() => { const f = fitCut(cuts, { ...c, end: Math.max(time, c.start + 0.1) }, duration, c); if (f) onCuts(cuts.map((x) => (x.id === c.id ? f : x))); }} />}
                    <IconButton size="sm" tone="danger" label="Remove this cut" icon={<Trash2 size={14} />} onClick={() => onCuts(cuts.filter((x) => x.id !== c.id))} />
                    </span>
                  </div>
                </li>
              ))}
            </ol>
            <div className={ui.summary}>
              <span><strong>{formatMediaTime(removed)}</strong> removed in {parts} part{parts > 1 ? 's' : ''}</span>
              <span>New length <strong>{formatMediaTime(totalLength)}</strong></span>
            </div>
          </>
        )}
      </section>

      {/* ------------------------------ join videos ------------------------------ */}
      <section className={ui.section} aria-label="Join other videos">
        <div className={ui.sectionHead}>
          <span className={ui.sectionIcon} data-tone="blue"><Film size={16} /></span>
          <div className={ui.sectionText}>
            <h3 className={ui.sectionTitle}>Join other videos</h3>
            <p className={ui.sectionSub}>Play another video before or after this recording.</p>
          </div>
          {joins.length > 0 && <span className={ui.count}>{joins.length}</span>}
        </div>

        <div className={ui.actions}>
          <Button icon={<Upload size={15} />} loading={adding} onClick={() => fileInput.current?.click()}>Add video file…</Button>
        </div>
        <input ref={fileInput} type="file" accept={JOIN_ACCEPT} multiple hidden aria-label="Video file to join" onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
        <div className={ui.inputRow}>
          <TextField value={url} placeholder="Paste a video link (https://…/video.mp4)" aria-label="Video web address" onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addFromUrl(); } }} />
          <Button icon={<Link size={14} />} disabled={adding || !url.trim()} onClick={addFromUrl}>Add</Button>
        </div>
        <p className={ui.note}>The link must open the video file itself (MP4 or WebM), not a page such as YouTube.</p>

        {joins.length > 0 && (
          <>
            <div className={ui.sequence} aria-label="Order in the export">
              {before.map((j) => <span key={j.id} className={ui.seqPart} title={j.name}>{j.name}</span>)}
              {before.length > 0 && <ChevronRight size={12} className={ui.seqArrow} />}
              <span className={`${ui.seqPart} ${ui.seqMain}`}>This recording</span>
              {after.length > 0 && <ChevronRight size={12} className={ui.seqArrow} />}
              {after.map((j) => <span key={j.id} className={ui.seqPart} title={j.name}>{j.name}</span>)}
            </div>
            <ol className={ui.list} aria-label="Joined videos">
              {joins.map((j, i) => (
                <li key={j.id} className={ui.item}>
                  <div className={ui.itemRow}>
                    <Film size={15} aria-hidden style={{ flex: 'none', color: '#3e63dd' }} />
                    <input className={ui.itemName} value={j.name} aria-label="Video name" onChange={(e) => update(j.id, { name: e.target.value })} />
                    <IconButton size="sm" label="Move up" icon={<ArrowUp size={14} />} disabled={i === 0} onClick={() => move(i, -1)} />
                    <IconButton size="sm" label="Move down" icon={<ArrowDown size={14} />} disabled={i === joins.length - 1} onClick={() => move(i, 1)} />
                    <IconButton size="sm" tone="danger" label={`Remove ${j.name}`} icon={<Trash2 size={14} />} onClick={() => onJoins(joins.filter((x) => x.id !== j.id))} />
                  </div>
                  <div className={ui.itemRow}>
                    <span className={`${ui.meta} ${ui.grow}`}>{formatMediaTime(j.durationSec)} · {j.width} × {j.height}</span>
                    <Button size="sm" variant="ghost" icon={<Play size={13} />} onClick={() => setPreview(preview?.id === j.id ? null : { id: j.id, src: URL.createObjectURL(j.file) })}>
                      {preview?.id === j.id ? 'Hide' : 'Preview'}
                    </Button>
                  </div>
                  <div className={ui.segment} role="group" aria-label="Place">
                    <button type="button" aria-pressed={j.position === 'before'} onClick={() => update(j.id, { position: 'before' })}>Before recording</button>
                    <button type="button" aria-pressed={j.position === 'after'} onClick={() => update(j.id, { position: 'after' })}>After recording</button>
                  </div>
                  {preview?.id === j.id && <video className={ui.preview} src={preview.src} controls />}
                </li>
              ))}
            </ol>
          </>
        )}
      </section>

      {(cuts.length > 0 || joins.length > 0) && (
        <p className={ui.note}>Exporting with cuts or joined videos re-encodes the video (slower than a plain export). Other videos are fitted to this recording’s size.</p>
      )}
    </div>
  );
}

/** Skips the cut parts while the video plays in the editor. */
export function useCutPreview(player: RefObject<VideoPlayerHandle | null>, cuts: CutRange[], ready: boolean): void {
  useEffect(() => {
    const video = player.current?.element();
    if (!video || !ready || !cuts.length) return;
    let handle = 0;
    const check = () => {
      if (video.paused || video.seeking) return;
      const to = skipCut(cuts, video.currentTime, video.duration || Infinity);
      if (to !== null) video.currentTime = Math.min(to, video.duration || to);
    };
    // Every frame while playing (timeupdate alone lets a quarter second of a cut through).
    const loop = () => { check(); handle = video.requestVideoFrameCallback(loop); };
    handle = video.requestVideoFrameCallback(loop);
    video.addEventListener('play', check);
    return () => {
      video.cancelVideoFrameCallback(handle);
      video.removeEventListener('play', check);
    };
  }, [player, cuts, ready]);
}
