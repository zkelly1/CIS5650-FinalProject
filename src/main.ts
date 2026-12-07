import { shaderSource, GRID_SIZE, DEPTH_LAYERS, STATE_BUFFER_BYTES } from './simulation/gpu-grid';
import { initColorPicker } from './ui/color-picker';
import { SessionHistory, type Settings, type Input } from './session-history';
import { BRUSH_PRESETS, initBrushPresets } from './brushes/brush-presets';
import './style.css';
import { DEFAULT_PARAMS, InkSimulation, type InkParams } from './simulation/ink-simulation';
import { paperPoint, type Point } from './paper/paper-view';
import shaderCode from './paper/paper.wgsl?raw';
import { DEFAULT_PAPER, PAPER_NAMES, loadPaper, type Paper } from './paper/papers';
import { BristleBrush } from './brushes/bristle-brush'; // BRISTLE:
import { installBristleUI } from './ui/bristle-ui'; // BRISTLE:

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const status = document.querySelector<HTMLElement>('#status')!;
const resetButton = document.querySelector<HTMLButtonElement>('#reset')!;
const paperSelect = document.querySelector<HTMLSelectElement>('#paper')!;
const showTiles = new URLSearchParams(location.search).has('tiles'); // debug: tint active simulation tiles

// Tracks whether rendering has been stopped because of a GPU error.
// The device-lost and uncaptured-error handlers in getGPU() set this to true.
// When true, render() skips GPU work and initialization preserves the error
// message instead of replacing it with "WebGPU ready". Reloading resets it.
let stoppedRendering = false;

function showError(error: unknown): void {
  status.dataset.error = 'true';
  status.textContent = error instanceof Error ? error.message : String(error);
}

async function getGPU(): Promise<{ adapter: GPUAdapter; device: GPUDevice }> {
  // First, see if this browser has support for WebGPU. 
  // If it does not, immediately error
  if (!navigator.gpu) {
    throw new Error('WebGPU is unavailable. Open this page in a WebGPU-capable browser on localhost or HTTPS.');
  }
  
  // Otherwise, attempt to get the WebGPU adapter
  // throw an error if we cannot get it for some reason
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    throw new Error('No WebGPU adapter is available in this browser.');
  }
  
  // Finally, get the device from the adapter 
  if (STATE_BUFFER_BYTES > adapter.limits.maxStorageBufferBindingSize || STATE_BUFFER_BYTES > adapter.limits.maxBufferSize) {
    throw new Error(`This GPU cannot allocate the ${GRID_SIZE} × ${GRID_SIZE} × ${DEPTH_LAYERS} simulation buffers.`);
  }
  const requiredLimits: Record<string, number> = STATE_BUFFER_BYTES > 128 * 1024 * 1024
    ? { maxStorageBufferBindingSize: STATE_BUFFER_BYTES, maxBufferSize: Math.max(256 * 1024 * 1024, STATE_BUFFER_BYTES) } : {};
  const device = await adapter.requestDevice({ requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [], requiredLimits });

  // Register a callback for when this device is lost and can no longer be used.
  // Using .then registers the callback without waiting for device loss here.
  device.lost.then((info) => {
    stoppedRendering = true;
    showError(`GPU device lost: ${info.message || info.reason}. Reload to reconnect.`);
  });

  // Register a callback for GPU errors that were not captured by an error scope.
  // These can be reported asynchronously, such as using a buffer incorrectly.
  device.addEventListener('uncapturederror', (event) => {
    stoppedRendering = true;
    showError(event.error.message);
  });
  
  // Return both objects. An async function wraps this result in a Promise.
  return { adapter, device };
} 

