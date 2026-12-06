import { GRID_SIZE, DEPTH_LAYERS, CELL_FLOATS, STATE_BUFFER_BYTES, TILE_COUNT, shaderSource } from './gpu-grid';
import { absorptionFromHex } from './ink-color';
import depositCode from './deposit.wgsl?raw';
import simulateCode from './simulate.wgsl?raw';
import compactCode from './compact.wgsl?raw';

export interface InkParams {
  diffusion: number;  // water spread per step, max stable ~0.24
  absorption: number; // effective drying rate (1/s)
  settling: number;   // mobile pigment fixes to the paper (1/s)
  waterLoad: number;  // water deposited per unit of brush contact
  radius: number;     // brush core radius in grid cells
  thickness: number; // physical sheet thickness in millimeters
  roughness: number;  // 0 = uniform paper, 1 = strongly fibrous
  dryness: number;    // 0 = wet brush, 1 = dry brush, drier brush results in less ink settling in valleys on paper
  drip: number;       // vertical sheet: fraction of excess surface water that runs down per step (0 = no drips)
  dripThreshold: number; // surface water the paper holds before it starts to run
}
export const DEFAULT_PARAMS: InkParams = { diffusion: 0.18, absorption: 0.65, settling: 1.1, waterLoad: 5, radius: 8, roughness: 0, thickness: 0.15, dryness: 0, drip: 0, dripThreshold: 3.5 };
// Largest total runoff weight a cell can send per step (down + left + right), see simulate.wgsl.
const DRIP_DOWN_MAX = 1.5;
const DRIP_SIDE_MAX = 0.5;
const DRIP_OUTFLOW = DRIP_DOWN_MAX + 2 * DRIP_SIDE_MAX;

// Physical and numerical simulation constants.
const NOMINAL_FPS = 60;
const MAX_STROKE_DT_SEC = 0.1;
const VERTICAL_DIFFUSIVITY_MM2_S = 0.0012;
const MAX_LATERAL_OUTFLOW = 0.96; // 4 lateral neighbors * 0.24 max flux coeff
const MAX_SUBSTEP_OUTFLOW = 0.95; // stability margin (< 1.0) for positivity and conservation
const DEPOSIT_FEATHER_RATIO = 1.5;
const DEPOSIT_WORKGROUP_SIZE = 8;
const SIM_PARAM_BYTES = 32;
const DEPOSIT_UNIFORM_BYTES = 48;
const INDIRECT_ARGS_BYTES = 12;
const TIMESTAMP_BUFFER_BYTES = 16;
const BENCHMARK_WARMUP = 30;
const BENCHMARK_SAMPLES = 120;
const WET_CELL_THRESHOLD = 0.001;

// define some fiber parameters
//length of fiber strands in long direction (length)
const FIBER_LONG = 10;
//length of fiber stands in short direction (width)
const FIBER_SHORT = 2.5;
const WEIGHT_GRAIN = 0.3;
const WEIGHT_STREAK = 0.35;
//contrast of fiber compared to the rest of the paper
const FIBER_CONTRAST = 2.2;

//stretch noise across an axis to create fiber "streaks"
function makeStreakLayer(n: number, sx: number, sy: number, random: () => number) {
  const cols = Math.ceil(n / sx) + 2, rows = Math.ceil(n / sy) + 2;
  const lattice = Float32Array.from({ length: cols * rows }, () => random());
  return (px: number, py: number) => {
    const x = px / sx;
    const y = py / sy;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const u = fx * fx * (3 - 2 * fx);
    const v = fy * fy * (3 - 2 * fy);
    const a = lattice[y0 * cols + x0], b = lattice[y0 * cols + x0 + 1];
    const c = lattice[(y0 + 1) * cols + x0], d = lattice[(y0 + 1) * cols + x0 + 1];
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
}

// create streaks in 2 directions to create a crosshatched fiber pattern, similar to real paper
function makeFiberMap(n: number): Float32Array<ArrayBuffer> {
  // Fixed algorithm/seed are part of session format v1.
  let seed = 0x5650;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const horizontal = makeStreakLayer(n, FIBER_LONG, FIBER_SHORT, random);
  const vertical = makeStreakLayer(n, FIBER_SHORT, FIBER_LONG, random);
  const map = new Float32Array(new ArrayBuffer(n * n * 4));
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const f = WEIGHT_GRAIN * random()
      + WEIGHT_STREAK * horizontal(x, y)
      + WEIGHT_STREAK * vertical(x, y);
    map[y * n + x] = Math.min(1, Math.max(0, (f - 0.5) * FIBER_CONTRAST + 0.5));
  }
  return map;
}

