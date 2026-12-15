import { test, expect } from './fixtures';
import { openStripes, stripes } from './redact-helpers';

/*
 * Remote Desktop report (1.1.6): hovering Desktop / Camera Only / This Tab / Custom Area in the
 * popup made the popup collapse to a tiny square. The cards show a hint tooltip after 350 ms; the
 * popup must survive the hint at the display scales a remote session uses.
 */
/** How many pixels of the editor canvas are not blank (a GPU reset leaves it all transparent). */
async function paintedPixels(page: import('@playwright/test').Page): Promise<number> {
  return page.evaluate(() => {
    const c = document.querySelector('canvas[aria-label="Screenshot canvas"]') as HTMLCanvasElement;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]! > 0) n++;
    return n;
  });
}

test('editor draws the picture again after Chrome resets its graphics', async ({ context, extensionId }) => {
  const editor = await context.newPage();
  await editor.goto(`chrome-extension://${extensionId}/editor.html?import=1`);
  const png = await editor.evaluate(async () => {
    const c = new OffscreenCanvas(320, 200);
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#4f8df7';
    ctx.fillRect(0, 0, 320, 200);
    return Array.from(new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer()));
  });
  await editor.locator('input[type="file"]').setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(png) });
  await expect(editor.getByRole('img', { name: 'Screenshot canvas' })).toBeVisible();
  await expect.poll(() => paintedPixels(editor)).toBeGreaterThan(1000);

  // What a GPU reset does to the canvas: its picture is gone, then Chrome gives the context back.
  await editor.evaluate(() => {
    const c = document.querySelector('canvas[aria-label="Screenshot canvas"]') as HTMLCanvasElement;
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
  });
  expect(await paintedPixels(editor)).toBe(0);
  await editor.evaluate(() => document.querySelector('canvas[aria-label="Screenshot canvas"]')!.dispatchEvent(new Event('contextrestored')));
  await expect.poll(() => paintedPixels(editor)).toBeGreaterThan(1000);

  // Same when the page comes back into view (another window or full screen was in front).
  await editor.evaluate(() => {
    const c = document.querySelector('canvas[aria-label="Screenshot canvas"]') as HTMLCanvasElement;
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  await expect.poll(() => paintedPixels(editor)).toBeGreaterThan(1000);
});

// Adding an image used to load the Flow Editor (a new page: blank, then drawn again). It now just
// joins the image list and is shown, in the same page.
test('adding an image stays in the editor and shows it (no new page)', async ({ context, extensionId }) => {
  test.setTimeout(120_000);
  const { editor } = await openStripes(context, extensionId);
  await editor.evaluate(() => { (window as unknown as { __same: boolean }).__same = true; });
  await editor.locator('input[type="file"]').last().setInputFiles({ name: 'two.png', mimeType: 'image/png', buffer: await stripes(editor) });
  await expect(editor.getByRole('button', { name: 'Open image 2' })).toBeVisible({ timeout: 15_000 });
  expect(editor.url()).toContain('/editor.html');
  expect(await editor.evaluate(() => (window as unknown as { __same?: boolean }).__same)).toBe(true);
  await expect(editor.getByRole('img', { name: 'Screenshot canvas' })).toBeVisible();
});

// Remote Desktop video: switching images in full screen showed the new editor small in a corner, then
// with the narrow-window controls, before it filled the screen. The editor of the image left behind
// now stays in front, as it was, for a moment; then only the new one is there.
test('switching images keeps the previous editor in front for a moment, then removes it', async ({ context, extensionId }) => {
  test.setTimeout(120_000);
  const { editor } = await openStripes(context, extensionId);
  await editor.locator('input[type="file"]').last().setInputFiles({ name: 'two.png', mimeType: 'image/png', buffer: await stripes(editor) });
  await expect(editor.getByRole('button', { name: 'Open image 2' })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => editor.locator('[data-editor-layer]').count()).toBe(1);
  await editor.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __layers: string[] }).__layers = seen;
    const t0 = performance.now();
    const tick = () => {
      seen.push([...document.querySelectorAll('[data-editor-layer]')].map((l) => (l as HTMLElement).dataset.editorLayer).join('+'));
      if (performance.now() - t0 < 1200) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await editor.getByRole('button', { name: 'Open image 1' }).click();
  await editor.waitForTimeout(1300);
  const seen = await editor.evaluate(() => (window as unknown as { __layers: string[] }).__layers);
  // The previous editor was kept (on top) for a few frames, never a frame without an editor.
  expect(seen.filter((s) => s === 'kept+current').length).toBeGreaterThanOrEqual(3);
  expect(seen.every((s) => s === 'current' || s === 'kept+current')).toBe(true);
  expect(seen[seen.length - 1]).toBe('current');
  // The one kept on top lets clicks through and was taken away; the open image answers keys.
  await expect(editor.locator('[data-editor-layer]')).toHaveCount(1);
  await expect(editor.getByRole('button', { name: 'Open image 1' })).toHaveAttribute('aria-current', /true|page/);
});

