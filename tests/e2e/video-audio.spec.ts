import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { expect, test } from './fixtures';

// MediaRecorder (the voice-over) produces no data in headless Chromium.
test.use({ headed: true });

/** A short silent WebM (no audio track) made by Playwright's own page recording. */
async function makeVideo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'pixora-video-'));
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 640, height: 360 }, recordVideo: { dir, size: { width: 640, height: 360 } } });
  const page = await ctx.newPage();
  await page.setContent('<body style="margin:0;background:#e5e7eb"></body>');
  await page.waitForTimeout(5000);
  const video = page.video()!;
  await ctx.close();
  const path = await video.path();
  const b64 = readFileSync(path).toString('base64');
  await browser.close();
  rmSync(dir, { recursive: true, force: true });
  return b64;
}

/** A 1 s, 440 Hz mono WAV. */
function toneWav(seconds = 1, rate = 44100): Buffer {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.6 * 32767), 44 + i * 2);
  return buf;
}

async function openVideo(context: BrowserContext, extPage: Page, extensionId: string): Promise<Page> {
  const b64 = await makeVideo();
  const hist = await context.newPage();
  await hist.goto(`chrome-extension://${extensionId}/options.html#history`);
  await expect.poll(() => hist.evaluate(async () => (await indexedDB.databases()).some((d) => d.name === 'glint-capture'))).toBe(true);
  await hist.close();
  await extPage.evaluate(
    (b64) =>
      new Promise<void>((resolve, reject) => {
        const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'video/webm' });
        const req = indexedDB.open('glint-capture');
        req.onsuccess = () => {
          const tx = req.result.transaction(['captures', 'blobs'], 'readwrite');
          tx.objectStore('captures').put({ id: 'v_audio', kind: 'video', name: 'Silent.webm', mimeType: 'video/webm', size: blob.size, width: 640, height: 360, createdAt: Date.now(), updatedAt: Date.now(), durationMs: 4000 });
          tx.objectStore('blobs').put(blob, 'v_audio');
          tx.oncomplete = () => { req.result.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
      }),
    b64,
  );
  const page = await context.newPage();
  await page.setViewportSize({ width: 1500, height: 950 });
  await page.goto(`chrome-extension://${extensionId}/video.html?id=v_audio`);
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  return page;
}

/** Loudness (RMS) of the exported file's sound in 0.5 s windows, and its length. */
async function measure(page: Page, b64: string): Promise<{ duration: number; rms: number[] }> {
  return page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const buf = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(bytes.buffer);
    const ch = buf.getChannelData(0);
    const win = Math.round(buf.sampleRate / 2);
    const rms: number[] = [];
    for (let i = 0; i + win <= ch.length; i += win) {
      let s = 0;
      for (let k = i; k < i + win; k++) s += ch[k]! ** 2;
      rms.push(Math.sqrt(s / win));
    }
    return { duration: buf.duration, rms };
  }, b64);
}

