import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const hasFlag = name => args.includes(name);

const BASE_URL = flag('--url', process.env.TEST_URL || 'http://127.0.0.1:5181');
const OUT_PATH = flag('--out', 'performance/gpu-profile.json');
const ONLY = flag('--only', 'all'); // all | test1 | test2 | test3 | nsys-sparse | nsys-dense
const WARMUP = Number(flag('--warmup', ONLY.startsWith('nsys-') ? '15' : '30'));
const SAMPLES = Number(flag('--samples', ONLY.startsWith('nsys-') ? '20' : '120'));
const LIFECYCLE_FRAMES = Number(flag('--lifecycle-frames', '360'));
const LIFECYCLE_GRID = Number(flag('--lifecycle-grid', '512'));
const ALLOW_SOFTWARE = hasFlag('--allow-software');
const NSYS_FLAGS = hasFlag('--nsys-flags') || process.env.NSYS_CAPTURE === '1';

function tryExec(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function summarize(values) {
  if (!values.length) return { samples: 0, median: 0, p95: 0, p99: 0, mean: 0, min: 0, max: 0 };
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((acc, v) => acc + v, 0) / s.length;
  const pick = q => s[Math.min(s.length - 1, Math.floor(s.length * q))];
  return {
    samples: s.length,
    median: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    mean,
    min: s[0],
    max: s[s.length - 1],
  };
}

function aggregateFrames(frames, gridSize) {
  const stages = {};
  for (const key of ['bristle', 'deposit', 'compact', 'simulate', 'render']) {
    stages[key] = summarize(frames.map(f => f.stages[key]));
  }
  const totalGpu = summarize(frames.map(f => f.totalGpuMs));
  const stagesSum = summarize(frames.map(f => f.stagesSumMs));
  const interPass = summarize(frames.map(f => f.interPassMs));
  const wall = summarize(frames.map(f => f.wallMs));
  const cpuEncode = summarize(frames.map(f => f.cpuEncodeMs));
  const activeTiles = summarize(frames.map(f => f.activeTiles));
  const tileCount = frames[0]?.tileCount ?? (gridSize / 8) ** 2;
  const substeps = frames[0]?.substeps ?? 1;
  const activeFraction = tileCount > 0 ? activeTiles.median / tileCount : 0;

  // Compulsory state traffic: 1 read + 1 write of 48-byte Cell per active cell per substep (8 depth layers).
  const activeCellsPerSubstep = activeTiles.median * 64 * 8;
  const bytesPerStep = activeCellsPerSubstep * 96 * substeps;
  const simSec = stages.simulate.median / 1000;
  const effectiveBandwidthGBs = simSec > 0 ? bytesPerStep / simSec / 1e9 : 0;

  return {
    tileCount,
    substeps,
    activeTiles,
    activeFraction,
    totalGpu,
    stagesSum,
    interPass,
    wall,
    cpuEncode,
    stages,
    effectiveBandwidthGBs,
    canvas: frames[0]?.canvas ?? [0, 0],
  };
}

function getNvidiaSmi() {
  const out = tryExec('nvidia-smi', [
    '--query-gpu=name,driver_version,memory.total,clocks.gr,clocks.mem,temperature.gpu,power.draw',
    '--format=csv,noheader',
  ]);
  return out || null;
}

function launchArgs() {
  const base = ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--ignore-gpu-blocklist'];
  if (process.platform === 'linux') {
    base.push('--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-gpu-sandbox');
    if (NSYS_FLAGS) base.push('--no-sandbox');
  }
  return base;
}

async function openContext(browser, { grid = 512, dense = false }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  const url = new URL(BASE_URL);
  url.searchParams.set('test', '');
  if (grid === 1024) url.searchParams.set('grid', '1024');
  if (dense) url.searchParams.set('dense', '');

  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.inkTest || document.querySelector('#status')?.dataset.error), { timeout: 30000 });
  const statusErr = await page.locator('#status').getAttribute('data-error');
  if (statusErr) {
    const msg = await page.locator('#status').textContent();
    throw new Error(`App reported WebGPU error (${url.href}): ${msg}${errors.length ? ' | ' + errors.join('; ') : ''}`);
  }
  await page.evaluate(() => inkTest.pause());
  const hw = await page.evaluate(() => ({
    vendor: inkTest.hardware.vendor,
    architecture: inkTest.hardware.architecture,
    device: inkTest.hardware.device,
    description: inkTest.hardware.description,
    isFallbackAdapter: Boolean(inkTest.hardware.isFallbackAdapter),
  }));
  const cfg = await page.evaluate(() => inkTest.configuration);
  assert.deepEqual(cfg.grid, [grid, grid, 8], `Expected grid ${grid}`);
  assert.equal(cfg.dense, dense, `Expected dense=${dense}`);

  const desc = `${hw.vendor} ${hw.architecture} ${hw.description}`.toLowerCase();
  if (!ALLOW_SOFTWARE && (hw.isFallbackAdapter || desc.includes('swiftshader') || desc.includes('llvmpipe'))) {
    throw new Error(`Software WebGPU adapter detected (${JSON.stringify(hw)}). Pass --allow-software to override.`);
  }
  return { page, errors, hw, cfg };
}

