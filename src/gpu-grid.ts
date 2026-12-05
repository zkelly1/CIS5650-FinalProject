// Explicit test mode can match the Milestone 1 resolution for benchmarks.
const testParams = new URLSearchParams(globalThis.location?.search ?? '');
export const GRID_SIZE = testParams.has('test') && testParams.get('grid') === '1024' ? 1024 : 512;
export const DEPTH_LAYERS = 8;
export const STATE_BUFFER_BYTES = GRID_SIZE * GRID_SIZE * DEPTH_LAYERS * 48;
// Sparse simulation tiles: 8x8 cell columns through every depth layer (one workgroup footprint).
export const TILE = 8;
export const TILE_COUNT = (GRID_SIZE / TILE) ** 2;
// Test-only oracle: `?test&dense` simulates every tile, the pre-tiling behavior.
export const DENSE = testParams.has('test') && testParams.has('dense');
export const shaderSource = (code: string) => `const N: u32 = ${GRID_SIZE}u;\nconst LAYERS: u32 = ${DEPTH_LAYERS}u;\nconst TILE: u32 = ${TILE}u;\nconst TILES: u32 = ${GRID_SIZE / TILE}u;\nconst DENSE: bool = ${DENSE};\n${code}`;