// Box-blur radius (cells) of the height map that steers drips.
const RELIEF_RADIUS = 8;
// Separable box blur with clamped edges.
function smooth(map: Float32Array, n: number, radius: number): Float32Array<ArrayBuffer> {
  const pass = (src: Float32Array, dx: number, dy: number) => {
    const dst = new Float32Array(new ArrayBuffer(n * n * 4));
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = Math.min(n - 1, Math.max(0, x + k * dx)), sy = Math.min(n - 1, Math.max(0, y + k * dy));
        sum += src[sy * n + sx];
      }
      dst[y * n + x] = sum / (2 * radius + 1);
    }
    return dst;
  };
  return pass(pass(map, 1, 0), 0, 1);
}

export class InkSimulation {
  readonly size = GRID_SIZE;
  readonly buffers: GPUBuffer[];
  current = 0;
  params: InkParams = { ...DEFAULT_PARAMS };
  private deposit!: GPUComputePipeline;
  private simulate!: GPUComputePipeline;
  private compact!: GPUComputePipeline;
  private compactGroup!: GPUBindGroup;
  private groups: GPUBindGroup[] = [];
  private pending: number[][] = [];
  /** Optical absorption of the current ink (read by the bristle brush too). */
  absorption = absorptionFromHex('#0e1116');
  setColor(hex: string) { this.absorption = absorptionFromHex(hex); }
  private uniforms: GPUBuffer[] = [];
  private paramBuffer: GPUBuffer;
  /** Paper fibre/height map, GRID_SIZE^2 floats (read by the bristle brush too). */
  readonly fiberBuffer: GPUBuffer;
  /** Smoothed fibre/height map that steers drips; fine grain would scatter them. */
  private reliefBuffer: GPUBuffer;
  private reliefSource?: Float32Array; // map the relief buffer was last smoothed from
  private proceduralFiber = makeFiberMap(GRID_SIZE);
  /** Per tile: nonzero = simulate it next step. Set by simulate, deposits and the bristle resolve. */
  readonly tileFlags: GPUBuffer;
  private tileList: GPUBuffer;
  /** Indirect dispatch args (active tile count, 1, layers); readable for tests. */
  readonly tileArgs: GPUBuffer;
  constructor(readonly device: GPUDevice) {
    this.buffers = [0, 1].map(() => device.createBuffer({ size: STATE_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }));
    this.paramBuffer = device.createBuffer({ size: SIM_PARAM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.fiberBuffer = device.createBuffer({ size: GRID_SIZE * GRID_SIZE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.reliefBuffer = device.createBuffer({ size: GRID_SIZE * GRID_SIZE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.tileFlags = device.createBuffer({ label: 'Tile flags', size: TILE_COUNT * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.tileList = device.createBuffer({ label: 'Active tiles', size: TILE_COUNT * 4, usage: GPUBufferUsage.STORAGE });
    this.tileArgs = device.createBuffer({ label: 'Active tile dispatch', size: INDIRECT_ARGS_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.setFiberMap();
    this.setParams({});
  }
  /** Updates any subset of the parameters; sim parameters take effect on the next step. */
  setParams(change: Partial<InkParams>) {
    if (change.thickness !== undefined && change.thickness !== this.params.thickness) this.clear();
    this.params = { ...this.params, ...change };
    const p = this.params;
    this.device.queue.writeBuffer(this.paramBuffer, 0, new Float32Array([p.diffusion, p.absorption, p.settling, p.roughness, this.verticalRate(), 1 / this.substeps(), p.drip, p.dripThreshold]));
  }
  setFiberMap(map: Float32Array<ArrayBuffer> = this.proceduralFiber) {
    if (map.length !== GRID_SIZE * GRID_SIZE) throw new Error(`Fibre map must have ${GRID_SIZE * GRID_SIZE} values`);
    this.device.queue.writeBuffer(this.fiberBuffer, 0, map);
    // Paper maps are reused objects; smooth each only when it changes (history replay sets it often).
    if (map !== this.reliefSource) {
      this.device.queue.writeBuffer(this.reliefBuffer, 0, smooth(map, GRID_SIZE, RELIEF_RADIUS));
      this.reliefSource = map;
    }
  }
  // Effective moisture diffusivity (mm^2/s), illustrative rather than calibrated.
  // The 1/dz^2 factor makes thicker paper take longer to penetrate.
  private verticalRate() { return VERTICAL_DIFFUSIVITY_MM2_S / NOMINAL_FPS / (this.params.thickness / DEPTH_LAYERS) ** 2; }
  // Four lateral neighbors each <= .24 plus two depth neighbors, plus drip runoff.
  // Keep the outgoing fraction below one for positivity and conservation.
  private substeps() { return Math.max(1, Math.ceil((MAX_LATERAL_OUTFLOW + 2 * this.verticalRate() + DRIP_OUTFLOW * this.params.drip) / MAX_SUBSTEP_OUTFLOW)); }
  async init() {
    const pipelines = [];
    for (const [code, entryPoint] of [[depositCode, 'deposit'], [simulateCode, 'simulate'], [compactCode, 'compact']]) {
      const module = this.device.createShaderModule({ code: shaderSource(code) });
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter(m => m.type === 'error');
      if (errors.length) throw Error(errors.map(m => m.message).join('\n'));
      pipelines.push(await this.device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } }));
    }
    [this.deposit, this.simulate, this.compact] = pipelines;
    this.compactGroup = this.device.createBindGroup({ layout: this.compact.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.tileFlags } }, { binding: 1, resource: { buffer: this.tileList } },
      { binding: 2, resource: { buffer: this.tileArgs } },
    ] });
    this.groups = [0, 1].map(i => this.device.createBindGroup({ layout: this.simulate.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.buffers[i] } },
      { binding: 1, resource: { buffer: this.buffers[1-i] } },
      { binding: 2, resource: { buffer: this.paramBuffer } },
      { binding: 3, resource: { buffer: this.fiberBuffer } },
      { binding: 4, resource: { buffer: this.reliefBuffer } },
      { binding: 5, resource: { buffer: this.tileList } },
      { binding: 6, resource: { buffer: this.tileFlags } },
    ] }));
  }
  stroke(x: number, y: number, px = x, py = y, seconds = 1 / NOMINAL_FPS, layer = 0) {
    this.pending.push([px * GRID_SIZE, py * GRID_SIZE, x * GRID_SIZE, y * GRID_SIZE, Math.min(MAX_STROKE_DT_SEC, Math.max(0, seconds)) * NOMINAL_FPS, this.params.radius, this.params.waterLoad, Math.max(0, Math.min(DEPTH_LAYERS - 1, Math.round(layer))), ...this.absorption, this.params.dryness]);
  }
  encode(encoder: GPUCommandEncoder, steps: number, querySet?: GPUQuerySet) {
    for (let i = 0; i < this.pending.length; i++) {
      const data = this.pending[i];
      const buffer = this.uniforms[i] ??= this.device.createBuffer({ size: DEPOSIT_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, new Float32Array(data));
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.deposit);
      pass.setBindGroup(0, this.device.createBindGroup({ layout: this.deposit.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: this.buffers[this.current] } }, { binding: 1, resource: { buffer } },
        { binding: 2, resource: { buffer: this.fiberBuffer } },
        { binding: 3, resource: { buffer: this.tileFlags } },
      ] }));
      const span = 2 * (data[5] * DEPOSIT_FEATHER_RATIO + 1) + 1; // matches the shader's margin around the segment
      pass.dispatchWorkgroups(Math.ceil((Math.abs(data[2] - data[0]) + span) / DEPOSIT_WORKGROUP_SIZE), Math.ceil((Math.abs(data[3] - data[1]) + span) / DEPOSIT_WORKGROUP_SIZE));
      pass.end();
    }
    this.pending = [];
    const count = steps * this.substeps();
    for (let i = 0; i < count; i++) {
      // Rebuild the active list every substep: ink can cross a tile edge on any step.
      const compact = encoder.beginComputePass(querySet && i === 0 ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 0 } } : {});
      compact.setPipeline(this.compact); compact.setBindGroup(0, this.compactGroup);
      compact.dispatchWorkgroups(1); compact.end();
      const pass = encoder.beginComputePass(querySet && i === count-1 ? { timestampWrites: { querySet, endOfPassWriteIndex: 1 } } : {});
      pass.setPipeline(this.simulate); pass.setBindGroup(0, this.groups[this.current]);
      pass.dispatchWorkgroupsIndirect(this.tileArgs, 0); pass.end(); this.current = 1-this.current;
    }
  }
  clear() {
    this.pending = [];
    const encoder = this.device.createCommandEncoder();
    for (const buffer of [...this.buffers, this.tileFlags, this.tileArgs]) encoder.clearBuffer(buffer);
    this.device.queue.submit([encoder.finish()]);
  }
  async benchmark() {
    const timed = this.device.features.has('timestamp-query');
    const query = timed ? this.device.createQuerySet({ type: 'timestamp', count: 2 }) : undefined;
    const resolve = timed ? this.device.createBuffer({ size: TIMESTAMP_BUFFER_BYTES, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : undefined;
    const read = timed ? this.device.createBuffer({ size: TIMESTAMP_BUFFER_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : undefined;
    const gpu: number[] = [], wall: number[] = [];
    for (let i = 0; i < BENCHMARK_WARMUP + BENCHMARK_SAMPLES; i++) {
      const start = performance.now();
      const encoder = this.device.createCommandEncoder(); this.encode(encoder, 1, query);
      if (query && resolve && read) { encoder.resolveQuerySet(query, 0, 2, resolve, 0); encoder.copyBufferToBuffer(resolve, 0, read, 0, TIMESTAMP_BUFFER_BYTES); }
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      const elapsed = performance.now()-start;
      if (read) {
        await read.mapAsync(GPUMapMode.READ);
        const stamps = new BigUint64Array(read.getMappedRange());
        if (i >= BENCHMARK_WARMUP) gpu.push(Number(stamps[1]-stamps[0])/1e6);
        read.unmap();
      }
      if (i >= BENCHMARK_WARMUP) wall.push(elapsed);
    }
    query?.destroy(); resolve?.destroy(); read?.destroy();
    return { gpu, wall };
  }
  async read(sample?: { x: number; y: number; layer?: number }) {
    const buffer = this.device.createBuffer({ size: STATE_BUFFER_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = this.device.createCommandEncoder();
    encoder.copyBufferToBuffer(this.buffers[this.current], 0, buffer, 0, buffer.size);
    this.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(buffer.getMappedRange().slice(0)); buffer.unmap(); buffer.destroy();
    if (sample) {
      const i = (Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(sample.y * GRID_SIZE))) * GRID_SIZE + Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(sample.x * GRID_SIZE))) + Math.max(0, Math.min(DEPTH_LAYERS - 1, sample.layer ?? 0)) * GRID_SIZE * GRID_SIZE) * CELL_FLOATS;
      return { state: Array.from(data.slice(i, i + 4)), mobileAbsorption: Array.from(data.slice(i + 4, i + 7)), settledAbsorption: Array.from(data.slice(i + 8, i + 11)) };
    }
    const opticalMass = [0, 0, 0];
    const layers = Array.from({ length: DEPTH_LAYERS }, () => ({ water: 0, pigment: 0, centerY: 0 }));
    let water = 0, pigment = 0, mobile = 0, wet = 0, invalid = 0;
    const layerStride = GRID_SIZE * GRID_SIZE * CELL_FLOATS;
    const rowStride = GRID_SIZE * CELL_FLOATS;
    for (let i = 0; i < data.length; i += CELL_FLOATS) {
      layers[Math.floor(i / layerStride)].water += data[i];
      layers[Math.floor(i / layerStride)].pigment += data[i + 1] + data[i + 2];
      // Pigment-weighted row (summed here, divided below) to track where ink runs.
      layers[Math.floor(i / layerStride)].centerY += (data[i + 1] + data[i + 2]) * (Math.floor(i / rowStride) % GRID_SIZE + 0.5) / GRID_SIZE;
      water += data[i]; mobile += data[i + 1]; pigment += data[i + 1] + data[i + 2];
      if (data[i] > WET_CELL_THRESHOLD) wet++;
      for (let c = 0; c < 3; c++) opticalMass[c] += data[i + 4 + c] + data[i + 8 + c];
      for (let j = 0; j < CELL_FLOATS; j++) if (!Number.isFinite(data[i + j]) || data[i + j] < 0) invalid++;
    }
    for (const layer of layers) layer.centerY = layer.pigment > 0 ? layer.centerY / layer.pigment : 0;
    return { water, pigment, mobile, wet, invalid, opticalMass, layers };
  }
}