/**
 * Seed a deterministic rectangular wet region covering approximately `targetFraction` of the sheet.
 * Uses slow drying so the active tile fraction stays stable during steady-state benchmarking.
 */
async function seedCoverage(page, grid, targetFraction, extraParams = {}) {
  await page.evaluate(({ grid, targetFraction, extraParams }) => {
    inkTest.bristles.enable(false);
    inkTest.color('#0e1116');
    const radius = Math.max(6, Math.round(grid * 0.024));
    inkTest.params({
      diffusion: 0.12,
      absorption: 0.02,
      settling: 0.2,
      waterLoad: 6,
      radius,
      roughness: 0.5,
      thickness: 0.15,
      dryness: 0,
      drip: 0,
      dripThreshold: 3.5,
      ...extraParams,
    });
    inkTest.clear();

    if (targetFraction >= 0.99) {
      const rows = 28;
      for (let r = 0; r < rows; r++) {
        const y = (r + 0.5) / rows;
        inkTest.stroke(0.99, y, 0.01, y, 0.08);
      }
    } else if (targetFraction <= 0.08) {
      inkTest.stroke(0.75, 0.5, 0.25, 0.5, 0.08);
    } else {
      const side = Math.sqrt(targetFraction);
      const lo = 0.5 - side * 0.48;
      const hi = 0.5 + side * 0.48;
      const rows = Math.max(2, Math.round(side * 24));
      for (let r = 0; r < rows; r++) {
        const y = lo + ((r + 0.5) / rows) * (hi - lo);
        inkTest.stroke(hi, y, lo, y, 0.08);
      }
    }
  }, { grid, targetFraction, extraParams });
  await page.evaluate(() => inkTest.step(1));
}

async function runSteadyBenchmark(page, { grid, warmup, samples, perFrameAction = 'none' }) {
  const before = await page.evaluate(() => inkTest.read());
  const frames = await page.evaluate(async ({ warmup, samples, perFrameAction }) => {
    const out = [];
    const total = warmup + samples;
    for (let i = 0; i < total; i++) {
      if (perFrameAction === 'round-stroke') {
        const t = (i % 60) / 60;
        const x = 0.2 + 0.6 * t;
        inkTest.stroke(x + 0.01, 0.5, x, 0.5, 1 / 60);
      } else if (perFrameAction === 'bristle-stress') {
        if (i % 30 === 0) inkTest.bristles.begin();
        const t = (i % 30) / 30;
        const x0 = 0.15 + 0.65 * t;
        const x1 = Math.min(0.88, x0 + 0.045);
        const y0 = 0.35 + 0.3 * Math.sin(t * Math.PI * 2);
        const y1 = 0.35 + 0.3 * Math.sin((t + 1 / 30) * Math.PI * 2);
        inkTest.bristles.stroke(x1, y1, x0, y0, 1 / 60);
      }
      const res = await inkTest.profileFrame(1);
      if (i >= warmup) out.push(res);
    }
    return out;
  }, { warmup, samples, perFrameAction });
  const after = await page.evaluate(() => inkTest.read());
  assert.equal(before.invalid, 0, 'Invalid cells before benchmark');
  assert.equal(after.invalid, 0, 'Invalid cells after benchmark');
  const pigmentDrift = perFrameAction === 'none' && before.pigment > 0
    ? Math.abs(after.pigment / before.pigment - 1)
    : 0;
  if (perFrameAction === 'none') {
    assert(pigmentDrift < 1e-4, `Pigment conservation drift too large: ${pigmentDrift}`);
  }
  return {
    summary: aggregateFrames(frames, grid),
    wetCellsBefore: before.wet,
    wetCellsAfter: after.wet,
    pigmentBefore: before.pigment,
    pigmentAfter: after.pigment,
    pigmentDrift,
  };
}

