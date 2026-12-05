// Compacts tile flags into the list of tiles the next simulate step dispatches over.
// Flags are cleared as they are read; simulate and deposits set them again.
@group(0) @binding(0) var<storage, read_write> flags: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> list: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: array<u32, 3>;
var<workgroup> count: atomic<u32>;
@compute @workgroup_size(256)
fn compact(@builtin(local_invocation_index) lid: u32) {
  for (var t = lid; t < TILES * TILES; t += 256u) {
    // List order is arbitrary: each cell's result depends only on the input buffer.
    if (atomicExchange(&flags[t], 0u) != 0u || DENSE) { list[atomicAdd(&count, 1u)] = t; }
  }
  workgroupBarrier();
  if (lid == 0u) { args = array<u32, 3>(atomicLoad(&count), 1u, LAYERS); }
}
