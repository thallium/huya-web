import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFile,access} from 'node:fs/promises';
import {createApp} from '../server.js';
import {SessionManager} from '../lib/sessions.js';
const hasFFmpeg=spawnSync('ffmpeg',['-version']).status===0;
test('FFmpeg converts FLV into HLS video/audio and removes temporary files',{skip:!hasFFmpeg,timeout:20000},async()=>{
  const makeFixture=duration=>spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc=size=320x180:rate=24','-f','lavfi','-i','sine=frequency=440','-t',duration,'-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-g','48','-c:a','aac','-f','flv','pipe:1'],{maxBuffer:8*1024*1024});
  const fixture=makeFixture('21');
  assert.equal(fixture.status,0,fixture.stderr.toString());
  let probes=0, input;
  const manager=new SessionManager({fetcher:async url=>{if(url.endsWith('.m3u8')){probes++;throw Error('CDN HLS rejected');}return new Response(new ReadableStream({start(controller){input=controller;controller.enqueue(fixture.stdout);}}));}});let dir;
  try{
    const result=await manager.start({flv:'https://al-game.flv.huya.com/fixture.flv',hls:'https://al.hls.huya.com/fixture.m3u8'},'auto');assert.equal(result.mode,'remux');assert.equal(probes,1);dir=manager.get(result.id).directory;
    const playlist=await readFile(dir+'/index.m3u8','utf8');assert.ok(playlist.includes('#EXTINF:'));const segment=playlist.split('\n').find(line=>line.endsWith('.ts'));const bytes=await readFile(dir+'/'+segment);assert.equal(bytes[0],0x47);
    const probe=spawnSync('ffprobe',['-v','quiet','-show_streams','-of','json',dir+'/'+segment]);const streams=JSON.parse(probe.stdout).streams;assert.ok(streams.some(s=>s.codec_name==='h264'));assert.ok(streams.some(s=>s.codec_name==='aac'));
    assert.ok(!playlist.includes('#EXT-X-ENDLIST'));
    const session = manager.get(result.id);
    input.close();
    await session.closed;
    assert.match(session.failure, /live feed ended/);
    const app = createApp({manager,authToken:''});
    try {
      await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
      const url = new URL(result.playback, 'http://127.0.0.1:'+app.server.address().port);
      assert.equal((await fetch(url)).status,502);
      const buffered = await fetch(new URL(segment,url));
      assert.equal(buffered.status,200);
      assert.deepEqual(Buffer.from(await buffered.arrayBuffer()),bytes);
    } finally { await app.close(); }
    await assert.rejects(access(dir));
    // A clean EOF on a short FLV used to advertise one finished segment as live.
    const short=makeFixture('3.5');
    assert.equal(short.status,0,short.stderr.toString());
    const ended = new SessionManager({fetcher:async()=>new Response(short.stdout)});
    try {
      await assert.rejects(ended.start({flv:'https://al-game.flv.huya.com/short.flv'},'remux'), /live feed ended/);
      assert.equal(ended.sessions.size,0);
    } finally { await ended.close(); }
  }finally{await manager.close();}
});
test('missing FFmpeg reports an actionable error and releases the session',async()=>{
  const manager=new SessionManager({ffmpeg:'/nonexistent-huya-test/ffmpeg',fetcher:async()=>new Response(new Uint8Array([70,76,86]))});
  try{await assert.rejects(manager.start({flv:'https://al-game.flv.huya.com/fixture.flv'},'remux'),/Install FFmpeg/);assert.equal(manager.sessions.size,0);}finally{await manager.close();}
});
