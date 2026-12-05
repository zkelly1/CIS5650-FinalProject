// 48 bytes per cell; optical quantities are extensive (pigment-mass weighted).
struct Cell { state: vec4f, mobile: vec4f, settled: vec4f }
// TypeScript uploads eight floats (32 bytes) before each draw.
struct View {
  aspect: f32,
  yaw: f32,
  pitch: f32,
  distance: f32,
  halfDepth: f32,
  relief: f32,  // normal-map lighting strength, 0 = flat paper
  showTiles: f32, // debug overlay (?tiles): tint tiles flagged for the next simulate step
  pad2: f32,
}
@group(0) @binding(0) var<uniform> view: View;

@group(0) @binding(1) var<storage, read> cells: array<Cell>;
// Albedo uses an sRGB texture format, so sampling/filtering returns linear light.
@group(0) @binding(2) var paperSampler: sampler;
@group(0) @binding(3) var paperAlbedo: texture_2d<f32>;
@group(0) @binding(4) var paperNormal: texture_2d<f32>;
@group(0) @binding(5) var<storage, read> tileFlags: array<u32>;
struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) depth: f32,
  @location(2) @interpolate(flat) face: u32,
}
fn rotatePaper(p: vec3f) -> vec3f {
  let tilted = vec3f(p.x, p.y * cos(view.pitch) - p.z * sin(view.pitch), p.y * sin(view.pitch) + p.z * cos(view.pitch));
  return vec3f(tilted.x * cos(view.yaw) + tilted.z * sin(view.yaw), tilted.y,
               -tilted.x * sin(view.yaw) + tilted.z * cos(view.yaw));
}
@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> VertexOutput {
  // Two triangles per face form a closed cuboid, centered at the origin.
  // Generate vertices here; this tiny mesh needs no vertex buffer.
  let corners = array<vec2f, 6>(
    vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1),
    vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1)
  );
  let c = corners[index % 6u];
  var p = vec3f(c, view.halfDepth);
  let face = index / 6u;
  switch face {
    case 1u: { p = vec3f(-c.x, c.y, -view.halfDepth); }
    case 2u: { p = vec3f(1, c.y, -c.x*view.halfDepth); }
    case 3u: { p = vec3f(-1, c.y, c.x*view.halfDepth); }
    case 4u: { p = vec3f(c.x, 1, -c.y*view.halfDepth); }
    case 5u: { p = vec3f(c.x, -1, c.y*view.halfDepth); }
    default: {}
  }

  // Rotate around local X (pitch), then world Y (yaw).
  let rotated = rotatePaper(p);

  // A camera at (0, 0, 4) looks toward the origin along negative Z.
  let cameraPosition = rotated - vec3f(0, 0, view.distance);
  let near = 0.1;
  let far = 100.0;
  let focalLength = 1.0 / tan(0.785398 / 2.0); // 45-degree field of view.
  // Fit the paper in narrow viewports too, without stretching its shape.
  let scale = focalLength * min(view.aspect, 1.0);

  // Perspective projection into homogeneous clip coordinates.
  // The GPU divides XYZ by W, so points farther away appear smaller.
  // WebGPU's visible depth range after that division is 0..1.
  var output: VertexOutput;
  output.uv = vec2f((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5);
  output.depth = clamp((view.halfDepth-p.z)/(2.0*view.halfDepth), 0.0, 1.0);
  output.face = face;
  output.position = vec4f(
    cameraPosition.x * scale / view.aspect,
    cameraPosition.y * scale,
    (far * cameraPosition.z + far * near) / (near - far),
    -cameraPosition.z
  );
  return output;
}

// sRGB transfer functions: W3C CSS Color 4, color conversion sample code.
fn toSRGB(c: vec3f) -> vec3f {
  return select(1.055 * pow(c, vec3f(1.0/2.4)) - 0.055, 12.92*c, c <= vec3f(0.0031308));
}
fn opticalAt(i: u32) -> vec4f {
  return vec4f(cells[i].mobile.rgb + cells[i].settled.rgb, cells[i].state.x);
}
@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4f {
  let xy = clamp(input.uv * f32(N) - 0.5, vec2f(0), vec2f(f32(N-1u)));
  let p = vec2u(xy);
  let q = min(p + vec2u(1), vec2u(N-1u));
  let f = fract(xy);
  let base = u32(round(input.depth * f32(LAYERS-1u))) * N * N;
  let optical = mix(mix(opticalAt(base+p.y*N+p.x), opticalAt(base+p.y*N+q.x), f.x),
                    mix(opticalAt(base+q.y*N+p.x), opticalAt(base+q.y*N+q.x), f.x), f.y);
  // Beer-Lambert: T = exp(-sum(m_i * k_i)). A 3-channel transparent-ink approximation.
  // k is calibrated so 0.5 units of pigment reproduce the selected color on white.
  // The ink filters the paper's own colour, so its texture shows through.
  let paper = textureSample(paperAlbedo, paperSampler, input.uv).rgb;
  let color = paper * exp(-2.0 * max(optical.rgb, vec3f(0)));
  // Tangent +X is paper right, +Y is paper up (image rows run down).
  // The reverse side's outward normal is -n: its peaks are the front's valleys,
  // matching the inverted contact height in both deposition shaders.
  let sampled = textureSample(paperNormal, paperSampler, input.uv).xyz * 2.0 - 1.0;
  var localNormal = normalize(mix(vec3f(0, 0, 1), sampled, view.relief));
  switch input.face {
    case 1u: { localNormal = -localNormal; }
    case 2u: { localNormal = vec3f(1, 0, 0); }
    case 3u: { localNormal = vec3f(-1, 0, 0); }
    case 4u: { localNormal = vec3f(0, 1, 0); }
    case 5u: { localNormal = vec3f(0, -1, 0); }
    default: {}
  }
  let normal = rotatePaper(localNormal);
  // A fixed scene light plus ambient fill keeps the reverse and grazing views
  // readable. Normalize so a flat, front-facing sheet retains its base color.
  let light = normalize(vec3f(-0.45, 0.55, 0.7));
  let lighting = (0.38 + 0.62 * max(dot(normal, light), 0.0)) / (0.38 + 0.62 * light.z);
  var shaded = lighting * color * (1.0 - 0.07 * clamp(optical.a, 0.0, 1.0));
  // Tiles are columns through every layer, so both faces show the same flags.
  let t = p / TILE;
  if (view.showTiles > 0.5 && input.face < 2u && tileFlags[t.y * TILES + t.x] != 0u) {
    let edge = any(p % TILE == vec2u(0u));
    shaded = mix(shaded, vec3f(1.0, 0.35, 0.05), select(0.25, 0.7, edge));
  }
  return vec4f(toSRGB(shaded), 1);
}
