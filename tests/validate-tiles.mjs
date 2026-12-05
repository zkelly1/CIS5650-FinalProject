// Sparse tile simulation: must match the dense oracle (?dense) bit for bit.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const base = process.env.TEST_URL || 'http://127.0.0.1:5173';
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling'] });
const errors = [];
async function open(query) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !m.text().includes('404')) errors.push(m.text()); });
  await page.goto(`${base}/?test${query}`);
  await page.waitForFunction(() => window.inkTest || document.querySelector('#status').dataset.error);
  assert.equal(await page.locator('#status').getAttribute('data-error'), null, await page.locator('#status').textContent());
  await page.evaluate(() => { inkTest.pause(); inkTest.clear(); });
  return page;
}
try {
  const sparse = await open(''), dense = await open('&dense');
  const N = await sparse.evaluate(() => inkTest.configuration.grid[0]), T = 8;
  const both = (fn, arg) => Promise.all([sparse.evaluate(fn, arg), dense.evaluate(fn, arg)]);
  // Steps both pages, then checks sparse == dense and returns the sparse state.
  async function check(steps, label) {
    await both(n => inkTest.step(n), steps);
    const [a, b] = await both(() => inkTest.stateHash());
    assert.equal(a, b, `${label}: sparse matches dense`);
    const state = await sparse.evaluate(() => inkTest.read());
    assert.equal(state.invalid, 0, `${label}: valid state`);
    return state;
  }

  // 1. Strokes crossing tile boundaries: a row across two tile edges, a dot on a tile corner, a bristle stroke.
  await both(({ N, T }) => {
    inkTest.stroke((5 * T + 20) / N, .3, (5 * T - 3) / N, .3, 1 / 30);
    inkTest.stroke(.5, .5);
    inkTest.bristles.begin();
    for (let i = 1; i <= 10; i++) inkTest.bristles.stroke(.7 + i * .01, (40 * T) / N, .7 + (i - 1) * .01, (40 * T) / N, 1 / 60);
  }, { N, T });
  const start = await check(1, 'boundary step 1');
  assert(await sparse.evaluate(() => inkTest.activeTiles()) > 0, 'Strokes activate tiles');
  for (const [steps, label] of [[29, 'boundary step 30'], [210, 'boundary step 240']]) {
    const s = await check(steps, label);
    assert(Math.abs(s.pigment / start.pigment - 1) < 1e-4, `${label}: pigment conserved`);
  }

  // 2. Tiles dry out: no active tiles, both buffers agree, and further steps change nothing.
  const dry = await check(1200, 'dried');
  assert.equal(dry.water, 0, 'Sheet dried');
  assert.equal(await sparse.evaluate(() => inkTest.activeTiles()), 0, 'Dry sheet has no active tiles');
  const hash = await sparse.evaluate(() => inkTest.stateHash());
  assert.equal(await sparse.evaluate(() => inkTest.stateHash(true)), hash, 'Both ping-pong buffers hold the dry state');
  await sparse.evaluate(() => inkTest.step(11));
  assert.equal(await sparse.evaluate(() => inkTest.stateHash()), hash, 'Idle tiles are preserved');

  // 3. New ink on dry areas: a dry-brush dot far away (settled-only change) and a wet dot over old ink.
  const far = await sparse.evaluate(() => inkTest.sample(.5, .5));
  await both(() => {
    inkTest.params({ dryness: 1 }); inkTest.stroke(.15, .8);
    inkTest.params({ dryness: 0 }); inkTest.stroke((5 * 8 + 8) / inkTest.configuration.grid[0], .3);
  });
  await check(1, 'new ink step 1');
  const active = await sparse.evaluate(() => inkTest.activeTiles());
  // Two footprints of radius 8 * 1.5 span <= 4x4 tiles each, plus one ring woken by wet edges.
  assert(active > 0 && active <= 2 * 6 * 6, `Only tiles near new ink are active (${active})`);
  assert.deepEqual(await sparse.evaluate(() => inkTest.sample(.5, .5)), far, 'Untouched dry ink unchanged');
  await check(1200, 'new ink dried');
  assert.equal(await sparse.evaluate(() => inkTest.activeTiles()), 0, 'New ink dries out');
  assert.equal(await sparse.evaluate(() => inkTest.stateHash(true)), await sparse.evaluate(() => inkTest.stateHash()), 'Dry-brush ink reached both buffers');

  // 4. Sheet edge and corner tiles.
  await both(() => { inkTest.clear(); inkTest.stroke(0, 0); inkTest.stroke(1, 1); });
  const edge = await check(1, 'edge step 1');
  const edgeEnd = await check(240, 'edge step 240');
  assert(Math.abs(edgeEnd.pigment / edge.pigment - 1) < 1e-4, 'No pigment lost at sheet edges');

  assert.deepEqual(errors, []);
  console.log('Tile validation passed');
} finally { await browser.close(); }
