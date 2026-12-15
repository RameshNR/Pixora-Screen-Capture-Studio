import { useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowDown, ArrowUp, Film, Link, Plus, Scissors, Trash2, X } from 'lucide-react';
import { Button, IconButton } from '@/shared/components/Button';
import { RadioGroup, TextField } from '@/shared/components/FormControls';
import { useToast } from '@/shared/components/Toast';
import { formatMediaTime } from '@/shared/utils/format';
import { createId } from '@/shared/utils/misc';
import { cutSeconds, fetchVideo, JOIN_ACCEPT, normalizeCuts, probeJoinVideo, skipCut, type CutRange, type JoinClip } from '../services/join-service';
import type { VideoPlayerHandle } from './VideoPlayer';
import styles from './VideoTools.module.css';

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
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  const removed = cutSeconds(cuts, 0, duration);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.src); }, [preview]);

  function endCut() {
    if (markStart === null) return;
    const start = Math.min(markStart, time);
    const end = Math.max(markStart, time);
    setMarkStart(null);
    if (end - start < 0.1) return void toast.error('Move the playhead to where the cut should end', 'The cut is shorter than a tenth of a second.');
    if (cutSeconds([...cuts, { start, end }], 0, duration) >= duration - 0.1) return void toast.error('That would cut the whole video');
    onCuts([...cuts, { id: createId('c_'), start, end }]);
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

  return (
    <div className={styles.panel}>
      <h3 className={styles.hint}><strong>Cut out a part</strong></h3>
      <div className={styles.panelHead}>
        {markStart === null ? (
          <Button size="sm" icon={<Scissors size={15} />} onClick={() => setMarkStart(time)}>Start cut at {formatMediaTime(time)}</Button>
        ) : (
          <>
            <Button size="sm" variant="primary" icon={<Scissors size={15} />} onClick={endCut}>
              Cut {formatMediaTime(Math.min(markStart, time))} – {formatMediaTime(Math.max(markStart, time))}
            </Button>
            <IconButton size="sm" label="Cancel the cut" icon={<X size={14} />} onClick={() => setMarkStart(null)} />
          </>
        )}
      </div>
      {markStart !== null && <p className={styles.hint}>Now move the playhead to where the cut ends, then click Cut.</p>}
      {sorted.length === 0 ? (
        <p className={styles.hint}>Remove a part from the middle: the parts before and after it are joined in the export. Cut parts are skipped while you play.</p>
      ) : (
        <>
          <ol className={styles.chapters} aria-label="Cut parts">
            {sorted.map((c) => (
              <li key={c.id}>
                <div className={styles.chapterActions}>
                  <button type="button" className={styles.chapterTime} onClick={() => onSeek(Math.max(0, c.start - 1))} aria-label={`Go to the cut at ${formatMediaTime(c.start)}`}>
                    <Scissors size={12} /> {formatMediaTime(c.start)} – {formatMediaTime(c.end)}
                  </button>
                  <span className={styles.hint}>{formatMediaTime(c.end - c.start)}</span>
                  <Button size="sm" variant="ghost" onClick={() => onCuts(cuts.map((x) => (x.id === c.id ? { ...x, start: Math.min(time, x.end - 0.1) } : x)))}>Start here</Button>
                  <Button size="sm" variant="ghost" onClick={() => onCuts(cuts.map((x) => (x.id === c.id ? { ...x, end: Math.max(time, x.start + 0.1) } : x)))}>End here</Button>
                  <IconButton size="sm" tone="danger" label="Remove this cut" icon={<Trash2 size={14} />} onClick={() => onCuts(cuts.filter((x) => x.id !== c.id))} />
                </div>
              </li>
            ))}
          </ol>
          <p className={styles.hint}>
            {formatMediaTime(removed)} removed in {normalizeCuts(cuts, duration).length} part{normalizeCuts(cuts, duration).length > 1 ? 's' : ''} · the video becomes {formatMediaTime(duration - removed)}.
          </p>
        </>
      )}

      <h3 className={styles.hint}><strong>Join other videos</strong></h3>
      <div className={styles.panelHead}>
        <Button size="sm" icon={<Plus size={15} />} disabled={adding} onClick={() => fileInput.current?.click()}>Add video file</Button>
        <input ref={fileInput} type="file" accept={JOIN_ACCEPT} multiple hidden aria-label="Video file to join" onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
      </div>
      <div className={styles.panelHead}>
        <TextField value={url} placeholder="https://…/video.mp4" aria-label="Video web address" onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addFromUrl(); } }} />
        <Button size="sm" icon={<Link size={14} />} disabled={adding || !url.trim()} onClick={addFromUrl}>{adding ? 'Adding…' : 'Add from link'}</Button>
      </div>
      <p className={styles.hint}>A link must point to the video file itself (MP4 or WebM), not to a page such as YouTube.</p>
      {joins.length > 0 && (
        <ol className={styles.chapters} aria-label="Joined videos">
          {joins.map((j, i) => (
            <li key={j.id}>
              <div className={styles.chapterActions}>
                <Film size={14} aria-hidden />
                <TextField value={j.name} aria-label="Video name" onChange={(e) => update(j.id, { name: e.target.value })} />
              </div>
              <span className={styles.hint}>{formatMediaTime(j.durationSec)} · {j.width} × {j.height}</span>
              <RadioGroup label="Place" size="sm" value={j.position} onChange={(position) => update(j.id, { position })} options={[
                { value: 'before', label: 'Before the recording' },
                { value: 'after', label: 'After the recording' },
              ]} />
              <div className={styles.chapterActions}>
                <Button size="sm" variant="ghost" onClick={() => setPreview(preview?.id === j.id ? null : { id: j.id, src: URL.createObjectURL(j.file) })}>
                  {preview?.id === j.id ? 'Hide preview' : 'Preview'}
                </Button>
                <IconButton size="sm" label="Move up" icon={<ArrowUp size={14} />} disabled={i === 0} onClick={() => move(i, -1)} />
                <IconButton size="sm" label="Move down" icon={<ArrowDown size={14} />} disabled={i === joins.length - 1} onClick={() => move(i, 1)} />
                <IconButton size="sm" tone="danger" label={`Remove ${j.name}`} icon={<Trash2 size={14} />} onClick={() => onJoins(joins.filter((x) => x.id !== j.id))} />
              </div>
              {preview?.id === j.id && <video src={preview.src} controls style={{ width: '100%', borderRadius: 6, background: '#000' }} />}
            </li>
          ))}
        </ol>
      )}
      {(cuts.length > 0 || joins.length > 0) && (
        <p className={styles.hint}>Export re-encodes the video to apply cuts and joins (slower than a plain export). Other videos are fitted to this recording’s size.</p>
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
