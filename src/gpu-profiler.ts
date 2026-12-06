// Per-stage WebGPU timestamp profiler used by ?test benchmarks (zero overhead in normal use).
export type GpuStage = 'bristle' | 'deposit' | 'compact' | 'simulate' | 'render';

export interface PassTimer {
  compute(stage: GpuStage): GPUComputePassTimestampWrites | undefined;
  render(stage: GpuStage): GPURenderPassTimestampWrites | undefined;
}

export interface StageTimings {
  bristle: number;
  deposit: number;
  compact: number;
  simulate: number;
  render: number;
}

export interface ProfiledFrameGpu {
  totalGpuMs: number;
  stagesSumMs: number;
  interPassMs: number;
  stages: StageTimings;
  activeTiles: number;
  passCount: number;
}

const MAX_QUERIES = 256; // Up to 128 passes per frame (begin + end timestamp per pass).

export class GpuFrameProfiler implements PassTimer {
  private readonly querySet: GPUQuerySet;
  private readonly resolveBuffer: GPUBuffer;
  private readonly readBuffer: GPUBuffer;
  private readonly tileReadBuffer: GPUBuffer;
  private cursor = 0;
  private records: { stage: GpuStage; start: number; end: number }[] = [];
  private copiedTiles = false;

  constructor(device: GPUDevice) {
    if (!device.features.has('timestamp-query')) {
      throw new Error('GPU timestamp-query feature is unavailable on this WebGPU device.');
    }
    this.querySet = device.createQuerySet({ label: 'Stage profiler queries', type: 'timestamp', count: MAX_QUERIES });
    this.resolveBuffer = device.createBuffer({
      label: 'Stage profiler resolve',
      size: MAX_QUERIES * 8,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    });
    this.readBuffer = device.createBuffer({
      label: 'Stage profiler readback',
      size: MAX_QUERIES * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    this.tileReadBuffer = device.createBuffer({
      label: 'Stage profiler tile readback',
      size: 12,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
  }

  begin(): void {
    this.cursor = 0;
    this.records = [];
    this.copiedTiles = false;
  }

  private allocate(stage: GpuStage): { querySet: GPUQuerySet; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number } | undefined {
    if (this.cursor + 2 > MAX_QUERIES) return undefined;
    const start = this.cursor;
    const end = this.cursor + 1;
    this.cursor += 2;
    this.records.push({ stage, start, end });
    return { querySet: this.querySet, beginningOfPassWriteIndex: start, endOfPassWriteIndex: end };
  }

  compute(stage: GpuStage): GPUComputePassTimestampWrites | undefined {
    return this.allocate(stage);
  }

  render(stage: GpuStage): GPURenderPassTimestampWrites | undefined {
    return this.allocate(stage);
  }

  resolve(encoder: GPUCommandEncoder, tileArgs?: GPUBuffer): void {
    if (this.cursor > 0) {
      encoder.resolveQuerySet(this.querySet, 0, this.cursor, this.resolveBuffer, 0);
      encoder.copyBufferToBuffer(this.resolveBuffer, 0, this.readBuffer, 0, this.cursor * 8);
    }
    if (tileArgs) {
      encoder.copyBufferToBuffer(tileArgs, 0, this.tileReadBuffer, 0, 12);
      this.copiedTiles = true;
    }
  }

  async read(): Promise<ProfiledFrameGpu> {
    const stages: StageTimings = { bristle: 0, deposit: 0, compact: 0, simulate: 0, render: 0 };
    let totalGpuMs = 0;
    let stagesSumMs = 0;

    if (this.cursor > 0) {
      await this.readBuffer.mapAsync(GPUMapMode.READ, 0, this.cursor * 8);
      const stamps = new BigUint64Array(this.readBuffer.getMappedRange(0, this.cursor * 8));
      let minStart = stamps[this.records[0].start];
      let maxEnd = stamps[this.records[0].end];
      for (const rec of this.records) {
        const s = stamps[rec.start];
        const e = stamps[rec.end];
        if (s < minStart) minStart = s;
        if (e > maxEnd) maxEnd = e;
        if (e >= s) {
          const ms = Number(e - s) / 1e6;
          stages[rec.stage] += ms;
          stagesSumMs += ms;
        }
      }
      if (maxEnd >= minStart) totalGpuMs = Number(maxEnd - minStart) / 1e6;
      this.readBuffer.unmap();
    }

    let activeTiles = 0;
    if (this.copiedTiles) {
      await this.tileReadBuffer.mapAsync(GPUMapMode.READ, 0, 12);
      activeTiles = new Uint32Array(this.tileReadBuffer.getMappedRange(0, 12))[0];
      this.tileReadBuffer.unmap();
    }

    return {
      totalGpuMs,
      stagesSumMs,
      interPassMs: Math.max(0, totalGpuMs - stagesSumMs),
      stages,
      activeTiles,
      passCount: this.records.length,
    };
  }

  destroy(): void {
    this.querySet.destroy();
    this.resolveBuffer.destroy();
    this.readBuffer.destroy();
    this.tileReadBuffer.destroy();
  }
}
