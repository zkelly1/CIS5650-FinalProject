// Step 2: Each bristle (one thread) scatters ink along the path it swept from previous time to current.
 //Bristles overlap, so ink goes into a fixed-point atomic accumulator
 //bristle-resolve.wgsl handles moving ink into
// the ink cells
@group(0) @binding(0) var<storage, read> bristles: array<Bristle>;
@group(0) @binding(1) var<storage, read_write> accum: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> brush: Brush;

const MAX_EXTENT = 48u; // bounds the per-thread loop (cells per side)
const GAUSS_LEGENDRE_OFFSET = 0.57735027; // 1 / sqrt(3)
const FEATHER_OUTER_RATIO = 1.5;
const MIN_FILTER_RADIUS = 0.75;
const INK_FADEOUT_THRESHOLD = 0.25;
const STRENGTH_BASE = 0.55;
const STRENGTH_VARIATION = 0.45;
const STRENGTH_MEAN = 0.775;

fn featherIntegral(a: f32, b: f32, y2: f32, r: f32, rOut: f32) -> f32 {
  if (b <= a) { return 0.0; }
  let m = 0.5 * (a + b);
  let h = 0.5 * (b - a);
  let d = GAUSS_LEGENDRE_OFFSET * h;
  let f0 = 1.0 - smoothstep(r, rOut, sqrt((m - d) * (m - d) + y2));
  let f1 = 1.0 - smoothstep(r, rOut, sqrt((m + d) * (m + d) + y2));
  return h * (f0 + f1);
}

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

@compute @workgroup_size(64)
fn deposit(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= u32(brush.count)) { return; }
  let b = bristles[i];
  // assign a per hair strength so some bristles run out of ink faster
  let strength = (STRENGTH_BASE + STRENGTH_VARIATION * hash(i * 3u + 1u)) / STRENGTH_MEAN;
  let r = brush.bristleRadius;
  // Minimum filter radius keeps sub-pixel bristles from slipping between cell centers
  // and breaking into dashes/spots; scale weight by (r/rEff)^2 to conserve ink mass.
  let rEff = max(r, MIN_FILTER_RADIUS);
  let aaScale = (r * r) / (rEff * rEff);
  let w = smoothstep(0.0, INK_FADEOUT_THRESHOLD, b.ink) * strength * brush.amount * aaScale;
  if (w <= 0.0) { return; }
  let m = rEff * FEATHER_OUTER_RATIO + 1.0;
  let lo = vec2u(clamp(floor(min(b.tip, b.prev) - m), vec2f(0), vec2f(f32(N - 1u))));
  let hi = min(vec2u(clamp(ceil(max(b.tip, b.prev) + m), vec2f(0), vec2f(f32(N - 1u)))), lo + vec2u(MAX_EXTENT - 1u));
  for (var y = lo.y; y <= hi.y; y++) {
    for (var x = lo.x; x <= hi.x; x++) {
      let p = vec2f(f32(x), f32(y)) + 0.5;
      let f = sweptDisc(p, b.prev, b.tip, rEff);
      if (f > 0.0) { atomicAdd(&accum[y * N + x], u32(f * w * FIXED + 0.5)); }
    }
  }
}
