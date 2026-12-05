import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const out='.presentation-build/texture-tests';await mkdir(out,{recursive:true});
const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-webgpu']});
try {
 const page=await browser.newPage({viewport:{width:1400,height:1100}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto((process.env.TEST_URL||'http://127.0.0.1:5181')+'/?test');await page.waitForFunction(()=>window.inkTest);await page.evaluate(()=>inkTest.pause());
 for(const name of ['default-paper','crumpled-paper','origami','rough-cardboard']) {
  await page.selectOption('#paper',name);await page.waitForFunction(()=>!document.querySelector('#paper').disabled);
  const metadata=await page.evaluate(()=>{const p=inkTest.paper();return {name:p.name,format:p.albedoFormat,normal:p.normalFormat,mips:p.albedoMips,normalMips:p.normalMips,height:p.fiber?.length};});
  assert.equal(metadata.format,'rgba8unorm-srgb');assert.equal(metadata.normal,'rgba8unorm');
  assert.equal(metadata.mips,name==='default-paper'?1:11);assert.equal(metadata.normalMips,metadata.mips);
  if(name!=='default-paper')assert.equal(metadata.height,512*512,'textured presets have contact heights');
  for(const [view,yaw,pitch] of [['front',0,0],['tilted',.7,.4],['back',Math.PI,0]]) {
   await page.evaluate(({yaw,pitch})=>inkTest.view(yaw,pitch),{yaw,pitch});await page.locator('#canvas').screenshot({path:`${out}/${name}-${view}.png`});
  }
 }
 // Height contact is spatially registered, with opposite high/low points on back.
 await page.selectOption('#paper','origami');await page.waitForFunction(()=>!document.querySelector('#paper').disabled);
 const samples=await page.evaluate(()=>{
  const f=inkTest.paper().fiber;let low={value:2},high={value:-1};
  for(let y=60;y<452;y++)for(let x=60;x<452;x++){const value=f[y*512+x];if(value<low.value)low={value,x:(x+.5)/512,y:(y+.5)/512};if(value>high.value)high={value,x:(x+.5)/512,y:(y+.5)/512};}
  return {low,high};
 });assert(samples.low.value<.05&&samples.high.value>.95);
 for(const bristles of [false,true]) {
  const amounts=[];
  for(const layer of [0,7])for(const point of [samples.low,samples.high]) {
   amounts.push(await page.evaluate(async({point,layer,bristles})=>{
    inkTest.clear();inkTest.params({dryness:1,radius:2});inkTest.bristles.enable(bristles);
    if(bristles){inkTest.bristles.begin();inkTest.bristles.stroke(point.x,point.y,point.x,point.y,1/60,layer);}
    else inkTest.stroke(point.x,point.y,point.x,point.y,1/60,layer);
    inkTest.render();return (await inkTest.read()).pigment;
   },{point,layer,bristles}));
  }
  assert(amounts[1]>amounts[0]*10+1,`${bristles?'Bristle':'Round'} front favors peaks: ${amounts}`);
  assert(amounts[2]>amounts[3]*10+1,`${bristles?'Bristle':'Round'} back favors front valleys: ${amounts}`);
 }
 // Normal UI strokes on origami also survive session export/import. Legacy
 // files without paperModel retain their original procedural-contact behavior.
 await page.reload();await page.waitForFunction(()=>window.inkTest);await page.evaluate(()=>inkTest.pause());
 await page.selectOption('#paper','origami');await page.waitForFunction(()=>!document.querySelector('#paper').disabled);
 await page.locator('[data-param="dryness"]').fill('0.8');
 const box=await page.locator('#canvas').boundingBox();await page.mouse.move(box.x+box.width*.45,box.y+box.height*.48);await page.mouse.down();await page.mouse.move(box.x+box.width*.55,box.y+box.height*.5,{steps:5});await page.mouse.up();
 const original=await page.evaluate(()=>inkTest.stateHash());
 await page.evaluate(async()=>{const h=inkTest.history;window.paperSession=await h.exportBlob();await h.importBlob(window.paperSession);});
 assert.equal(await page.evaluate(()=>inkTest.stateHash()),original);
 await page.evaluate(async()=>{
  const data=JSON.parse(await new Response(window.paperSession.stream().pipeThrough(new DecompressionStream('gzip'))).text());
  delete data.initial.paperModel;for(const f of data.frames)if(f.settings)delete f.settings.paperModel;
  const legacy=await new Response(new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();await inkTest.history.importBlob(legacy);
 });
 assert.equal(await page.evaluate(()=>inkTest.paper().fiber),null);
 const legacy=await page.evaluate(()=>inkTest.stateHash());
 await page.evaluate(async()=>{const h=inkTest.history;await h.seek(0);await h.seek(h.frames.length);});
 assert.equal(await page.evaluate(()=>inkTest.stateHash()),legacy);
 // Test the actual GPU mip generator against a linear-light reference:
 // averaging black and white should encode to about 188 sRGB, not 128.
 const mip=await page.evaluate(async()=>{
  const {generateMips}=await import('/texture-mips.ts');const {loadPaper}=await import('/papers.ts');
  const adapter=await navigator.gpu.requestAdapter();const a=await adapter.requestDevice(),b=await (await navigator.gpu.requestAdapter()).requestDevice();
  const problems=[];for(const d of [a,b])d.addEventListener('uncapturederror',e=>problems.push(e.error.message));
  const pa=await loadPaper(a,'rough-cardboard'),pb=await loadPaper(b,'rough-cardboard');
  if(pa===pb||pa.albedo===pb.albedo)throw Error('Paper cache shared GPU resources across devices');
  const texture=a.createTexture({size:[2,2],mipLevelCount:2,format:'rgba8unorm-srgb',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC|GPUTextureUsage.RENDER_ATTACHMENT});
  a.queue.writeTexture({texture},new Uint8Array([0,0,0,255,255,255,255,255,255,255,255,255,0,0,0,255]),{bytesPerRow:8},[2,2]);generateMips(a,texture);
  const read=a.createBuffer({size:256,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});const encoder=a.createCommandEncoder();encoder.copyTextureToBuffer({texture,mipLevel:1},{buffer:read,bytesPerRow:256},[1,1]);a.queue.submit([encoder.finish()]);await read.mapAsync(GPUMapMode.READ);const rgba=Array.from(new Uint8Array(read.getMappedRange()).slice(0,4));read.unmap();read.destroy();texture.destroy();await b.queue.onSubmittedWorkDone();a.destroy();b.destroy();return {rgba,problems};
 });assert.deepEqual(mip.problems,[]);assert(Math.abs(mip.rgba[0]-188)<=1);assert.equal(mip.rgba[3],255);
 assert.deepEqual(errors,[]);assert.equal(await page.locator('#status').getAttribute('data-error'),null);
 console.log('PASS: all preset assets and mip chains, origami front/back dry contact for both brushes, linear-light GPU mip filtering, per-device cache, no GPU errors');
}finally{await browser.close();}
