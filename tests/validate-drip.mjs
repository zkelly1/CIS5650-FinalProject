// Drips on a vertical sheet: excess surface water runs down the page.
// Run Vite on port 5181 (or set TEST_URL), then: node tests/validate-drip.mjs
// CHROME_ARGS adds browser flags, e.g. a software WebGPU adapter on machines without a GPU.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const args = ['--enable-unsafe-webgpu', ...(process.env.CHROME_ARGS?.split(' ').filter(Boolean) ?? [])];
const browser = await chromium.launch({ channel: 'chrome', headless: true, args });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto((process.env.TEST_URL || 'http://127.0.0.1:5181') + '/?test');
  await page.waitForFunction(() => window.inkTest);
  await page.evaluate(() => inkTest.pause());
  const grid = await page.evaluate(() => inkTest.configuration.grid[0]);

  // A wet brush held still, then left to run. Returns how far the face's ink moved down (cells).
  const flowing = { diffusion: .22, absorption: .3, settling: .4, waterLoad: 10, radius: 10, roughness: .3, dryness: 0 };
  async function dab(params, { layer = 0, dabs = 30, steps = 120 } = {}) {
    return page.evaluate(async ({ params, layer, dabs, steps, grid }) => {
      inkTest.params(params); inkTest.clear();
      for (let i = 0; i < dabs; i++) { inkTest.stroke(.5, .25, .5, .25, 1 / 60, layer); await inkTest.step(1); }
      const before = await inkTest.read();
      await inkTest.step(steps);
      const after = await inkTest.read();
      return { shift: (after.layers[layer].centerY - before.layers[layer].centerY) * grid,
        drift: Math.abs(after.pigment / before.pigment - 1), invalid: after.invalid };
    }, { params, layer, dabs, steps, grid });
  }
  const check = (name, result) => {
    assert.equal(result.invalid, 0, `${name}: finite, nonnegative state`);
    assert(result.drift < 1e-5, `${name}: pigment conserved (drift ${result.drift})`);
  };

  const off = await dab({ ...flowing, drip: 0 });
  check('drips off', off);
  assert(Math.abs(off.shift) < .5, `drips off: ink stays put (moved ${off.shift.toFixed(2)} cells)`);

  const on = await dab({ ...flowing, drip: .8, dripThreshold: 3.5 });
  check('drips on', on);
  assert(on.shift > 3, `drips on: wet ink runs down the page (moved ${on.shift.toFixed(2)} cells)`);

  const light = await dab({ ...flowing, waterLoad: 1, drip: .8, dripThreshold: 3.5 }, { dabs: 2 });
  check('below threshold', light);
  assert(Math.abs(light.shift) < .5, `below threshold: the paper holds the water (moved ${light.shift.toFixed(2)} cells)`);

  const back = await dab({ ...flowing, drip: .8, dripThreshold: 3.5 }, { layer: 7 });
  check('back face', back);
  assert(back.shift > 3, `back face: ink also runs down (moved ${back.shift.toFixed(2)} cells)`);

  // Drips belong to the sheet: restoring a brush preset keeps them.
  await page.evaluate(() => inkTest.params({ drip: .8, dripThreshold: 3.5 }));
  await page.locator('#reset-sliders').click();
  assert.equal(await page.locator('input[data-param="drip"]').inputValue(), '0.8', 'brush presets keep the drip setting');

  // Sessions record drips; sessions from before drips existed replay without them.
  const restored = await page.evaluate(async () => {
    const unzip = async blob => JSON.parse(await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text());
    const zip = data => new Response(new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
    const drip = () => document.querySelector('input[data-param="drip"]').value;
    const session = await unzip(await inkTest.history.exportBlob());
    const recorded = session.frames.some(f => f.settings?.ink.drip === .8);
    const legacy = structuredClone(session);
    for (const s of [legacy.initial, ...legacy.frames.flatMap(f => f.settings ? [f.settings] : [])]) {
      delete s.ink.drip; delete s.ink.dripThreshold;
    }
    await inkTest.history.importBlob(await zip(legacy));
    const legacyDrip = drip();
    await inkTest.history.importBlob(await zip(session));
    return { recorded, legacyDrip, currentDrip: drip() };
  });
  assert(restored.recorded, 'exported sessions include the drip setting');
  assert.equal(restored.legacyDrip, '0', 'older sessions replay without drips');
  assert.equal(restored.currentDrip, '0.8', 'imported sessions restore their drip setting');

  assert.deepEqual(errors, []);
  console.log(`PASS: drips off/on, threshold, back face, conservation, presets, sessions (moved ${on.shift.toFixed(1)} cells)`);
} finally { await browser.close(); }
