// 48 bytes per cell; optical quantities are extensive (pigment-mass weighted).
struct Cell { state: vec4f, mobile: vec4f, settled: vec4f }
// gravity: drip rate per nominal step (0 = no drips); capacity: surface water the paper holds before it runs.
struct Params { diffusion: f32, absorption: f32, settling: f32, roughness: f32, vertical: f32, scale: f32, gravity: f32, capacity: f32 }
@group(0) @binding(0) var<storage, read> old: array<Cell>;
@group(0) @binding(1) var<storage, read_write> next: array<Cell>;
@group(0) @binding(2) var<uniform> params: Params;
@group(0) @binding(3) var<storage, read> fiber: array<f32>;

// Drips: the sheet hangs vertically, so "down" is +y in paper space on both faces.
// Only surface water above the paper's capacity runs, and a path that is already running
// keeps running at a lower threshold (cf. Kaneda et al. 1993, static/dynamic critical weight).
// The smoothed paper height tilts the flow (cf. Curtis et al. 1997, slope term), so runs meander.
// state.w remembers recent runoff through a cell (0..1); it stays 0 while drips are off.
@group(0) @binding(4) var<storage, read> relief: array<f32>;
const DRIP_SLOPE = 12.0;    // how strongly local paper height steers running water
const DRIP_DOWN_MAX = 1.5;   // per-edge weight limits; ink-simulation.ts budgets
const DRIP_SIDE_MAX = 0.5;   // DRIP_DOWN_MAX + 2 * DRIP_SIDE_MAX for stable substeps
const DRIP_HOLD = 0.9;       // fraction of capacity a running path gives up
const DRIP_MEMORY = 0.7;     // 1/s decay of the running-path memory

