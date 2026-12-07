const testParams = new URLSearchParams(globalThis.location?.search ?? '');
export const GRID_SIZE = testParams.has('test') && testParams.get('grid') === '1024' ? 1024 : 512;
export const DEPTH_LAYERS = 8;
export const CELL_FLOATS = 12;
export const CELL_BYTES = CELL_FLOATS * Float32Array.BYTES_PER_ELEMENT;
export const STATE_BUFFER_BYTES = GRID_SIZE * GRID_SIZE * DEPTH_LAYERS * CELL_BYTES;


export const TILE = 8;
export const TILE_COUNT = (GRID_SIZE / TILE) ** 2;
export const DENSE = testParams.has('test') && testParams.has('dense');
export const shaderSource = (code: string) => `const N: u32 = ${GRID_SIZE}u;\nconst LAYERS: u32 = ${DEPTH_LAYERS}u;\nconst TILE: u32 = ${TILE}u;\nconst TILES: u32 = ${GRID_SIZE / TILE}u;\nconst DENSE: bool = ${DENSE};\n${code}`;
