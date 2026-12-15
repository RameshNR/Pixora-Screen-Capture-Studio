import { buildRecordingConfig } from '../../src/recording/services/config';
import { DEFAULT_SETTINGS } from '../../src/shared/constants/defaults';
import { expect, recordingState, send, test, waitForPage } from './fixtures';

// MediaRecorder emits no data in headless Chromium, so this runs headed (like recording.spec).
test.use({ headed: true });

test('area picker: bar at the top (clear of Chrome’s sharing bar), and the area can be moved and resized instead of drawn again', async ({ context, extPage }) => {
  const cfg = { ...buildRecordingConfig(DEFAULT_SETTINGS.recording, { mode: 'camera' }), countdownSeconds: 0, resolution: '720p' as const };
  await send(extPage, { target: 'background', type: 'recording/start', config: cfg, tabId: null });
  const recorder = await waitForPage(context, (u) => u.includes('/recorder.html'));
  await recorder.setViewportSize({ width: 1280, height: 800 });  await expect.poll(async () => (await recordingState(extPage)).status, { timeout: 20_000 }).toBe('recording');

  await send(extPage, { target: 'background', type: 'recording/region-select', purpose: 'highlight' });
  const picker = recorder.getByRole('dialog', { name: /Drag over the area to highlight/ });
  await expect(picker).toBeVisible();
  // The bar is at the top: Chrome's "is sharing your screen" bar sits at the bottom.
  const bar = (await picker.getByRole('button', { name: 'Highlight' }).boundingBox())!;
  expect(bar.y).toBeLessThan(120);
  // No full-screen button (removed on request); "Whole screen" is only for recording a custom area.
  await expect(picker.getByRole('button', { name: 'Full screen' })).toHaveCount(0);

  const area = (await picker.getByTestId('region-area').boundingBox())!;
  const sel = picker.getByTestId('region-selection');
  // Draw an area.
  const x0 = area.x + area.width * 0.2;
  const y0 = area.y + area.height * 0.2;
  await recorder.mouse.move(x0, y0);
  await recorder.mouse.down();
  await recorder.mouse.move(x0 + 200, y0 + 120, { steps: 5 });
  await recorder.mouse.up();
  const a = (await sel.boundingBox())!;
  expect(a.width).toBeGreaterThan(190);

  // Drag inside it: it moves (same size).
  await recorder.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await recorder.mouse.down();
  await recorder.mouse.move(a.x + a.width / 2 + 60, a.y + a.height / 2 + 30, { steps: 5 });
  await recorder.mouse.up();
  const b = (await sel.boundingBox())!;
  expect(Math.abs(b.x - (a.x + 60))).toBeLessThan(3);
  expect(Math.abs(b.y - (a.y + 30))).toBeLessThan(3);
  expect(Math.abs(b.width - a.width)).toBeLessThan(2);

  // Drag its bottom-right corner: it grows from there (top-left stays).
  await recorder.mouse.move(b.x + b.width - 1, b.y + b.height - 1);
  await recorder.mouse.down();
  await recorder.mouse.move(b.x + b.width + 80, b.y + b.height + 40, { steps: 5 });
  await recorder.mouse.up();
  const c = (await sel.boundingBox())!;
  expect(Math.abs(c.x - b.x)).toBeLessThan(3);
  expect(c.width).toBeGreaterThan(b.width + 70);
  expect(c.height).toBeGreaterThan(b.height + 30);

  // A click inside (no drag) keeps it.
  await recorder.mouse.click(c.x + c.width / 2, c.y + c.height / 2);
  expect(Math.abs((await sel.boundingBox())!.width - c.width)).toBeLessThan(2);

  await picker.getByRole('button', { name: 'Highlight' }).click();
  await expect(picker).toHaveCount(0);
  await expect.poll(async () => ((await recordingState(extPage)) as unknown as { effects: { highlight: boolean } }).effects.highlight).toBe(true);
  await send(extPage, { target: 'background', type: 'recording/command', command: 'cancel' });
});
