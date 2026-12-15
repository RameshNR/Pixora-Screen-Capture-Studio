import { beforeEach, describe, expect, it } from 'vitest';
import { addCapture, clearAllCaptures, deleteCapture, getCapture, getJoinBlob, syncJoinBlobs, updateCapture } from '@/history/history-service';

const video = { kind: 'video' as const, name: 'rec.webm', mimeType: 'video/webm', width: 640, height: 360 };
const meta = (id: string) => ({ id, name: `${id}.mp4`, durationSec: 2, width: 640, height: 360, position: 'after' as const });

describe('Cut & join is saved with the recording', () => {
  beforeEach(async () => {
    await clearAllCaptures();
  });

  it('keeps cuts and joined videos, and drops files that are no longer joined', async () => {
    const rec = await addCapture(video, new Blob(['main']));
    await syncJoinBlobs(rec.id, [{ id: 'j1', file: new Blob(['one']) }, { id: 'j2', file: new Blob(['two']) }], []);
    await updateCapture(rec.id, { cuts: [{ id: 'c1', start: 2, end: 4 }], joins: [meta('j1'), meta('j2')] });

    const saved = await getCapture(rec.id);
    expect(saved?.cuts).toEqual([{ id: 'c1', start: 2, end: 4 }]);
    expect(saved?.joins?.map((j) => j.id)).toEqual(['j1', 'j2']);
    expect(await (await getJoinBlob(rec.id, 'j1'))?.text()).toBe('one');

    await syncJoinBlobs(rec.id, [], ['j1']);
    expect(await getJoinBlob(rec.id, 'j1')).toBeUndefined();
    expect(await getJoinBlob(rec.id, 'j2')).toBeDefined();
  });

  it('deletes the joined files with the recording', async () => {
    const rec = await addCapture(video, new Blob(['main']));
    await syncJoinBlobs(rec.id, [{ id: 'j1', file: new Blob(['one']) }], []);
    await updateCapture(rec.id, { joins: [meta('j1')] });
    await deleteCapture(rec.id);
    expect(await getJoinBlob(rec.id, 'j1')).toBeUndefined();
  });
});