// Entering full screen: the picture is fitted to the new size in the same frame (it showed at the
// old zoom first, then jumped — the page "shook").
test('full screen on and off: the zoom changes in the same frame as the size', async ({ context, extensionId }) => {
  test.setTimeout(120_000);
  const { editor } = await openStripes(context, extensionId);
  await expect(editor.getByRole('textbox', { name: 'Zoom level' })).toHaveValue(/\d+%/);
  await editor.evaluate(() => {
    let f: Element | null = null;
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => f });
    Element.prototype.requestFullscreen = function (this: Element) {
      f = this;
      Object.assign((this as HTMLElement).style, { position: 'fixed', inset: '0', width: '100%', height: '100%', zIndex: '2147483647', margin: '0' });
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    };
    document.exitFullscreen = () => {
      const el = f as HTMLElement | null;
      f = null;
      if (el) Object.assign(el.style, { position: '', inset: '', width: '', height: '', zIndex: '', margin: '' });
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    };
    const seen: string[] = [];
    (window as unknown as { __frames: string[] }).__frames = seen;
    // What is drawn after each change of the picture area's size: read when the browser reports the
    // new size (after the editor's own size watcher, which was set up first), before it paints.
    const c = document.querySelector('canvas[aria-label="Screenshot canvas"]') as HTMLCanvasElement;
    const ws = c.closest('[class*="workspace"]') as HTMLElement;
    new ResizeObserver(() => {
      const zoom = (document.querySelector('input[aria-label="Zoom level"]') as HTMLInputElement | null)?.value;
      seen.push(`${ws.clientWidth}@${zoom}`);
    }).observe(ws);
  });
  const bar = editor.getByRole('group', { name: 'View' });
  await bar.getByRole('button', { name: 'Full screen' }).click();
  await editor.waitForTimeout(800);
  await bar.getByRole('button', { name: 'Exit full screen' }).click();
  await editor.waitForTimeout(800);
  const frames = await editor.evaluate(() => (window as unknown as { __frames: string[] }).__frames);
  // Each picture-area size was seen with one zoom only (no frame of a new size at the old zoom).
  const zoomsBySize = new Map<string, Set<string>>();
  for (const f of frames) {
    const [w, z] = f.split('@');
    zoomsBySize.set(w!, (zoomsBySize.get(w!) ?? new Set()).add(z!));
  }
  expect(frames.length).toBeGreaterThanOrEqual(2);
  for (const [w, zs] of zoomsBySize) expect([w, zs.size]).toEqual([w, 1]);
});

// The popup squeezed smaller than the hint (seen over Remote Desktop): the hint used to move back
// and forth between the window edges until React stopped with error #185 and the popup crashed.
test('popup smaller than the hint does not crash', async ({ context, extensionId }) => {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewportSize({ width: 380, height: 600 });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.getByRole('tab', { name: /Record/ }).click();
  for (const size of [{ width: 120, height: 60 }, { width: 380, height: 40 }, { width: 90, height: 600 }]) {
    await page.setViewportSize(size);
    for (const name of ['Desktop', 'Camera Only', 'This Tab', 'Custom Area']) {
      await page.getByRole('radio', { name }).hover();
      await page.waitForTimeout(700);
      await expect(page.getByRole('tooltip')).toBeVisible();
    }
  }
  await expect(page.getByRole('radio', { name: 'Desktop' })).toBeAttached();
  expect(errors).toEqual([]);
});

for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
  test(`popup survives card hints at ${scale * 100}% scale`, async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 380, height: 600 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 600, deviceScaleFactor: scale, mobile: false });
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    await page.getByRole('tab', { name: /Record/ }).click();
    for (const name of ['Desktop', 'Camera Only', 'This Tab', 'Custom Area']) {
      await page.getByRole('radio', { name }).hover();
      await page.waitForTimeout(900);
      await expect(page.getByRole('tooltip')).toBeVisible();
      await expect(page.getByRole('radio', { name: 'Desktop' })).toBeVisible();
    }
    expect(errors).toEqual([]);
  });
}