async function main(): Promise<void> {
  // 1. Wait for GPU initialization, then extract the device from the result.
  const { adapter, device } = await getGPU();

  // 2. Connect the HTML canvas to this device's rendered output.
  const context = canvas.getContext('webgpu');
  if (!context) throw new Error('Could not create a WebGPU canvas context.');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });

  // 3. Compile the shader for the six faces of the paper slab.
  const shader = device.createShaderModule({ label: 'Paper shaders', code: shaderSource(shaderCode) });
  const compilation = await shader.getCompilationInfo();
  const errors = compilation.messages.filter((message) => message.type === 'error');
  if (errors.length) throw new Error(errors.map((error) => `WGSL line ${error.lineNum}: ${error.message}`).join('\n'));
  const pipeline = await device.createRenderPipelineAsync({
    label: 'Smooth paper pipeline',
    layout: 'auto',
    vertex: { module: shader, entryPoint: 'vertexMain' },
    fragment: { module: shader, entryPoint: 'fragmentMain', targets: [{ format }] },
    // Closed cuboid: cull inward faces and resolve visibility with depth.
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  // 4. A uniform buffer carries the aspect ratio and angles into the shader.
  const viewBuffer = device.createBuffer({
    label: 'View parameters',
    size: 32, // Camera and physical-sheet display dimensions.
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const simulation = new InkSimulation(device);
  await simulation.init();
  // Bristle brush: an alternative brush tip made of individual hairs.
  const bristles = new BristleBrush(device, simulation); await bristles.init();
  let history: SessionHistory | undefined;
  let applyingHistory = false;
  let editingLocked = false;
  let useBristles = false;
  let inkColor = '#0e1116';
  const picker = initColorPicker(hex => { inkColor = hex; simulation.setColor(hex); });
  // The whole sheet maps onto the paper texture once, with linear filtering.
  const paperSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8 });
  let paper: Paper = await loadPaper(device, DEFAULT_PAPER);
  let paperModel: Settings['paperModel'] = 'mapped-v2';
  // Keep the simulation of pre-height-map session files reproducible.
  const contactFiber = () => !paperModel && paper.name === 'origami' ? undefined : paper.fiber;
  function makeBindGroups(): GPUBindGroup[] {
    return simulation.buffers.map(buffer => device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: viewBuffer } },
        { binding: 1, resource: { buffer } },
        { binding: 2, resource: paperSampler },
        { binding: 3, resource: paper.albedo.createView() },
        { binding: 4, resource: paper.normal.createView() },
        { binding: 5, resource: { buffer: simulation.tileFlags } },
      ],
    }));
  }
  let bindGroups = makeBindGroups();
  function clearPaper() { simulation.clear(); bristles.clear(); }
  let paused = false;
  let accumulator = 0;
  let lastTime = performance.now();
  const frameTimes: number[] = [];
  const DEFAULT_DISTANCE = 2.7;
  let yaw = 0;
  let pitch = 0;
  let distance = DEFAULT_DISTANCE;
  let depthTexture: GPUTexture;

  // 5. Input renders immediately; animation advances a fixed 60 Hz simulation.
  // Pipelines and buffers persist; the canvas texture is acquired each draw.
  function render(steps = 0, frameQuery?: GPUQuerySet, resolveBuffer?: GPUBuffer, readBuffer?: GPUBuffer): void {
    if (stoppedRendering || !context || !depthTexture) return;
    device.queue.writeBuffer(viewBuffer, 0, new Float32Array([
      canvas.width / canvas.height, yaw, pitch, distance, simulation.params.thickness * 0.1, paper.relief, showTiles ? 1 : 0, 0,
    ]));
    if (!applyingHistory) history?.record(steps);
    const encoder = device.createCommandEncoder({ label: 'Paper frame' });
    if (frameQuery) {
      encoder.beginComputePass({ timestampWrites: { querySet: frameQuery, beginningOfPassWriteIndex: 0 } }).end();
    }
    bristles.encode(encoder, simulation.buffers[simulation.current]);
    simulation.encode(encoder, steps);
    const pass = encoder.beginRenderPass({
      ...(frameQuery ? { timestampWrites: { querySet: frameQuery, endOfPassWriteIndex: 1 } } : {}),
      depthStencilAttachment: { view: depthTexture.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
      colorAttachments: [{
        view: context.getCurrentTexture().createView(),
        clearValue: { r: 0.035, g: 0.045, b: 0.065, a: 1 },
        loadOp: 'clear', // Clear the background before drawing the white plane.
        storeOp: 'store', // Preserve the finished image for presentation.
      }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroups[simulation.current]);
    pass.draw(36); // Six closed faces, two triangles per face.
    pass.end();
    if (frameQuery && resolveBuffer && readBuffer) {
      encoder.resolveQuerySet(frameQuery, 0, 2, resolveBuffer, 0);
      encoder.copyBufferToBuffer(resolveBuffer, 0, readBuffer, 0, 16);
    }
    device.queue.submit([encoder.finish()]);
  }

  // Display resolution is independent of the layered simulation grid.
  const resizeObserver = new ResizeObserver(() => {
    const ratio = window.devicePixelRatio || 1;
    const limit = device.limits.maxTextureDimension2D;
    canvas.width = Math.max(1, Math.min(limit, Math.round(canvas.clientWidth * ratio)));
    canvas.height = Math.max(1, Math.min(limit, Math.round(canvas.clientHeight * ratio)));
    depthTexture?.destroy();
    depthTexture = device.createTexture({size: [canvas.width, canvas.height], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT});
    render();
  });
  resizeObserver.observe(canvas);

  // 6. Drawing and navigation are separate gestures. Ray picking uses exactly
  // the same camera and rotation as the vertex shader, including the back face.
  let drag: { id: number; x: number; y: number; rotate: boolean; drawing?: boolean; previous?: Point; time: number } | undefined;
  function hit(event: PointerEvent): Point | undefined {
    const rect = canvas.getBoundingClientRect();
    return paperPoint(
      2 * (event.clientX - rect.left - canvas.clientLeft) / canvas.clientWidth - 1,
      1 - 2 * (event.clientY - rect.top - canvas.clientTop) / canvas.clientHeight,
      canvas.width / canvas.height, yaw, pitch, distance, simulation.params.thickness * 0.1,
    );
  }
  // Deposits one stroke segment that took `seconds`; a segment without a previous point is a 1/60 s dab.
  function drawPoint(point: Point, previous: Point | undefined, seconds: number): void {
    if (previous?.layer !== point.layer) previous = undefined;
    // BRISTLE: stylus hook, later: bristles.setPressure(event.pressure) (same [0,1] scale as the slider).
    const args = [point.x, point.y, previous?.x ?? point.x, previous?.y ?? point.y,
      Math.min(.1, Math.max(0, previous ? seconds : 1/60)), point.layer];
    history?.input({ kind: 'stroke', args });
    (useBristles ? bristles : simulation).stroke(args[0], args[1], args[2], args[3], args[4], args[5]);
  }
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());
  canvas.addEventListener('pointerdown', (event) => {
    if (editingLocked) return;
    if ((event.button !== 0 && event.button !== 2) || drag) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    const rotate = event.button === 2 || event.shiftKey;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rotate, time: performance.now() };
    canvas.style.cursor = rotate ? 'grabbing' : 'crosshair';
    if (!rotate) {
      drag.previous = hit(event);
      if (drag.previous) {
        history?.begin();
        drag.drawing = true;
        history?.input({ kind: 'begin' });
        accumulator = 0;
        bristles.beginStroke(drag.previous.x, drag.previous.y); // BRISTLE:
        drawPoint(drag.previous, undefined, 1/60);

      }
      render();
    }
  });
  function movePointer(event: PointerEvent): void {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.rotate) {
      yaw += (event.clientX - drag.x) * 0.008;
      pitch += (event.clientY - drag.y) * 0.008;
    } else {
      // Browsers may combine several hardware samples into one pointer event.
      // Keep every sample so curved strokes stay curved on the GPU.
      const samples = event.getCoalescedEvents?.() ?? [];
      const points = (samples.length ? samples : [event]).map(hit);
      // Event timestamps can be coarse (on Windows they often repeat across frames and
      // within coalesced samples), which leaves dots or dashes of ink. Time the event
      // with the high-resolution clock, then split that time along the path by distance.
      const now = performance.now();
      const seconds = Math.min(.1, Math.max(0, (now - drag.time) / 1000));
      drag.time = now;
      const lengths = points.map((point, i) => {
        const previous = i ? points[i - 1] : drag!.previous;
        return point && previous && point.layer === previous.layer ? Math.hypot(point.x - previous.x, point.y - previous.y) : 0;
      });
      const total = lengths.reduce((sum, length) => sum + length, 0);
      for (let i = 0; i < points.length; i++) {
        const point = points[i];
        if (point) {
          if (!drag.drawing) { history?.begin(); drag.drawing = true; }
          if (!drag.previous) { history?.input({ kind: 'begin' }); bristles.beginStroke(); }
          // Without motion (e.g. a jittery stationary pen) the time is shared equally.
          drawPoint(point, drag.previous, total > 0 ? seconds * lengths[i] / total : seconds / points.length);
        }
        // Leaving the sheet breaks the stroke, avoiding a bridge on reentry.
        drag.previous = point;
      }

    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    render();
  }
  canvas.addEventListener('pointermove', movePointer);
  canvas.addEventListener('pointerup', (event) => {
    // Lifting the brush in place adds no ink: a zero-length segment would stamp a
    // dark dot at the end of every stroke. Motion since the last move is still drawn.
    if (event.clientX !== drag?.x || event.clientY !== drag?.y) movePointer(event);
    if (drag?.id === event.pointerId) {
      drag = undefined;
      canvas.style.cursor = 'crosshair';
      canvas.releasePointerCapture(event.pointerId);
    }
  });
  for (const name of ['pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(name, () => { drag = undefined; canvas.style.cursor = 'crosshair'; });
  }
  function zoom(factor: number): void {
    if (editingLocked || drag) return;
    // Keep the camera outside the entire rotated square (radius sqrt(2)).
    distance = Math.max(1.8, Math.min(10, distance * factor));
    render();
  }
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1);
    zoom(Math.exp(Math.max(-1, Math.min(1, pixels * 0.001))));
  }, { passive: false });
  document.querySelector('#zoom-in')!.addEventListener('click', () => zoom(1 / 1.15));
  document.querySelector('#zoom-out')!.addEventListener('click', () => zoom(1.15));
  document.querySelector('#clear')!.addEventListener('click', () => { if (editingLocked) return; history?.begin(); history?.input({ kind: 'clear' }); clearPaper(); render(); });
  function resetView(): void {
    if (drag) return;
    yaw = pitch = 0;
    distance = DEFAULT_DISTANCE;
    render();
  }
  resetButton.addEventListener('click', resetView);
  canvas.addEventListener('keydown', (event) => {
    if (editingLocked || drag) return;
    switch (event.key) {
      case 'ArrowLeft': yaw -= 0.1; break;
      case 'ArrowRight': yaw += 0.1; break;
      case 'ArrowUp': pitch -= 0.1; break;
      case 'ArrowDown': pitch += 0.1; break;
      case '+': case '=': zoom(1 / 1.15); return;
      case '-': zoom(1.15); return;
      case 'r': case 'R': resetView(); return;
      default: return;
    }
    event.preventDefault();
    render();
  });
  //create slider inputs to modify params at runtime
  const sliderInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[data-param]'));
  function syncSliders(): void {
    for (const input of sliderInputs) {
      const key = input.dataset.param as keyof InkParams;
      input.value = String(simulation.params[key]);
      input.nextElementSibling!.textContent = Number(input.value).toString();
    }
  }
  const brushPresets = initBrushPresets(params => {
    simulation.setParams(params);
    syncSliders();
    render();
  });
  for (const input of sliderInputs) {
    input.addEventListener('input', () => {
      const key = input.dataset.param as keyof InkParams;
      const value = Number(input.value);
      const change: Partial<InkParams> = key === 'drip'
        ? { drip: value, dripThreshold: Math.round((6 - 4.5 * value) * 10) / 10 }
        : { [key]: value };
      simulation.setParams(change);
      input.nextElementSibling!.textContent = value.toString();
      brushPresets.sync();
      render();
    });
  }
  syncSliders();
  if (!stoppedRendering) {
    status.textContent = `3D paper | ${GRID_SIZE} x ${GRID_SIZE} x ${DEPTH_LAYERS} layers | Edges enlarged 10x for inspection`;
  }

  // Paper presets
  function showReady(): void {
    if (stoppedRendering) return;
    delete status.dataset.error;
    status.textContent = `${paper.name} | ${useBristles ? 'Bristle' : 'Round'} brush | 512 x 512 x 8 layers | Edges enlarged 10x for inspection`;
  }
  paperSelect.replaceChildren(...PAPER_NAMES.map(name => new Option(name, name)));
  paperSelect.value = paper.name;
  paperSelect.addEventListener('change', async () => {
    const name = paperSelect.value;
    paperSelect.disabled = true;
    editingLocked = true;
    history?.setBusy(true);
    status.textContent = `Loading ${name}…`;
    try {
      const nextPaper = await loadPaper(device, name);
      history?.setBusy(false);
      history?.begin();
      paper = nextPaper;
      paperModel = 'mapped-v2';
      simulation.setFiberMap(contactFiber());
      bindGroups = makeBindGroups();
      render();
      showReady();
    } catch (error) {
      paperSelect.value = paper.name;
      showError(error);
    } finally {
      paperSelect.disabled = false;
      editingLocked = false;
      history?.setBusy(false);
    }
  });
  showReady();
  // BRISTLE: toggle wiring; the status line names the active brush.
  const setBristles = (on: boolean) => { useBristles = on; showReady(); };
  installBristleUI(bristles, setBristles);
  const settingsElement = document.querySelector<HTMLElement>('.settings')!;
  const captureSettings = (): Settings => ({ ink: { ...simulation.params }, bristle: { ...bristles.params },
    color: inkColor, useBristles, paper: paper.name, paperModel,
    style: document.querySelector<HTMLSelectElement>('#brush-style')!.value, view: [yaw, pitch, distance] });
  let restoredStyle = captureSettings().style;
  async function applySettings(s: Settings) {
    const next = await loadPaper(device, s.paper);
    // Sessions recorded before drips existed replay without them.
    const recorded: Partial<InkParams> = s.ink;
    simulation.setParams({ drip: 0, dripThreshold: DEFAULT_PARAMS.dripThreshold, ...recorded });
    bristles.setParams(s.bristle); picker.setHex(s.color);
    useBristles = s.useBristles; restoredStyle = s.style;
    if (paper !== next) { paper = next; bindGroups = makeBindGroups(); }
    paperModel = s.paperModel;
    simulation.setFiberMap(contactFiber());
    [yaw, pitch, distance] = s.view;
  }
  function syncHistoryUI() {
    syncSliders(); brushPresets.sync(restoredStyle); paperSelect.value = paper.name;
    document.querySelector<HTMLInputElement>('#bristle-toggle')!.checked = useBristles;
    for (const input of Array.from(document.querySelectorAll<HTMLInputElement>('input[data-bristle]'))) {
      input.value = String(bristles.params[input.dataset.bristle as keyof typeof bristles.params]);
      input.nextElementSibling!.textContent = input.value;
    }
    accumulator = 0; lastTime = performance.now(); showReady();
  }
  function applyInput(input: Input) {
    if (input.kind === 'clear') clearPaper();
    else if (input.kind === 'begin') bristles.beginStroke();
    else if (input.kind === 'stroke') {
      const a = input.args;
      (useBristles ? bristles : simulation).stroke(a[0], a[1], a[2], a[3], a[4], a[5]);
    }
  }
  history = new SessionHistory({
    settings: captureSettings,
    reset: async s => {
      applyingHistory = true;
      try { await applySettings(s); clearPaper(); simulation.current = 0; render(); }
      finally { applyingHistory = false; }
    },
    apply: async frame => {
      applyingHistory = true;
      try {
        if (frame.settings) await applySettings(frame.settings);
        frame.inputs.forEach(applyInput); render(frame.steps);
      } finally { applyingHistory = false; }
    },
    settled: () => device.queue.onSubmittedWorkDone(),
    sync: syncHistoryUI,
    prepare: async settings => {
      await Promise.all([...new Set(settings.map(s => s.paper))].map(name => loadPaper(device, name)));
    },
    lock: locked => {
      if (locked && drag) {
        const id = drag.id; drag = undefined; canvas.style.cursor = 'crosshair';
        if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      }
      editingLocked = locked; settingsElement.inert = locked;
      for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.controls button'))) button.disabled = locked;
      accumulator = 0; lastTime = performance.now();
    },
  }, GRID_SIZE, PAPER_NAMES, BRUSH_PRESETS.map(p => p.id));
  history.mount();
  // Capture before existing control handlers mutate settings; render afterwards.
  // A slider drag is one action, while each keyboard adjustment is an action.
  let settingsGesture = false, gestureStarted = false;
  settingsElement.addEventListener('pointerdown', event => {
    const target = event.target as HTMLElement;
    if (target.closest('#paper')) return;
    settingsGesture = true; gestureStarted = false;
    if (target.closest('#color-field')) { history!.begin(); gestureStarted = true; queueMicrotask(() => render()); }
  }, true);
  window.addEventListener('pointerup', () => { settingsGesture = false; gestureStarted = false; });
  window.addEventListener('pointercancel', () => { settingsGesture = false; gestureStarted = false; });
  for (const name of ['input', 'change', 'click', 'keydown']) settingsElement.addEventListener(name, event => {
    const target = event.target as HTMLInputElement;
    if (target.closest('#paper') || editingLocked) return;
    const selectOrCheck = target.tagName === 'SELECT' || target.type === 'checkbox';
    const relevant = name === 'input' && !selectOrCheck || name === 'change' && selectOrCheck
      || name === 'click' && !!target.closest('button')
      || name === 'keydown' && target.id === 'color-field' && (event as KeyboardEvent).key.startsWith('Arrow');
    if (!relevant) return;
    if (!settingsGesture || !gestureStarted) { history!.begin(); gestureStarted = true; }
    queueMicrotask(() => render());
  }, true);
  function animate(now: number) {
    const elapsed = now-lastTime; lastTime = now;
    if (!paused && !document.hidden && !editingLocked && (!history || history.live) && !history?.locked) {
      frameTimes.push(elapsed); if (frameTimes.length > 3600) frameTimes.shift();
      accumulator += Math.min(elapsed/1000, 0.1);
      const steps = Math.min(6, Math.floor(accumulator*60));
      accumulator -= steps/60;
      render(steps);
    }
    if (!stoppedRendering) requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);
  // Explicit test mode: deterministic stepping and readback for validation/captures.
  if (new URLSearchParams(location.search).has('test')) {
    (window as any).inkTest = {
      benchmarkFrame: async () => {
        if (!device.features.has('timestamp-query')) throw new Error('GPU timestamps unavailable');
        paused = true;
        const query = device.createQuerySet({ type: 'timestamp', count: 2 });
        const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const gpu: number[] = [], wall: number[] = [];
        try {
          for (let i = 0; i < 150; i++) {
            const start = performance.now();
            const x = .2 + .6 * (i % 60) / 60;
            (useBristles ? bristles : simulation).stroke(x + .01, .5, x, .5, 1 / 60); // BRISTLE:
            render(1, query, resolve, read);
            await device.queue.onSubmittedWorkDone();
            const elapsed = performance.now() - start;
            await read.mapAsync(GPUMapMode.READ);
            const stamps = new BigUint64Array(read.getMappedRange());
            if (i >= 30) { gpu.push(Number(stamps[1] - stamps[0]) / 1e6); wall.push(elapsed); }
            read.unmap();
          }
          return { gpu, wall, canvas: [canvas.width, canvas.height] };
        } finally { query.destroy(); resolve.destroy(); read.destroy(); }
      },
      history,
      paper: () => ({ name: paper.name, model: paperModel, albedoFormat: paper.albedo.format,
        normalFormat: paper.normal.format, albedoMips: paper.albedo.mipLevelCount, normalMips: paper.normal.mipLevelCount,
        fiber: contactFiber() ? Array.from(contactFiber()!) : null }),
      // other = hash the ping-pong buffer not currently displayed.
      stateHash: async (other = false) => {
        const read = device.createBuffer({ size: STATE_BUFFER_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(simulation.buffers[other ? 1 - simulation.current : simulation.current], 0, read, 0, STATE_BUFFER_BYTES);
        device.queue.submit([encoder.finish()]); await read.mapAsync(GPUMapMode.READ);
        const hash = await crypto.subtle.digest('SHA-256', read.getMappedRange());
        read.unmap(); read.destroy(); return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      },
      // Tiles dispatched by the most recent simulate step (debug readback only).
      activeTiles: async () => {
        const read = device.createBuffer({ size: 12, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(simulation.tileArgs, 0, read, 0, 12);
        device.queue.submit([encoder.finish()]); await read.mapAsync(GPUMapMode.READ);
        const count = new Uint32Array(read.getMappedRange())[0]; read.unmap(); read.destroy(); return count;
      },
      benchmark: () => simulation.benchmark(),
      configuration: { grid: [GRID_SIZE, GRID_SIZE, DEPTH_LAYERS], stateMiB: 2 * STATE_BUFFER_BYTES / 1024 ** 2 },
      hardware: adapter.info, pause: () => { paused = true; },
      clear: () => { clearPaper(); render(); },
      stroke: (...args: Parameters<InkSimulation['stroke']>) => simulation.stroke(...args),
      bristles: { enable: setBristles, setParams: (p: Parameters<BristleBrush['setParams']>[0]) => bristles.setParams(p), // BRISTLE:
        params: () => bristles.params, begin: () => bristles.beginStroke(), stroke: (...args: Parameters<BristleBrush['stroke']>) => bristles.stroke(...args) }, // BRISTLE:
      step: async (n: number) => { for(let i=0;i<n;i++) render(1); await device.queue.onSubmittedWorkDone(); },
      render: () => render(), read: () => simulation.read(),
      sample: (x: number, y: number, layer = 0) => simulation.read({x,y,layer}),
      view: (y: number, p = 0, d = DEFAULT_DISTANCE) => { yaw=y; pitch=p; distance=d; render(); },
      params: (p: Partial<InkParams>) => { simulation.setParams(p); syncSliders(); brushPresets.sync(); render(); },
      color: (hex: string) => picker.setHex(hex),
      frames: () => frameTimes.slice(),
      resume: () => { paused = false; accumulator = 0; lastTime = performance.now(); },
    };
  }

}

main().catch(showError);
