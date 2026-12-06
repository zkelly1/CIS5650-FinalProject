struct Cell { state: vec4f, mobile: vec4f, settled: vec4f }
// params.x = time scale, params.y = brush core radius (px), params.z = water load, params.w = destination depth layer.
struct Segment { ends: vec4f, params: vec4f, absorption: vec4f }
@group(0) @binding(0) var<storage, read_write> cells: array<Cell>;
@group(0) @binding(1) var<uniform> stroke: Segment;
@group(0) @binding(2) var<storage, read> fiber: array<f32>;
@group(0) @binding(3) var<storage, read_write> flags: array<atomic<u32>>;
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
const GAUSS_LEGENDRE_OFFSET = 0.57735027; // 1 / sqrt(3)
const FEATHER_OUTER_RATIO = 1.5;
const DRY_CONTACT_OFFSET = 0.15;
const DRY_CONTACT_HALF_WIDTH = 0.15;
const PIGMENT_MASS_SCALE = 1.5;
const DRY_STUCK_RATE = 2.0;
const DRY_WATER_REDUCTION = 0.9;

// 2-point Gauss-Legendre integral of 1 - smoothstep(r, rOut, sqrt(t^2 + y2)) over [a, b].
fn featherIntegral(a: f32, b: f32, y2: f32, r: f32, rOut: f32) -> f32 {
  if (b <= a) { return 0.0; }
  let m = 0.5 * (a + b);
  let h = 0.5 * (b - a);
  let d = GAUSS_LEGENDRE_OFFSET * h;
  let f0 = 1.0 - smoothstep(r, rOut, sqrt((m - d) * (m - d) + y2));
  let f1 = 1.0 - smoothstep(r, rOut, sqrt((m + d) * (m + d) + y2));
  return h * (f0 + f1);
}
// Average of the brush disc footprint swept uniformly along [a, b].
// Consecutive segments partition the path without double-counting at joints.
fn sweptDisc(p: vec2f, a: vec2f, b: vec2f, r: f32) -> f32 {
  let rOut = r * FEATHER_OUTER_RATIO;
  let u = p - a;
  let ab = b - a;
  let len2 = dot(ab, ab);
  if (len2 < 1e-8) { return 1.0 - smoothstep(r, rOut, length(u)); }
  let len = sqrt(len2);
  let x = dot(u, ab) / len;
  let y2 = max(0.0, dot(u, u) - x * x);
  if (y2 >= rOut * rOut) { return 0.0; }
  let hOut = sqrt(rOut * rOut - y2);
  let hIn = sqrt(max(0.0, r * r - y2));
  let s0 = -x;
  let s1 = len - x;
  let core = max(0.0, min(s1, hIn) - max(s0, -hIn));
  let left = featherIntegral(max(s0, -hOut), min(s1, -hIn), y2, r, rOut);
  let right = featherIntegral(max(s0, hIn), min(s1, hOut), y2, r, rOut);
  return (core + left + right) / len;
}
@compute @workgroup_size(8, 8)
fn deposit(@builtin(global_invocation_id) id: vec3u) {
  //handle parameterized stroke width/radius
  let radius = stroke.params.y;
  let margin = radius * FEATHER_OUTER_RATIO + 1.0;
  let origin = vec2u(max(vec2f(0), floor(min(stroke.ends.xy, stroke.ends.zw) - vec2f(margin))));
  let xy = origin + id.xy;
  if (any(xy >= vec2u(N))) { return; }
  let p = vec2f(xy) + 0.5;
  let footprint = sweptDisc(p, stroke.ends.xy, stroke.ends.zw, radius);
  // Dry brush: a drier brush only reaches the paper's high points, leaving the
  // valleys bare. contact level rises with dryness
  let dryness = stroke.absorption.w;
  let front = fiber[xy.y * N + xy.x];
  let height = select(1.0 - front, front, stroke.params.w < 0.5);
  let level = dryness - DRY_CONTACT_OFFSET;
  let contact = smoothstep(level - DRY_CONTACT_HALF_WIDTH, level + DRY_CONTACT_HALF_WIDTH, height);
  // Swept-disc time average already normalizes by segment length: equal time deposits equal mass.
  let amount = footprint * contact * stroke.params.x;
  let i = u32(stroke.params.w) * N * N + xy.y * N + xy.x;
  let mass = amount * PIGMENT_MASS_SCALE;
  let stuck = mass * min(1.0, dryness * DRY_STUCK_RATE);
  let water = amount * stroke.params.z * (1.0 - DRY_WATER_REDUCTION * dryness);
  if (amount > 0.0) { wake(xy); }
  cells[i].state += vec4f(water, mass - stuck, stuck, 0);
  cells[i].mobile += vec4f(stroke.absorption.rgb * (mass - stuck), 0);
  cells[i].settled += vec4f(stroke.absorption.rgb * stuck, 0);
}