async function runTest1(browser) {
  console.log('\n=== Test 1: Wet-Tile Optimization Scaling (Sparse vs. Dense) ===');
  const coverages = [0.05, 0.25, 0.75, 1.0];
  const results = [];

  for (const grid of [512, 1024]) {
    for (const dense of [false, true]) {
      const { page, errors, hw } = await openContext(browser, { grid, dense });
      try {
        for (const targetCoverage of coverages) {
          await seedCoverage(page, grid, targetCoverage);
          const run = await runSteadyBenchmark(page, { grid, warmup: WARMUP, samples: SAMPLES, perFrameAction: 'none' });
          assert.deepEqual(errors, [], `Browser errors in Test 1: ${errors.join('; ')}`);
          const pct = (run.summary.activeFraction * 100).toFixed(1);
          console.log(
            `  grid=${grid} mode=${dense ? 'dense ' : 'sparse'} target=${Math.round(targetCoverage * 100)}% ` +
            `actual=${pct}% | total=${run.summary.totalGpu.median.toFixed(3)} ms ` +
            `(compact=${run.summary.stages.compact.median.toFixed(3)}, sim=${run.summary.stages.simulate.median.toFixed(3)}, ` +
            `render=${run.summary.stages.render.median.toFixed(3)}) | BW=${run.summary.effectiveBandwidthGBs.toFixed(1)} GB/s`
          );
          results.push({
            id: `t1_${grid}_${dense ? 'dense' : 'sparse'}_${Math.round(targetCoverage * 100)}`,
            grid,
            dense,
            targetCoverage,
            hardware: hw,
            ...run,
          });
        }
      } finally {
        await page.close();
      }
    }
  }
  return results;
}

async function runTest2(browser) {
  console.log('\n=== Test 2: Pipeline Stage Bottleneck Stress ===');
  const cases = [
    { id: 'baseline_512_sparse', label: 'Baseline (512, Sparse)', grid: 512, dense: false, kind: 'baseline' },
    { id: 'max_bristles_512_sparse', label: 'Max Bristles (1024 hairs, 512)', grid: 512, dense: false, kind: 'bristles' },
    { id: 'substeps_512_sparse', label: 'Thin+Drip Substeps (512, Sparse)', grid: 512, dense: false, kind: 'substeps' },
    { id: 'substeps_512_dense', label: 'Thin+Drip Substeps (512, Dense)', grid: 512, dense: true, kind: 'substeps' },
    { id: 'highres_1024_sparse', label: 'High-Res 1024 (25% wet, Sparse)', grid: 1024, dense: false, kind: 'highres' },
    { id: 'highres_1024_dense', label: 'High-Res 1024 (Dense)', grid: 1024, dense: true, kind: 'highres' },
  ];

  const results = [];
  for (const c of cases) {
    const { page, errors, hw } = await openContext(browser, { grid: c.grid, dense: c.dense });
    try {
      let perFrameAction = 'round-stroke';
      if (c.kind === 'baseline' || c.kind === 'highres') {
        await seedCoverage(page, c.grid, 0.25, { thickness: 0.15, drip: 0, roughness: 0.75 });
        perFrameAction = 'round-stroke';
      } else if (c.kind === 'bristles') {
        await page.evaluate(() => {
          inkTest.params({ diffusion: 0.18, absorption: 0.65, settling: 1.1, waterLoad: 5, radius: 10, roughness: 0.5, thickness: 0.15, dryness: 0.1, drip: 0, dripThreshold: 3.5 });
          inkTest.color('#0e1116');
          inkTest.clear();
          inkTest.bristles.enable(true);
          inkTest.bristles.setParams({ bristleCount: 1024, bristleRadius: 3.0, deformation: 0.8, pressure: 0.6, depletion: 0.1, wetness: 1.0 });
          inkTest.bristles.begin();
        });
        perFrameAction = 'bristle-stress';
      } else if (c.kind === 'substeps') {
        await seedCoverage(page, c.grid, 0.25, { thickness: 0.05, drip: 1.0, dripThreshold: 1.5, waterLoad: 8, roughness: 0.75 });
        perFrameAction = 'none';
      }

      const run = await runSteadyBenchmark(page, { grid: c.grid, warmup: WARMUP, samples: SAMPLES, perFrameAction });
      assert.deepEqual(errors, [], `Browser errors in Test 2 (${c.id}): ${errors.join('; ')}`);
      const s = run.summary.stages;
      console.log(
        `  ${c.label.padEnd(36)} | total=${run.summary.totalGpu.median.toFixed(3)} ms (p95=${run.summary.totalGpu.p95.toFixed(3)}) ` +
        `| bristle=${s.bristle.median.toFixed(3)} dep=${s.deposit.median.toFixed(3)} cmp=${s.compact.median.toFixed(3)} ` +
        `sim=${s.simulate.median.toFixed(3)} ren=${s.render.median.toFixed(3)} | substeps=${run.summary.substeps}`
      );
      results.push({ ...c, hardware: hw, ...run });
    } finally {
      await page.close();
    }
  }
  return results;
}