async function exportFile(page: Page, format: 'WebM' | 'MP4'): Promise<string> {
  await page.getByRole('button', { name: 'Export / Convert' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export recording' });
  await dialog.getByRole('radio', { name: format }).click();
  const dl = page.waitForEvent('download', { timeout: 120_000 });
  await dialog.getByRole('button', { name: 'Export & download' }).click();
  const file = await dl;
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  return readFileSync((await file.path())!).toString('base64');
}

test('upload an audio file and record a voice-over on a silent video; both are mixed into the export', async ({ context, extPage, extensionId }) => {
  test.setTimeout(240_000);
  const page = await openVideo(context, extPage, extensionId);
  await page.getByRole('tab', { name: 'Audio' }).click();

  // Upload a 1 s tone at 1 s.
  await page.evaluate(() => { const v = document.querySelector('video')!; v.currentTime = 1; });
  await expect(page.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-valuenow', '1');
  await page.getByLabel('Audio file').setInputFiles({ name: 'tone.wav', mimeType: 'audio/wav', buffer: toneWav() });
  await expect(page.getByRole('slider', { name: 'tone time' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Audio (1)' })).toBeVisible();

  // Export: the silent video now has sound only where the tone is.
  const withTone = await measure(page, await exportFile(page, 'WebM'));
  // As long as the video (Playwright's recordings vary in length).
  const videoLen = await page.evaluate(() => document.querySelector('video')!.duration);
  expect(Math.abs(withTone.duration - videoLen)).toBeLessThan(0.2);
  expect(withTone.rms[1]!).toBeLessThan(0.01); // 0.5 – 1 s: silence
  expect(withTone.rms[2]!).toBeGreaterThan(0.2); // 1 – 2 s: the tone
  expect(withTone.rms[3]!).toBeGreaterThan(0.2);
  expect(withTone.rms[4]!).toBeLessThan(0.01); // 2 – 2.5 s: silence again

  // MP4 works too.
  const mp4 = await measure(page, await exportFile(page, 'MP4'));
  expect(mp4.rms[2]!).toBeGreaterThan(0.2);

  // Undo removes the clip; redo brings it back.
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('slider', { name: 'tone time' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(page.getByRole('slider', { name: 'tone time' })).toBeVisible();

  // Voice-over from 0 s with the (fake) microphone; it stops when the video is paused.
  await page.evaluate(() => { const v = document.querySelector('video')!; v.currentTime = 0; });
  await page.getByRole('button', { name: 'Record voice-over' }).click();
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'Stop recording' }).click();
  await expect(page.getByRole('slider', { name: 'Voice-over 1 time' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('tab', { name: 'Audio (2)' })).toBeVisible();

  // Saved with the recording: still there after reloading the page.
  await page.waitForTimeout(800);
  await page.reload();
  await expect(page.getByRole('slider', { name: 'Voice-over 1 time' })).toBeVisible();
  await expect(page.getByRole('slider', { name: 'tone time' })).toBeVisible();

  // A silent video offers "Added audio only" by default; the voice-over is in the export.
  await page.getByRole('button', { name: 'Export / Convert' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export recording' });
  await expect(dialog.getByRole('radio', { name: /^Added audio only/ })).toBeChecked();
  await page.keyboard.press('Escape');
  const voice = await measure(page, await exportFile(page, 'WebM'));
  expect(Math.max(...voice.rms.slice(0, 2))).toBeGreaterThan(0.005); // the voice-over at the start
});

test('added audio is mixed into a video that has sound; the recording’s volume and "Recording only" apply', async ({ context, extPage, extensionId }) => {
  test.setTimeout(240_000);
  // A video whose own sound is a tone from 1 s to 2 s (made with the feature itself).
  const first = await openVideo(context, extPage, extensionId);
  await first.getByRole('tab', { name: 'Audio' }).click();
  await first.evaluate(() => { document.querySelector('video')!.currentTime = 1; });
  await expect(first.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-valuenow', '1');
  await first.getByLabel('Audio file').setInputFiles({ name: 'tone.wav', mimeType: 'audio/wav', buffer: toneWav() });
  await expect(first.getByRole('slider', { name: 'tone time' })).toBeVisible();
  const withSound = await exportFile(first, 'WebM');
  await first.close();
  await extPage.evaluate(
    (b64) =>
      new Promise<void>((resolve, reject) => {
        const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'video/webm' });
        const req = indexedDB.open('glint-capture');
        req.onsuccess = () => {
          const tx = req.result.transaction(['captures', 'blobs'], 'readwrite');
          tx.objectStore('captures').put({ id: 'v_mix', kind: 'video', name: 'Sound.webm', mimeType: 'video/webm', size: blob.size, width: 640, height: 360, createdAt: Date.now(), updatedAt: Date.now(), audio: { microphone: true, system: false } });
          tx.objectStore('blobs').put(blob, 'v_mix');
          tx.oncomplete = () => { req.result.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
      }),
    withSound,
  );
  const page = await context.newPage();
  await page.setViewportSize({ width: 1500, height: 950 });
  await page.goto(`chrome-extension://${extensionId}/video.html?id=v_mix`);
  await page.getByRole('tab', { name: 'Audio' }).click();
  // A half-second tone at the start.
  await page.getByLabel('Audio file').setInputFiles({ name: 'beep.wav', mimeType: 'audio/wav', buffer: toneWav(0.5) });
  await expect(page.getByRole('slider', { name: 'beep time' })).toBeVisible();

  // Recording + added (the default): both tones.
  const mixed = await measure(page, await exportFile(page, 'WebM'));
  expect(mixed.rms[0]!).toBeGreaterThan(0.2);
  expect(mixed.rms[1]!).toBeLessThan(0.02);
  expect(mixed.rms[2]!).toBeGreaterThan(0.2);

  // Recording only: just the video's own tone.
  await page.getByRole('button', { name: 'Export / Convert' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export recording' });
  await expect(dialog.getByRole('radio', { name: /^Recording \+ added/ })).toBeChecked();
  await dialog.getByRole('radio', { name: /^Recording only/ }).click();
  await dialog.getByRole('radio', { name: 'WebM' }).click();
  const dl = page.waitForEvent('download', { timeout: 120_000 });
  await dialog.getByRole('button', { name: 'Export & download' }).click();
  const only = await measure(page, readFileSync((await (await dl).path())!).toString('base64'));
  expect(only.rms[0]!).toBeLessThan(0.02);
  expect(only.rms[2]!).toBeGreaterThan(0.2);
  await expect(dialog).toBeHidden({ timeout: 20_000 });

  // The recording's own sound at 0 %: only the added tone is left.
  await page.getByRole('slider', { name: 'Volume of the recording’s own sound' }).fill('0');
  await page.getByRole('button', { name: 'Export / Convert' }).click();
  await dialog.getByRole('radio', { name: /^Recording \+ added/ }).click();
  await dialog.getByRole('radio', { name: 'WebM' }).click();
  const dl2 = page.waitForEvent('download', { timeout: 120_000 });
  await dialog.getByRole('button', { name: 'Export & download' }).click();
  const quiet = await measure(page, readFileSync((await (await dl2).path())!).toString('base64'));
  expect(quiet.rms[0]!).toBeGreaterThan(0.2);
  expect(quiet.rms[2]!).toBeLessThan(0.02);
});
