// Step 3 (Bristle sim) - once per frame, move the accumulated ink into the
// ink cells over the frame's bounding box, then zero out the accumulator
struct Cell { state: vec4f, mobile: vec4f, settled: vec4f }
// layer = destination depth layer (0 = front face, LAYERS-1 = back face);
// absorption = ink colour; dryness = brush dryness, as in deposit.wgsl.
struct Resolve { origin: vec2f, water: f32, layer: f32, absorption: vec3f, dryness: f32 }
@group(0) @binding(0) var<storage, read_write> cells: array<Cell>;
@group(0) @binding(1) var<storage, read_write> accum: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> frame: Resolve;
@group(0) @binding(3) var<storage, read> fiber: array<f32>;
@group(0) @binding(4) var<storage, read_write> flags: array<atomic<u32>>;
// Wakes the cell's tile, and the neighbor across any tile edge it sits on: this step's
// flux carries edge ink across. Any change (even settled-only) must be simulated once to reach the other buffer.
fn wake(xy: vec2u) {
  let t = xy / TILE;
  let l = xy % TILE;
  atomicStore(&flags[t.y * TILES + t.x], 1u);
  if (l.x == 0u && t.x > 0u) { atomicStore(&flags[t.y * TILES + t.x - 1u], 1u); }
  if (l.x == TILE - 1u && t.x < TILES - 1u) { atomicStore(&flags[t.y * TILES + t.x + 1u], 1u); }
  if (l.y == 0u && t.y > 0u) { atomicStore(&flags[(t.y - 1u) * TILES + t.x], 1u); }
  if (l.y == TILE - 1u && t.y < TILES - 1u) { atomicStore(&flags[(t.y + 1u) * TILES + t.x], 1u); }
}

const DRY_CONTACT_OFFSET = 0.15;
const DRY_CONTACT_HALF_WIDTH = 0.15;
const PIGMENT_MASS_SCALE = 1.5;
const DRY_STUCK_RATE = 2.0;
const DRY_WATER_REDUCTION = 0.9;

@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) id: vec3u) {
  let xy = vec2u(frame.origin) + id.xy;
  if (any(xy >= vec2u(N))) { return; }
  let k = xy.y * N + xy.x;
  let v = atomicExchange(&accum[k], 0u);
  if (v == 0u) { return; }
  // Same paper contact as the round brush (deposit.wgsl): a dry brush only
  // reaches the paper's peaks, and the back face sees the front's valleys as peaks.
  let front = fiber[k];
  let height = select(1.0 - front, front, frame.layer < 0.5);
  let level = frame.dryness - DRY_CONTACT_OFFSET;
  let amount = f32(v) / FIXED * smoothstep(level - DRY_CONTACT_HALF_WIDTH, level + DRY_CONTACT_HALF_WIDTH, height);
  if (amount <= 0.0) { return; }
  wake(xy);
  let i = u32(frame.layer) * N * N + k;
  let mass = amount * PIGMENT_MASS_SCALE;
  let stuck = mass * min(1.0, frame.dryness * DRY_STUCK_RATE);
  cells[i].state += vec4f(amount * frame.water * (1.0 - DRY_WATER_REDUCTION * frame.dryness), mass - stuck, stuck, 0);
  cells[i].mobile += vec4f(frame.absorption * (mass - stuck), 0);
  cells[i].settled += vec4f(frame.absorption * stuck, 0);
}
