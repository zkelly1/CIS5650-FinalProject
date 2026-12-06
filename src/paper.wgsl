// Cell object 48 bytes representing state of a paper cell
struct Cell { state: vec4f, mobile: vec4f, settled: vec4f }
// TypeScript uploads eight floats (32 bytes) before each draw.
struct View {
  aspect: f32,
  yaw: f32,
  pitch: f32,
  distance: f32,
  halfDepth: f32,
  relief: f32,  // 0 = flat paper
  showTiles: f32,
  pad2: f32,
}
@group(0) @binding(0) var<uniform> view: View;

@group(0) @binding(1) var<storage, read> cells: array<Cell>;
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
const CAMERA_NEAR = 0.1;
const CAMERA_FAR = 100.0;
const CAMERA_FOV_RAD = 0.78539816; // 45 degrees
const BEER_LAMBERT_SCALE = 2.0;
const AMBIENT_LIGHT = 0.38;
const DIFFUSE_LIGHT = 0.62;
const WET_DARKENING = 0.07;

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
  let cameraPosition = rotated - vec3f(0, 0, view.distance);
  let near = CAMERA_NEAR;
  let far = CAMERA_FAR;
  let focalLength = 1.0 / tan(CAMERA_FOV_RAD / 2.0); // 45-degree field of view.
  // Fit the paper in narrow viewports too, without stretching its shape.
  let scale = focalLength * min(view.aspect, 1.0);

  // Perspective projection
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
  // Beer-Lambert: T = exp(-sum(m_i * k_i))
  let paper = textureSample(paperAlbedo, paperSampler, input.uv).rgb;
  let color = paper * exp(-BEER_LAMBERT_SCALE * max(optical.rgb, vec3f(0)));
  // Tangent +X is paper right, +Y is paper up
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
  let light = normalize(vec3f(-0.45, 0.55, 0.7));
  let lighting = (AMBIENT_LIGHT + DIFFUSE_LIGHT * max(dot(normal, light), 0.0)) / (AMBIENT_LIGHT + DIFFUSE_LIGHT * light.z);
  var shaded = lighting * color * (1.0 - WET_DARKENING * clamp(optical.a, 0.0, 1.0));

//Tiles setup for debug
  let t = p / TILE;
  if (view.showTiles > 0.5 && input.face < 2u && tileFlags[t.y * TILES + t.x] != 0u) {
    let edge = any(p % TILE == vec2u(0u));
    shaded = mix(shaded, vec3f(1.0, 0.35, 0.05), select(0.25, 0.7, edge));
  }
  return vec4f(toSRGB(shaded), 1);
}
