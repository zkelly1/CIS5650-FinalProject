// Downsample in the texture's sampling space: linear light for sRGB albedo,
// linear vector components for normals. Normal vectors are renormalized only
// after sampling in the paper shader, preserving filtering across mip levels.
const pipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();
const code = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;
struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> Vertex {
  let p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3))[i];
  var out: Vertex;
  out.position = vec4f(p, 0, 1);
  out.uv = vec2f(p.x * .5 + .5, .5 - p.y * .5);
  return out;
}
@fragment fn fragmentMain(in: Vertex) -> @location(0) vec4f {
  return textureSampleLevel(source, sourceSampler, in.uv, 0);
}`;

export function generateMips(device: GPUDevice, texture: GPUTexture): void {
  let formats = pipelines.get(device);
  if (!formats) { formats = new Map(); pipelines.set(device, formats); }
  let pipeline = formats.get(texture.format);
  if (!pipeline) {
    const module = device.createShaderModule({ label: 'Paper mipmaps', code });
    pipeline = device.createRenderPipeline({
      label: 'Paper mipmaps', layout: 'auto',
      vertex: { module, entryPoint: 'vertexMain' },
      fragment: { module, entryPoint: 'fragmentMain', targets: [{ format: texture.format }] },
    });
    formats.set(texture.format, pipeline);
  }
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  const encoder = device.createCommandEncoder({ label: 'Generate paper mip chain' });
  for (let level = 1; level < texture.mipLevelCount; level++) {
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
      { binding: 1, resource: sampler },
    ] });
    const pass = encoder.beginRenderPass({ colorAttachments: [{
      view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }),
      loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store',
    }] });
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end();
  }
  device.queue.submit([encoder.finish()]);
}