// Smoothed contact height of the face; the back's peaks are the front's valleys.
fn surfaceHeight(xy: vec2u, z: u32) -> f32 {
  let r = relief[xy.y * N + xy.x];
  return select(1.0 - r, r, z == 0u);
}
// Surface water a cell holds before it runs: valleys hold less, running paths hold less.
fn holdCapacity(c: Cell, h: f32) -> f32 {
  return params.capacity * (0.5 + h) * (1.0 - DRIP_HOLD * clamp(c.state.w, 0.0, 1.0));
}
// One-sided runoff from a donor cell toward one neighbor. It depends only on the donor's
// state and the edge, so both cells compute the same transfer and water is conserved.
// Deeper excess runs faster (a thicker film), which gathers water into separate runs.
fn runoff(donor: Cell, hDonor: f32, hReceiver: f32, downhill: bool) -> f32 {
  let excess = max(0.0, donor.state.x - holdCapacity(donor, hDonor));
  let depth = min(1.0, excess / max(params.capacity, 0.001));
  let rise = hDonor - hReceiver;
  let weight = select(clamp(DRIP_SLOPE * rise, 0.0, DRIP_SIDE_MAX),
                      clamp(1.0 + DRIP_SLOPE * rise, 0.0, DRIP_DOWN_MAX), downhill);
  return params.gravity * params.scale * weight * depth * excess;
}
@group(0) @binding(5) var<storage, read> tiles: array<u32>;
@group(0) @binding(6) var<storage, read_write> flags: array<atomic<u32>>;
// Bit 0: this tile is wet; bits 1-4: wet cells on its left/right/top/bottom edge.
var<workgroup> mask: atomic<u32>;
fn isWet(c: Cell) -> bool { return c.state.x > 0.0 || c.state.y > 0.0; }
// One workgroup per (active tile, layer). Tiles are TILE x TILE, matching the workgroup size.
@compute @workgroup_size(8, 8)
fn simulate(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let tile = tiles[wid.x];
  let id = vec3u(vec2u(tile % TILES, tile / TILES) * TILE + lid.xy, wid.z);
  let i = id.z * N * N + id.y * N + id.x;
  let a = old[i];
  var water = a.state.x;
  var optical = a.mobile.rgb;
  var pigment = a.state.y;
  var arrived = 0.0; // runoff received this substep, for the running-path memory
  let fa = fiber[id.y*N+id.x];
  // Roughness spreads diffusion along a fiber
  let ka = params.diffusion * (1.0 + params.roughness * (1.0 - 2.0 * fa));
  let offsets = array<vec3i, 6>(vec3i(-1,0,0), vec3i(1,0,0), vec3i(0,-1,0), vec3i(0,1,0), vec3i(0,0,-1), vec3i(0,0,1));
  for (var k = 0; k < 6; k++) {
    let q = vec3i(id) + offsets[k];
    if (any(q < vec3i(0)) || any(q >= vec3i(i32(N),i32(N),i32(LAYERS)))) { continue; }
    let j = u32(q.z)*N*N + u32(q.y)*N + u32(q.x);
    let b = old[j];
    let kb = params.diffusion * (1.0 + params.roughness * (1.0 - 2.0 * fiber[u32(q.y)*N+u32(q.x)]));
    //both sides must see the same flux (conservation of mass)
    let coeff = select(clamp(0.5 * (ka + kb), 0.0, 0.24), params.vertical, k >= 4) * params.scale;
    let flux = coeff * (a.state.x - b.state.x);
    water -= flux;
    // Carry pigment mass and its absorption with the exact same donor-cell flux.
    let donorWater = select(b.state.x, a.state.x, flux > 0);
    let donorMass = select(b.state.y, a.state.y, flux > 0);
    let donorOptical = select(b.mobile.rgb, a.mobile.rgb, flux > 0);
    pigment -= flux * donorMass / max(donorWater, 0.000001);
    optical -= flux * donorOptical / max(donorWater, 0.000001);
    // Drips run only within the two surface layers, never up the sheet. Kept separate from
    // diffusion so the simulation is bit-identical when drips are off.
    if (params.gravity > 0.0 && k < 4 && (id.z == 0u || id.z == LAYERS - 1u)) {
      let ha = surfaceHeight(id.xy, id.z);
      let hb = surfaceHeight(vec2u(q.xy), id.z);
      // k: 0 left, 1 right, 2 above, 3 below.
      let leaving = select(runoff(a, ha, hb, k == 3), 0.0, k == 2);
      let arriving = select(runoff(b, hb, ha, k == 2), 0.0, k == 3);
      water -= leaving - arriving;
      arrived += arriving;
      pigment -= leaving * a.state.y / max(a.state.x, 0.000001) - arriving * b.state.y / max(b.state.x, 0.000001);
      optical -= leaving * a.mobile.rgb / max(a.state.x, 0.000001) - arriving * b.mobile.rgb / max(b.state.x, 0.000001);
    }
  }
  // Stable substeps of 1/60 s. Effective drying removes water, never pigment.
  // Seepage itself conserves water: it is the vertical neighbor flux above.
  // modulate absorption based on fiber density, denser fibers absorb less
  let absorb = params.absorption * (1.0 + params.roughness * (2.0 * fa - 1.0));
  water = max(0.0, water * exp(-absorb * params.scale / 60.0) - 0.000002 * params.scale);
  pigment = max(0.0, pigment);
  optical = max(optical, vec3f(0));
  let fraction = select(1.0 - exp(-params.settling * params.scale / 60.0), 1.0, water < 0.00001);
  let fixedMass = pigment * fraction;
  let fixedOptical = optical * fraction;
  var out: Cell;
  var running = 0.0;
  if (params.gravity > 0.0 && water >= 0.00001) {
    // A cell that receives a tenth of the threshold per substep counts as fully running.
    running = clamp(a.state.w * exp(-DRIP_MEMORY * params.scale / 60.0) + arrived / max(0.1 * params.capacity, 0.0001), 0.0, 1.0);
  }
  out.state = vec4f(select(water, 0.0, water < 0.00001), pigment - fixedMass, a.state.z + fixedMass, running);
  out.mobile = vec4f(optical - fixedOptical, 0);
  out.settled = vec4f(a.settled.rgb + fixedOptical, 0);
  next[i] = out;
  // Stay active while wet in input or output: the last step writes the dry state into
  // both ping-pong buffers, so skipped tiles hold identical, unchanging state.
  if (isWet(a) || isWet(out)) {
    let edge = select(0u, 2u, lid.x == 0u) | select(0u, 4u, lid.x == TILE - 1u)
             | select(0u, 8u, lid.y == 0u) | select(0u, 16u, lid.y == TILE - 1u);
    atomicOr(&mask, 1u | edge);
  }
  workgroupBarrier();
  if (lid.x == 0u && lid.y == 0u) {
    let m = atomicLoad(&mask);
    let t = vec2u(tile % TILES, tile / TILES);
    if ((m & 1u) != 0u) { atomicStore(&flags[tile], 1u); }
    // Ink crosses at most one cell per step, so only edge-adjacent tiles can be reached.
    if ((m & 2u) != 0u && t.x > 0u) { atomicStore(&flags[tile - 1u], 1u); }
    if ((m & 4u) != 0u && t.x < TILES - 1u) { atomicStore(&flags[tile + 1u], 1u); }
    if ((m & 8u) != 0u && t.y > 0u) { atomicStore(&flags[tile - TILES], 1u); }
    if ((m & 16u) != 0u && t.y < TILES - 1u) { atomicStore(&flags[tile + TILES], 1u); }
  }
}