async function runTest3(browser) {
  console.log(`\n=== Test 3: ${LIFECYCLE_FRAMES}-Frame Calligraphy Lifecycle (Sparse vs. Dense, grid=${LIFECYCLE_GRID}) ===`);
  const modes = {};

  for (const dense of [false, true]) {
    const modeName = dense ? 'dense' : 'sparse';
    const { page, errors, hw } = await openContext(browser, { grid: LIFECYCLE_GRID, dense });
    try {
      // Warm up pipelines before clearing for the deterministic session.
      await page.evaluate(async () => {
        inkTest.bristles.enable(true);
        inkTest.bristles.setParams({ bristleCount: 512, bristleRadius: 1.2, deformation: 0.5, pressure: 0.4, depletion: 0.15, wetness: 1.0 });
        inkTest.params({ diffusion: 0.18, absorption: 1.4, settling: 1.2, waterLoad: 6, radius: 9, roughness: 0.6, thickness: 0.15, dryness: 0.05, drip: 0.6, dripThreshold: 2.5 });
        inkTest.color('#0e1116');
        inkTest.clear();
        for (let i = 0; i < 15; i++) {
          inkTest.bristles.stroke(0.3 + i * 0.01, 0.5, 0.29 + i * 0.01, 0.5, 1 / 60);
          await inkTest.profileFrame(1);
        }
        inkTest.clear();
        await inkTest.step(1);
      });

      const frames = await page.evaluate(async ({ totalFrames }) => {
        const out = [];
        // 4 deterministic calligraphic strokes over frames 0..119 (first 2 seconds).
        const strokes = [
          { start: 0, end: 29, fn: t => [0.22 + 0.56 * t, 0.28 + 0.06 * Math.sin(t * Math.PI * 2)] },
          { start: 30, end: 59, fn: t => [0.50 + 0.04 * Math.sin(t * Math.PI), 0.22 + 0.56 * t] },
          { start: 60, end: 89, fn: t => [0.26 + 0.48 * t, 0.72 - 0.36 * t + 0.05 * Math.sin(t * Math.PI * 3)] },
          { start: 90, end: 119, fn: t => [0.28 + 0.44 * t, 0.42 + 0.34 * t] },
        ];
        let prev = null;
        for (let f = 0; f < totalFrames; f++) {
          const st = strokes.find(s => f >= s.start && f <= s.end);
          if (st) {
            const t = (f - st.start) / Math.max(1, st.end - st.start);
            const pt = st.fn(t);
            if (f === st.start) {
              inkTest.bristles.begin();
              inkTest.bristles.stroke(pt[0], pt[1], pt[0], pt[1], 1 / 60);
            } else {
              inkTest.bristles.stroke(pt[0], pt[1], prev[0], prev[1], 1 / 60);
            }
            prev = pt;
          } else {
            prev = null;
          }
          const rec = await inkTest.profileFrame(1);
          out.push({
            frame: f,
            timeSec: f / 60,
            totalGpuMs: rec.totalGpuMs,
            wallMs: rec.wallMs,
            cpuEncodeMs: rec.cpuEncodeMs,
            stages: rec.stages,
            activeTiles: rec.activeTiles,
            tileCount: rec.tileCount,
          });
        }
        return out;
      }, { totalFrames: LIFECYCLE_FRAMES });

      const finalState = await page.evaluate(() => inkTest.read());
      assert.equal(finalState.invalid, 0, `Invalid cells in Test 3 (${modeName})`);
      assert.deepEqual(errors, [], `Browser errors in Test 3 (${modeName}): ${errors.join('; ')}`);

      const cumulativeGpuMs = frames.reduce((acc, f) => acc + f.totalGpuMs, 0);
      const peakActivePct = Math.max(...frames.map(f => (f.activeTiles / f.tileCount) * 100));
      const endActivePct = (frames[frames.length - 1].activeTiles / frames[frames.length - 1].tileCount) * 100;
      console.log(
        `  mode=${modeName.padEnd(6)} | cumulativeGPU=${cumulativeGpuMs.toFixed(1)} ms ` +
        `| median=${summarize(frames.map(f => f.totalGpuMs)).median.toFixed(3)} ms ` +
        `| peakActive=${peakActivePct.toFixed(1)}% -> endActive=${endActivePct.toFixed(1)}% ` +
        `| finalPigment=${finalState.pigment.toFixed(2)}`
      );

      modes[modeName] = {
        grid: LIFECYCLE_GRID,
        dense,
        hardware: hw,
        cumulativeGpuMs,
        totalGpuSummary: summarize(frames.map(f => f.totalGpuMs)),
        peakActivePct,
        endActivePct,
        finalPigment: finalState.pigment,
        finalWetCells: finalState.wet,
        frames,
      };
    } finally {
      await page.close();
    }
  }

  const pigmentRelDiff = Math.abs(modes.sparse.finalPigment - modes.dense.finalPigment) / Math.max(1e-9, modes.dense.finalPigment);
  assert(pigmentRelDiff < 1e-3, `Sparse vs. Dense pigment mismatch: ${pigmentRelDiff}`);
  const gpuTimeSavedMs = modes.dense.cumulativeGpuMs - modes.sparse.cumulativeGpuMs;
  const gpuTimeSavedPct = modes.dense.cumulativeGpuMs > 0 ? (gpuTimeSavedMs / modes.dense.cumulativeGpuMs) * 100 : 0;
  console.log(`  => Cumulative GPU time saved: ${gpuTimeSavedMs.toFixed(1)} ms (${gpuTimeSavedPct.toFixed(1)}%), pigment rel diff=${pigmentRelDiff.toExponential(2)}`);

  return {
    grid: LIFECYCLE_GRID,
    totalFrames: LIFECYCLE_FRAMES,
    gpuTimeSavedMs,
    gpuTimeSavedPct,
    pigmentRelDiff,
    ...modes,
  };
}

