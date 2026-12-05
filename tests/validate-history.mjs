import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const browser = await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-webgpu']});
try {
  const page = await browser.newPage({viewport:{width:1400,height:1300},acceptDownloads:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto((process.env.TEST_URL||'http://127.0.0.1:5181')+'/?test');
  await page.waitForFunction(()=>window.inkTest);await page.evaluate(()=>inkTest.pause());
  const state=()=>page.evaluate(()=>inkTest.stateHash());
  async function stroke(x,y) {
    const box=await page.locator('#canvas').boundingBox();
    await page.mouse.move(box.x+box.width*x,box.y+box.height*y);await page.mouse.down();
    await page.mouse.move(box.x+box.width*(x+.1),box.y+box.height*(y+.05),{steps:5});await page.mouse.up();
    await page.evaluate(()=>inkTest.step(8));
  }
  const empty=await state();await stroke(.42,.45);const first=await state();assert.notEqual(empty,first);
  await stroke(.55,.52);const second=await state();assert.notEqual(first,second);
  await page.evaluate(()=>inkTest.history.undo());assert.equal(await state(),first,'undo restores all GPU cells');
  await page.evaluate(()=>inkTest.history.redo());assert.equal(await state(),second,'redo restores all GPU cells');
  await page.evaluate(()=>inkTest.history.seek(0));assert.equal(await state(),empty);
  await page.evaluate(()=>inkTest.history.seek(inkTest.history.frames.length));assert.equal(await state(),second);
  // Actual gzip download; reload into a new WebGPU device, then import through UI.
  const dlPromise=page.waitForEvent('download');await page.locator('#export-session').click();const dl=await dlPromise;
  const path=await dl.path();assert(path);const len=await page.evaluate(()=>inkTest.history.frames.length);
  await page.reload();await page.waitForFunction(()=>window.inkTest);await page.evaluate(()=>inkTest.pause());
  await page.locator('#session-file').setInputFiles(path);
  await page.waitForFunction(n=>inkTest.history.frames.length===n&&!inkTest.history.busy&&inkTest.history.cursor===n,len);
  assert.equal(await state(),second,'fresh-session import reproduces GPU state');
  await page.evaluate(()=>inkTest.history.undo());await stroke(.38,.58);
  assert.equal(await page.locator('#redo').isDisabled(),true,'new stroke discards redo branch');
  // Bristle CPU state, deposition batches and paper switching replay exactly.
  await page.locator('#bristle-toggle').check();await page.locator('#paper').selectOption('crumpled-paper');
  await page.waitForFunction(()=>!document.querySelector('#paper').disabled);
  const beforeBristle=await state();await stroke(.46,.39);const bristle=await state();
  assert.notEqual(bristle,beforeBristle);
  await page.evaluate(()=>inkTest.history.undo());assert.equal(await state(),beforeBristle);
  await page.evaluate(()=>inkTest.history.redo());assert.equal(await state(),bristle);
  await page.locator('#clear').click();assert.equal(await state(),empty);
  await page.evaluate(()=>inkTest.history.undo());assert.equal(await state(),bristle,'clear is reversible');
  // Save while undone: preserve cursor AND redo tail.
  const saved=await page.evaluate(async()=>Array.from(new Uint8Array(await (await inkTest.history.exportBlob()).arrayBuffer())));
  await page.evaluate(async bytes=>{await inkTest.history.importBlob(new Blob([new Uint8Array(bytes)]));},saved);
  assert.equal(await state(),bristle);assert.equal(await page.locator('#redo').isDisabled(),false);
  // Invalid compressed JSON is rejected without replacing the current canvas/history.
  const rejected=await page.evaluate(async()=>{
    const blob=await new Response(new Blob(['{"format":"wrong"}']).stream().pipeThrough(new CompressionStream('gzip'))).blob();
    try {await inkTest.history.importBlob(blob);return false;}catch{return true;}
  });assert(rejected);assert.equal(await state(),bristle);
  await page.evaluate(()=>inkTest.history.seek(0));await page.locator('#session-speed').selectOption('4');
  await page.locator('#play-session').click();await page.waitForFunction(()=>!inkTest.history.playing&&inkTest.history.cursor===inkTest.history.frames.length);
  assert.equal(await state(),empty,'playback reaches final clear');
  // Thickness clears are undoable; live animation must survive export/reload.
  await page.locator('[data-param="thickness"]').fill('0.25');
  await stroke(.43,.47);const thick=await state();
  await page.locator('[data-param="thickness"]').fill('0.35');assert.equal(await state(),empty);
  await page.evaluate(()=>inkTest.history.undo());assert.equal(await state(),thick);
  assert.equal(await page.locator('[data-param="thickness"]').inputValue(),'0.25');
  // Seek requests during playback cancel it; only the latest seek wins.
  await page.evaluate(()=>inkTest.history.seek(0));await page.locator('#session-speed').selectOption('0.25');
  await page.locator('#play-session').click();await page.locator('#play-session').click();
  await page.waitForFunction(()=>!inkTest.history.busy&&!inkTest.history.playing);
  await page.evaluate(async()=>{const h=inkTest.history;await Promise.all([h.seek(h.frames.length),h.seek(0),h.seek(h.frames.length)]);});
  assert.equal(await state(),empty);
  await page.evaluate(()=>inkTest.resume());await stroke(.43,.46);
  await page.waitForTimeout(200);
  await page.evaluate(()=>{inkTest.pause();window.liveEnd=inkTest.history.frames.length;});
  const liveHash=await state();
  await page.evaluate(async()=>{await inkTest.history.seek(0);await inkTest.history.seek(window.liveEnd);});
  assert.equal(await state(),liveHash,'live drying and deposition replay exactly');
  await page.locator('#color-hex').fill('#');
  await page.evaluate(async()=>{ const h=inkTest.history;const blob=await h.exportBlob();await h.importBlob(blob); });
  assert.equal(await state(),liveHash,'invalid color text never enters recorded settings');
  await page.locator('#canvas').focus();await page.keyboard.press('Control+z');
  await page.waitForFunction(()=>!inkTest.history.busy);
  assert.equal(await state(),liveHash,'keyboard undo restores the pre-edit canvas');
  await mkdir('.presentation-build/history',{recursive:true});
  for(const width of [1400,390]) {await page.setViewportSize({width,height:1300});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.screenshot({path:`.presentation-build/history/session-${width}.png`,fullPage:true});}
  assert.deepEqual(errors,[]);assert.equal(await page.locator('#status').getAttribute('data-error'),null);
  console.log('PASS: full GPU hashes for undo/redo, seeking, fresh-device import, bristles, clear; branch truncation, redo-tail export, invalid file, playback and responsive layout');
}finally{await browser.close();}
