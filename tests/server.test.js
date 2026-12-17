import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../server.js';

test('HTTP API resolves rooms, starts/stops sessions, rejects injection and cross-origin changes',async()=>{
  const manager={start:async()=>({id:'a'.repeat(48),mode:'hls',playback:'/hls/test/index.m3u8'}),stop:async()=>{},close:async()=>{}};
  let metadataCalls=0;
  const app=createApp({manager,metadataResolver:async()=>{metadataCalls++;return {channel:'660000',title:'Title',author:'Author',status:'offline',checkedAt:123};},resolver:async()=>({channel:'660000',title:'Title',author:'Author',streams:[{name:'al_source',cdn:'AL',label:'Source',bitrate:0,flv:'https://private-signed-url'}]})});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+app.server.address().port;
  const post=(path,data,headers={})=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(data)});
  try {
    const page=await fetch(base);assert.equal(page.status,200);assert.equal(page.headers.get('cache-control'),'no-cache');
    const html=await page.text();assert.ok(html.includes('playsinline'));
    const scriptPath=html.match(/src="(\/app\.js\?v=[a-f0-9]{16})"/)[1];
    assert.match(html,/href="\/style\.css\?v=[a-f0-9]{16}"/);
    const script=await fetch(base+scriptPath);assert.equal(script.status,200);assert.equal(script.headers.get('cache-control'),'no-cache');
    let response=await post('/api/resolve',{room:'660000'});assert.equal(response.status,200);const room=await response.json();assert.equal(room.streams[0].flv,undefined);
    response=await post('/api/resolve',{room:'660000',metadataOnly:true});assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{channel:'660000',title:'Title',author:'Author',status:'offline',checkedAt:123});
    response=await post('/api/resolve',{room:'https://www.huya.com/660000',metadataOnly:true});assert.equal(response.status,200);assert.equal((await response.json()).status,'offline');assert.equal(metadataCalls,1);
    response=await post('/api/sessions',{resolution:room.id,stream:'al_source'});assert.equal(response.status,201);
    response=await post('/api/sessions',{resolution:room.id,stream:'https://evil.test'});assert.equal(response.status,400);
    response=await post('/api/resolve',{room:'660000'},{origin:'https://evil.test'});assert.equal(response.status,403);
    response=await fetch(base+'/api/sessions/'+'a'.repeat(48),{method:'DELETE'});assert.equal(response.status,200);
    assert.equal((await fetch(base+'/.env')).status,404);
    assert.equal((await fetch(base+'/api/media?url=http://127.0.0.1')).status,404);
  }finally{await app.close();}
});
test('optional server password protects pages and API',async()=>{
  const app=createApp({authToken:'test-password'});await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+app.server.address().port;
  try{assert.equal((await fetch(base)).status,401);assert.equal((await fetch(base+'/api/health',{headers:{authorization:'Basic '+Buffer.from('user:test-password').toString('base64')}})).status,200);}finally{await app.close();}
});

test('HLS renewal stays on the original broadcast, CDN and bitrate', async () => {
  let renew;
  const manager={
    async start(stream,mode,{refreshStream}) {renew=refreshStream;return {id:'b'.repeat(48),mode};},
    async close() {},
  };
  const stream={name:'al_source',cdn:'AL',bitrate:0,hls:'https://al.hls.huya.com/current.m3u8'};
  const original={channel:'660000',liveId:'broadcast1',streams:[stream]};
  let room=original;
  const app=createApp({manager,authToken:'',resolver:async()=>room});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const post=async(path,data)=>fetch('http://127.0.0.1:'+app.server.address().port+path,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
  });
  try {
    const selection=await (await post('/api/resolve',{room:'660000'})).json();
    assert.equal(selection.streams[0].hls,undefined);
    const started=await post('/api/sessions',{resolution:selection.id,stream:stream.name,mode:'hls'});
    assert.equal(started.status,201);
    for (const change of [{channel:'123'}, {liveId:'broadcast2'}, {streams:[{...stream,cdn:'TX'}]}, {streams:[{...stream,bitrate:500}]}]) {
      room={...original,...change};
      assert.equal(await renew(),undefined);
    }
    room={...original,streams:[{...stream,hls:'https://al.hls.huya.com/new.m3u8'}]};
    assert.equal((await renew()).hls,room.streams[0].hls);
  } finally {await app.close();}
});
