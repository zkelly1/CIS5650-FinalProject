import type { InkParams } from './simulation/ink-simulation';
import type { BristleParams } from './brushes/bristle-brush';

export interface Settings {
  ink: InkParams;
  bristle: BristleParams;
  color: string;
  useBristles: boolean;
  paper: string;
  // Absent in older sessions, whose origami contact used procedural fibers.
  paperModel?: 'mapped-v2';
  style: string;
  view: [number, number, number];
}
export type Input = { kind: 'begin' | 'clear' } | { kind: 'stroke'; args: number[] };
export interface Frame { steps: number; inputs: Input[]; settings?: Settings }
interface Session {
  format: 'webgpu-calligraphy'; version: 1; grid: number;
  initial: Settings; frames: Frame[]; actions: number[]; cursor: number;
}
type SaveSessionPicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<{
  createWritable(): Promise<{
    write(data: Blob): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
  }>;
}>;
interface Host {
  settings(): Settings;
  reset(settings: Settings): Promise<void>;
  apply(frame: Frame): Promise<void>;
  settled(): Promise<void>;
  sync(): void;
  prepare(settings: Settings[]): Promise<void>;
  lock(locked: boolean): void;
}

// The journal preserves compute submission boundaries as well as simulation time.
// In particular, bristle deposits must be resolved in the same batches on replay.
export class SessionHistory {
  frames: Frame[] = [];
  actions: number[] = [];
  cursor = 0;
  live = true;
  busy = false;
  playing = false;
  speed = 1;
  private initial: Settings;
  private previous = '';
  private generation = 0;
  private operation: Promise<void> = Promise.resolve();
  private pending: Input[] = [];
  private started = false;
  private blocking = false;
  private seekTarget: number | null = null;
  private ticks: number[] = [0];
  private changed = () => {};
  constructor(private host: Host, private grid: number, private papers: string[], private styles: string[]) {
    this.initial = structuredClone(host.settings());
    this.previous = JSON.stringify(this.initial);
  }
  get locked() { return this.busy || this.playing; }
  setBusy(busy: boolean) { this.blocking = busy; this.busy = busy; this.host.lock(busy); this.changed(); }
  begin() {
    if (this.locked) return;
    // An edit from a historical position creates a new future.
    this.frames.length = this.cursor;
    this.ticks.length = this.cursor + 1;
    this.actions = this.actions.filter(start => start < this.cursor);
    this.actions.push(this.cursor);
    this.started = true;
    this.live = true;
    this.previous = ''; // force a complete settings record after a branch
    this.changed();
  }
  input(input: Input) { if (!this.locked) this.pending.push(input); }
  record(steps: number) {
    if (!this.live || this.locked || !this.started) return;
    const settings = this.host.settings(), key = JSON.stringify(settings);
    if (!steps && !this.pending.length && key === this.previous) return;
    this.frames.push({ steps, inputs: this.pending.splice(0), ...(key !== this.previous ? { settings } : {}) });
    this.previous = key;
    this.cursor = this.frames.length;
    this.ticks.push(this.ticks[this.ticks.length - 1] + steps);
    this.changed();
  }
  private enqueue(task: () => Promise<void>) {
    this.operation = this.operation.catch(() => {}).then(task);
    return this.operation;
  }
  stop() { this.generation++; this.playing = false; this.seekTarget = null; this.changed(); }
  async seek(target: number) {
    if (this.blocking) return;
    this.stop();
    const ticket = this.generation;
    target = Math.max(0, Math.min(this.frames.length, Math.round(target)));
    this.live = false;
    this.seekTarget = target;
    this.changed();
    return this.enqueue(async () => {
      if (ticket !== this.generation) return;
      this.busy = true; this.host.lock(true); this.changed();
      try {
        if (target < this.cursor || target === 0) {
          await this.host.reset(this.initial); this.cursor = 0;
        }
        while (this.cursor < target && ticket === this.generation) {
          await this.host.apply(this.frames[this.cursor++]);
          if (this.cursor % 8 === 0) {
            await this.host.settled();
            await new Promise(resolve => setTimeout(resolve, 0));
            this.changed();
          }
        }
        await this.host.settled(); this.host.sync();
      } finally {
        if (ticket === this.generation) this.seekTarget = null;
        this.busy = false; this.host.lock(false); this.changed();
      }
    });
  }
  undo() { return this.seek([...this.actions].reverse().find(start => start < this.cursor) ?? 0); }
  redo() { return this.seek(this.actions.find(start => start > this.cursor) ?? this.frames.length); }
  async play() {
    if (this.playing) { this.stop(); return; }
    if (this.busy || !this.frames.length) return;
    if (this.cursor === this.frames.length) await this.seek(0);
    this.playing = true; this.live = false;
    const ticket = ++this.generation;
    return this.enqueue(async () => {
      this.busy = true; this.host.lock(true); this.changed();
      try {
        let budget = 0, last = performance.now();
        while (this.cursor < this.frames.length && this.playing && ticket === this.generation) {
          const now = performance.now();
          budget += Math.min((now - last) / 1000, .1) * this.speed; last = now;
          let batch = 0;
          while (this.cursor < this.frames.length && batch++ < 12) {
            const frame = this.frames[this.cursor];
            if (frame.steps / 60 > budget) break;
            budget -= frame.steps / 60;
            await this.host.apply(frame); this.cursor++;
          }
          await this.host.settled(); this.changed();
          await new Promise(resolve => setTimeout(resolve, 8));
        }
        this.host.sync();
      } finally { this.busy = false; this.playing = false; this.host.lock(false); this.changed(); }
    });
  }
  async exportBlob(): Promise<Blob> {
    const session: Session = { format: 'webgpu-calligraphy', version: 1, grid: this.grid,
      initial: this.initial, frames: this.frames, actions: this.actions, cursor: this.cursor };
    validate(session, this.grid, this.papers, this.styles);
    const json = new Blob([JSON.stringify(session)]);
    if (json.size > 64 * 1024 * 1024) throw Error('Session exceeds the 64 MB export limit.');
    return new Response(json.stream().pipeThrough(new CompressionStream('gzip'))).blob();
  }
  async importBlob(file: Blob) {
    if (this.locked) throw Error('Wait for playback or restoration to finish before importing.');
    this.blocking = true; this.busy = true; this.host.lock(true); this.changed();
    let session: Session;
    try {
      // Validate the entire file before replacing the current drawing. Bound inflated
      // size too, since a very small gzip can otherwise expand without limit.
      if (file.size > 64 * 1024 * 1024) throw Error('Session file is too large (64 MB maximum).');
      const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = []; let bytes = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          bytes += value.byteLength;
          if (bytes > 64 * 1024 * 1024) throw Error('Expanded session exceeds 64 MB.');
          chunks.push(value);
        }
      } finally { await reader.cancel(); }
      const data: unknown = JSON.parse(await new Blob(chunks).text());
      session = validate(data, this.grid, this.papers, this.styles);
      await this.host.prepare([session.initial, ...session.frames.flatMap(f => f.settings ? [f.settings] : [])]);
    } finally { this.blocking = false; this.busy = false; this.host.lock(false); this.changed(); }
    await this.replace(session);
  }
  private async replace(session: Session) {
    this.stop();
    await this.enqueue(async () => {
      this.busy = true; this.live = false; this.host.lock(true); this.changed();
      try {
        await this.host.reset(session.initial);
        this.initial = session.initial; this.frames = session.frames; this.actions = session.actions;
        this.cursor = 0; this.ticks = [0];
        for (const frame of this.frames) this.ticks.push(this.ticks[this.ticks.length - 1] + frame.steps);
        this.pending = []; this.started = this.actions.length > 0;
      } finally { this.busy = false; this.host.lock(false); }
    });
    await this.seek(session.cursor);
  }
  mount() {
    const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const undo = el<HTMLButtonElement>('undo'), redo = el<HTMLButtonElement>('redo');
    const play = el<HTMLButtonElement>('play-session'), timeline = el<HTMLInputElement>('session-timeline');
    const output = el<HTMLOutputElement>('session-position'), message = el<HTMLElement>('session-message');
    const save = el<HTMLButtonElement>('export-session'), open = el<HTMLButtonElement>('import-session');
    const file = el<HTMLInputElement>('session-file');
    const run = (task: () => Promise<unknown>) => { message.textContent = ''; void task().catch(error => { message.textContent = `Session: ${error.message}`; }); };
    let scrubbing = false;
    const formatTime = (frame: number) => `${(this.ticks[frame] / 60).toFixed(1)} / ${(this.ticks[this.frames.length] / 60).toFixed(1)} s`;
    this.changed = () => {
      undo.disabled = this.locked || !this.actions.some(start => start < this.cursor);
      redo.disabled = this.locked || this.cursor === this.frames.length;
      play.disabled = this.busy && !this.playing || !this.frames.length;
      play.textContent = this.playing ? 'Pause playback' : 'Play';
      save.disabled = open.disabled = this.locked;
      timeline.disabled = !this.frames.length || this.blocking;
      if (!scrubbing) {
        const shown = this.seekTarget ?? this.cursor;
        timeline.max = String(this.frames.length);
        timeline.value = String(shown);
        output.textContent = formatTime(shown);
      }
      el('session-mode').textContent = this.busy ? 'Restoring…' : this.playing ? 'Playing' : this.live ? 'Recording' : 'Paused · draw or edit to continue from here';
    };
    undo.onclick = () => run(() => this.undo()); redo.onclick = () => run(() => this.redo());
    play.onclick = () => run(() => this.play());
    timeline.addEventListener('pointerdown', () => {
      if (timeline.disabled) return;
      scrubbing = true;
      this.stop();
      this.live = false;
    });
    const finishScrub = () => {
      if (!scrubbing) return;
      scrubbing = false;
      run(() => this.seek(Number(timeline.value)));
    };
    window.addEventListener('pointerup', finishScrub);
    window.addEventListener('pointercancel', finishScrub);
    timeline.oninput = () => {
      const target = Math.max(0, Math.min(this.frames.length, Math.round(Number(timeline.value))));
      output.textContent = formatTime(target);
      if (!scrubbing) run(() => this.seek(target));
    };
    el<HTMLSelectElement>('session-speed').onchange = event => { this.speed = Number((event.target as HTMLSelectElement).value); };
    save.onclick = () => run(async () => {
      const picker = (window as Window & { showSaveFilePicker?: SaveSessionPicker }).showSaveFilePicker;
      if (picker) {
        // Open the picker during the click's user activation, before compression.
        let handle;
        try {
          handle = await picker.call(window, {
            suggestedName: 'calligraphy.ink.gz',
            types: [{ description: 'Calligraphy session', accept: { 'application/gzip': ['.gz'] } }],
          });
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          throw error;
        }
        const blob = await this.exportBlob();
        const writable = await handle.createWritable();
        try {
          await writable.write(blob);
          await writable.close();
        } catch (error) {
          await writable.abort().catch(() => {});
          throw error;
        }
        return;
      }
      // Browsers without the native save picker retain the download flow.
      const blob = await this.exportBlob(), url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = 'calligraphy.ink.gz'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    open.onclick = () => file.click();
    file.onchange = () => { const selected = file.files?.[0]; file.value = ''; if (selected) run(() => this.importBlob(selected)); };
    document.addEventListener('keydown', event => {
      if (!(event.ctrlKey || event.metaKey) || this.locked) return;
      if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return;
      if (event.key.toLowerCase() === 'z') { event.preventDefault(); run(() => event.shiftKey ? this.redo() : this.undo()); }
      else if (event.key.toLowerCase() === 'y') { event.preventDefault(); run(() => this.redo()); }
    });
    this.changed();
  }
}

function validate(value: unknown, grid: number, papers: string[], styles: string[]): Session {
  const fail = (): never => { throw Error('Invalid or incompatible calligraphy session.'); };
  const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
  const number = (v: unknown, low: number, high: number) => typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high;
  const integer = (v: unknown, low: number, high: number) => number(v, low, high) && Number.isInteger(v);
  function settings(s: unknown) {
    if (!object(s) || !object(s.ink) || !object(s.bristle)) return fail();
    const inkBounds = { diffusion: [0, .24], absorption: [0, 3], settling: [0, 5], waterLoad: [0, 12], radius: [1, 20], thickness: [.05, .8], roughness: [0, 1], dryness: [0, 1] };
    const bristleBounds = { bristleCount: [1, 1024], bristleRadius: [.3, 4], deformation: [0, 1], pressure: [0, 1], depletion: [0, 1], wetness: [0, 1] };
    for (const [key, [min, max]] of Object.entries(inkBounds)) if (!number(s.ink[key], min, max)) fail();
    // Drip settings are optional: older sessions omit them and replay without drips.
    const dripBounds = { drip: [0, 1], dripThreshold: [.5, 20] };
    for (const [key, [min, max]] of Object.entries(dripBounds)) if (s.ink[key] !== undefined && !number(s.ink[key], min, max)) fail();
    for (const [key, [min, max]] of Object.entries(bristleBounds)) if (!number(s.bristle[key], min, max)) fail();
    if (!Number.isInteger(s.bristle.bristleCount) || typeof s.useBristles !== 'boolean' || !/^#[\da-f]{6}$/i.test(s.color)
      || (s.paperModel !== undefined && s.paperModel !== 'mapped-v2')
      || !papers.includes(s.paper) || !styles.includes(s.style) || !Array.isArray(s.view) || s.view.length !== 3
      || !number(s.view[0], -1e6, 1e6) || !number(s.view[1], -1e6, 1e6) || !number(s.view[2], 1.8, 10)) fail();
  }
  if (!object(value) || value.format !== 'webgpu-calligraphy' || value.version !== 1 || value.grid !== grid
    || !Array.isArray(value.frames) || value.frames.length > 300000 || !Array.isArray(value.actions)
    || !integer(value.cursor, 0, value.frames.length)) return fail();
  settings(value.initial);
  let totalSteps = 0;
  for (const f of value.frames) {
    if (!object(f) || !integer(f.steps, 0, 6) || !Array.isArray(f.inputs) || f.inputs.length > 4096) return fail();
    totalSteps += f.steps; if (totalSteps > 1800000) fail();
    if (f.settings !== undefined) settings(f.settings);
    for (const input of f.inputs) {
      if (!object(input) || !['begin', 'clear', 'stroke'].includes(input.kind)) return fail();
      if (input.kind === 'stroke' && (!Array.isArray(input.args) || input.args.length !== 6
        || !input.args.slice(0, 4).every((v: unknown) => number(v, 0, 1))
        || !number(input.args[4], 0, .1) || !integer(input.args[5], 0, 7))) fail();
    }
  }
  let previous = -1;
  for (const start of value.actions) { if (!integer(start, 0, value.frames.length) || start <= previous) fail(); previous = start; }
  if (value.frames.length && value.actions[0] !== 0) fail();
  return value as unknown as Session;
}