async function runNsysTarget(browser, dense) {
  console.log(`\n=== Nsight Systems Targeted Capture: 1024 ${dense ? 'Dense' : 'Sparse (25% wet)'} ===`);
  const { page, errors, hw } = await openContext(browser, { grid: 1024, dense });
  try {
    await seedCoverage(page, 1024, 0.25, { thickness: 0.15, drip: 0, roughness: 0.75 });
    const run = await runSteadyBenchmark(page, { grid: 1024, warmup: WARMUP, samples: SAMPLES, perFrameAction: 'round-stroke' });
    assert.deepEqual(errors, [], `Browser errors in nsys capture: ${errors.join('; ')}`);
    console.log(
      `  Captured ${SAMPLES} frames | total=${run.summary.totalGpu.median.toFixed(3)} ms ` +
      `| active=${(run.summary.activeFraction * 100).toFixed(1)}%`
    );
    return { grid: 1024, dense, hardware: hw, ...run };
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({
  channel: process.platform === 'linux' ? 'chromium' : 'chrome',
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: launchArgs(),
});

try {
  const nvidiaSmiBefore = getNvidiaSmi();
  const payload = {
    date: new Date().toISOString(),
    commit: tryExec('git', ['rev-parse', '--short', 'HEAD']),
    workingTree: tryExec('git', ['status', '--short']),
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    browser: browser.version(),
    nvidiaSmiBefore,
    config: { only: ONLY, warmup: WARMUP, samples: SAMPLES, lifecycleFrames: LIFECYCLE_FRAMES, lifecycleGrid: LIFECYCLE_GRID },
  };

  if (ONLY === 'all' || ONLY === 'test1') payload.test1 = await runTest1(browser);
  if (ONLY === 'all' || ONLY === 'test2') payload.test2 = await runTest2(browser);
  if (ONLY === 'all' || ONLY === 'test3') payload.test3 = await runTest3(browser);
  if (ONLY === 'nsys-sparse') payload.nsys = await runNsysTarget(browser, false);
  if (ONLY === 'nsys-dense') payload.nsys = await runNsysTarget(browser, true);

  payload.nvidiaSmiAfter = getNvidiaSmi();

  await mkdir(dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, JSON.stringify(payload, null, 2));
  console.log(`\nSaved benchmark output to ${OUT_PATH}`);
} finally {
  await browser.close();
}
