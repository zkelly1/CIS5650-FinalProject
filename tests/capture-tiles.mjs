// Captures frames for the wet-tile demo GIF (?tiles overlay). Run make-tiles-gif.py afterwards.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { demoLabel } from './demo-label.mjs';
const out = 'media/frames/tiles';
await rm(out, { recursive: true, force: true }); await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
const errors = []; page.on('pageerror', e => errors.push(e.message));
let frame = 0;
const labels = []; // per-frame caption for make-tiles-gif.py (the canvas capture excludes the page heading)
try {
  await page.goto((process.env.TEST_URL || 'http://127.0.0.1:5173') + '/?test&tiles');
  await page.waitForFunction(() => window.inkTest || document.querySelector('#status').dataset.error);
  assert.equal(await page.locator('#status').getAttribute('data-error'), null, await page.locator('#status').textContent());
  await page.evaluate(() => { inkTest.pause(); inkTest.clear(); inkTest.view(0, 0, 2.75); });
  const total = await page.evaluate(() => (inkTest.configuration.grid[0] / 8) ** 2);
  const capture = async title => {
    const active = await page.evaluate(() => inkTest.activeTiles());
    const detail = `Orange = simulated next step · ${active} / ${total} tiles (${(100 * active / total).toFixed(1)}%)`;
    await demoLabel(page, title, detail); labels.push({ title, detail });
    await page.evaluate(() => inkTest.render());
    await page.locator('#canvas').screenshot({ path: `${out}/${String(frame++).padStart(4, '0')}.png` });
  };
  const wave = (y, x0, x1, n) => Array.from({ length: n + 1 }, (_, i) => [x0 + (x1 - x0) * i / n, y + .06 * Math.sin(i / n * Math.PI * 2)]);
  // Draws a polyline a few segments per frame, stepping the simulation as it goes.
  const draw = async (points, title, per = 3) => {
    for (let i = 1; i < points.length; i += per) {
      await page.evaluate(seg => { for (let j = 1; j < seg.length; j++) inkTest.stroke(seg[j][0], seg[j][1], seg[j - 1][0], seg[j - 1][1], 1 / 30); return inkTest.step(2); },
        points.slice(i - 1, i + per));
      await capture(title);
    }
  };
  const wait = async (frames, steps, title) => { for (let i = 0; i < frames; i++) { await page.evaluate(n => inkTest.step(n), steps); await capture(title); } };
  const dryOut = async (steps, title) => {
    for (let i = 0; i < 200 && await page.evaluate(() => inkTest.activeTiles()); i++) { await page.evaluate(n => inkTest.step(n), steps); await capture(title); }
    assert.equal(await page.evaluate(() => inkTest.activeTiles()), 0, 'Sheet dried out');
  };

  await capture('Dry paper: no tiles simulated');
  await draw(wave(.35, .2, .8, 60), '1. A new stroke wakes only its tiles');
  await wait(25, 6, '2. Active tiles follow the spreading ink');
  await dryOut(24, '3. Dry tiles drop out of the simulation');
  await wait(10, 1, '4. Dry ink stays; nothing is simulated');
  await draw(wave(.6, .3, .7, 40).map(([x, y]) => [x, y + .05]), '5. New ink on dry paper wakes its tiles');
  await draw([[.5, .2], [.5, .8]].flatMap(([x, y], i, a) => i ? Array.from({ length: 31 }, (_, k) => [x, a[0][1] + (y - a[0][1]) * k / 30]) : []), '6. Crossing old ink: only new ink runs');
  await dryOut(24, '7. Everything dries; simulation goes idle');
  await wait(8, 1, '7. Everything dries; simulation goes idle');
  assert.deepEqual(errors, []);
  await writeFile(`${out}/labels.json`, JSON.stringify(labels));
  console.log(`${frame} frames in ${out}`);
} finally { await browser.close(); }
