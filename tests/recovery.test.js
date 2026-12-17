import test from 'node:test';
import assert from 'node:assert/strict';
import {playbackRecoveryReason, startWithFallback} from '../public/playback-recovery.js';
import {SessionManager,readyPlaylist} from '../lib/sessions.js';
import {AppError} from '../lib/huya.js';

const healthy={wanted:true,visible:true,userPaused:false,seeking:false,error:false,ended:false,paused:false,readyState:4,hasPlayed:true,now:100000,lastProgressAt:99000};
test('Safari recovery detects ended, errored, and starved live streams',()=>{
  assert.equal(playbackRecoveryReason({...healthy,paused:true,ended:true}),'Live stream ended unexpectedly');
  assert.equal(playbackRecoveryReason({...healthy,error:true}),'Playback error');
  assert.equal(playbackRecoveryReason({...healthy,lastProgressAt:69000}),'Live stream stopped advancing');
  assert.equal(playbackRecoveryReason({...healthy,paused:true,readyState:2,lastProgressAt:69000}),'Live stream stopped advancing');
  assert.equal(playbackRecoveryReason({...healthy,hasPlayed:false,lastProgressAt:54000}),'Stream did not start');
});
test('manual pauses, stopped streams, background tabs and seeking are not restarted',()=>{
  for(const state of [{paused:true,readyState:4,lastProgressAt:1},{paused:true,userPaused:true,readyState:2,lastProgressAt:1},{wanted:false,error:true},{visible:false,ended:true},{seeking:true,lastProgressAt:1},{lastProgressAt:80000},{hasPlayed:false,lastProgressAt:60000}])assert.equal(playbackRecoveryReason({...healthy,...state}),null);
});
const playlist=()=>new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:4,\nsegment.ts');
test('expiring HLS signatures are renewed once for concurrent playlist requests',async()=>{
  let refreshes=0;const fetched=[];
  const old='https://al.hls.huya.com/live.m3u8?wsTime='+Math.floor((Date.now()+20000)/1000).toString(16);
  const fresh='https://al.hls.huya.com/live.m3u8?wsTime='+Math.floor((Date.now()+300000)/1000).toString(16);
  const manager=new SessionManager({fetcher:async url=>{fetched.push(String(url));return playlist();}});
  try{
    const result=await manager.start({hls:old},'hls',{refreshStream:async()=>{refreshes++;await new Promise(resolve=>setImmediate(resolve));return {hls:fresh};}});
    const session=manager.get(result.id);await Promise.all([manager.fetchPlaylist(session),manager.fetchPlaylist(session),manager.fetchPlaylist(session)]);
    assert.equal(refreshes,1);assert.equal(session.upstream,fresh);assert.deepEqual(fetched,[old,fresh,fresh,fresh]);
    session.lastRefresh=Date.now()-180000;session.lastRefreshAttempt=0;await manager.fetchPlaylist(session);assert.equal(refreshes,1);
  }finally{await manager.close();}
});
test('CDN authorization failure refreshes a signed URL and retries only once',async()=>{
  const old='https://al.hls.huya.com/old.m3u8',fresh='https://al.hls.huya.com/fresh.m3u8';let requests=0,refreshes=0;
  const denied=()=>Object.assign(new AppError('CDN rejected the URL'),{upstreamStatus:403});
  const manager=new SessionManager({fetcher:async url=>{requests++;if(requests>1&&String(url)===old)throw denied();return playlist();}});
  try{
    const result=await manager.start({hls:old},'hls',{refreshStream:async()=>{refreshes++;return {hls:fresh};}});
    await manager.fetchPlaylist(manager.get(result.id));assert.equal(requests,3);assert.equal(refreshes,1);
    manager.fetcher=async()=>{throw denied();};await assert.rejects(manager.fetchPlaylist(manager.get(result.id)),{upstreamStatus:403});assert.equal(refreshes,1);
  }finally{await manager.close();}
});
test('a failed renewal keeps a still-working stream and stopping cancels pending renewal',async()=>{
  const old='https://al.hls.huya.com/live.m3u8?wsTime=1';const manager=new SessionManager({fetcher:async()=>playlist()});
  try{
    const result=await manager.start({hls:old},'hls',{refreshStream:async()=>{throw Error('Huya unavailable');}});const s=manager.get(result.id);
    assert.equal((await manager.fetchPlaylist(s)).status,200);assert.equal(s.upstream,old);
    let finish;s.lastRefreshAttempt=0;s.refreshStream=()=>new Promise(resolve=>finish=resolve);
    const pending=manager.fetchPlaylist(s);await new Promise(resolve=>setImmediate(resolve));await manager.stop(s.id);finish({hls:'https://al.hls.huya.com/new.m3u8'});
    await assert.rejects(pending,{status:409});assert.equal(s.upstream,old);
  }finally{await manager.close();}
});
test('live conversion waits for a complete playback window instead of a single startup segment',()=>{
  const header='#EXTM3U\n#EXT-X-TARGETDURATION:4\n';const segment='#EXTINF:4.000000,\nsegment.ts\n';
  assert.equal(readyPlaylist(header),false);assert.equal(readyPlaylist(header+segment),false);assert.equal(readyPlaylist(header+segment.repeat(2)),false);assert.equal(readyPlaylist(header+segment.repeat(3)),true);
  assert.equal(readyPlaylist(header+'#EXTINF:1,\nshort.ts\n'.repeat(3)),false);
  assert.equal(readyPlaylist(header+segment+'#EXT-X-ENDLIST\n'),false);
});

test('Automatic mode rejects a short CDN window while explicit HLS remains selectable',async()=>{
  const manager=new SessionManager({fetcher:async()=>new Response('#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nfirst.ts\n#EXTINF:1,\nsecond.ts\n')});
  let conversions=0;manager.remux=async()=>{conversions++;};
  try{
    const stream={hls:'https://al.hls.huya.com/live.m3u8',flv:'https://al-game.flv.huya.com/live.flv'};
    const automatic=await manager.start(stream,'auto');assert.equal(automatic.mode,'remux');assert.equal(conversions,1);
    const direct=await manager.start(stream,'hls');assert.equal(direct.mode,'hls');assert.equal(conversions,1);
  }finally{await manager.close();}
});

test('ended HLS is never offered as live, even with a full buffer', async () => {
  const ended = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + '#EXTINF:4,\nvideo.ts\n'.repeat(4) + '#EXT-X-ENDLIST\n';
  assert.equal(readyPlaylist(ended), false);
  const manager = new SessionManager({fetcher: async () => new Response(ended)});
  const stream = {hls:'https://al.hls.huya.com/live.m3u8', flv:'https://al.flv.huya.com/live.flv'};
  try {
    await assert.rejects(manager.start(stream,'hls'), /already ended/);
    assert.equal(manager.sessions.size,0);
    manager.remux = async () => {};
    assert.equal((await manager.start(stream,'auto')).mode,'remux');
  } finally { await manager.close(); }
});

const streams = ['AL','TX','HS','OTHER'].map(cdn => ({cdn, name:cdn+'_source', bitrate:0}));
const options = {streams:[streams[0], {cdn:'AL',bitrate:500}, ...streams], selected:streams[0], mode:'auto', cancelled:()=>false};
test('automatic startup skips failed CDNs and retains quality and actual selection', async () => {
  const calls = [];
  const start = async (s, mode) => {
    calls.push([s.cdn, mode]);
    if (s !== streams[2]) throw new AppError('feed ended');
    return {id:'working'};
  };
  const result = await startWithFallback({...options,start});
  assert.deepEqual(calls,[['AL','auto'],['TX','auto'],['HS','auto']]);
  assert.equal(result.stream,streams[2]);
  assert.equal(result.session.id,'working');
});

test('recovery rotates a dropped conversion and tries conversion after HLS failure', async () => {
  const start = async (s,mode) => mode;
  const converted = await startWithFallback({...options,start,recoveringFrom:'remux'});
  assert.equal(converted.stream,streams[1]);
  assert.equal(converted.session,'auto');
  const direct = await startWithFallback({...options,start,recoveringFrom:'hls'});
  assert.equal(direct.stream,streams[0]);
  assert.equal(direct.session,'remux');
});

test('fallback respects Stop, manual methods, server limits and a three-CDN cap', async () => {
  for (const [mode,status,count] of [['hls',502,1],['remux',502,1],['auto',429,1],['auto',502,3]]) {
    let attempts=0;
    const start=async()=>{attempts++;throw new AppError('unavailable',status);};
    await assert.rejects(startWithFallback({...options,mode,start}),count===3?/No tested CDN/:/unavailable/);
    assert.equal(attempts,count);
  }
  let attempts=0;
  const start=async()=>{attempts++;throw new AppError('disconnected');};
  assert.equal(await startWithFallback({...options,start,cancelled:()=>attempts>0}),null);
  assert.equal(attempts,1);
});

test('short automatic HLS windows require advancing, downloadable media', async () => {
  const stream = {hls:'https://al.hls.huya.com/live.m3u8',flv:'https://al.flv.huya.com/live.flv'};
  const window = n => '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:' + n + '\n' +
    [n,n+1,n+2].map(i => '#EXTINF:1,\n'+i+'.ts\n').join('');
  await Promise.all(['live','stale','ended','missing','html','unsafe','empty'].map(async scenario => {
    let calls=0, probe;
    const manager=new SessionManager({fetcher:async url=>{
      if (calls++ === 0) return new Response(window(10));
      if (url===stream.hls) {
        if (scenario==='stale') return new Response(window(10));
        if (scenario==='ended') return new Response(window(11)+'#EXT-X-ENDLIST\n');
        if (scenario==='unsafe') return new Response(window(11).replace('13.ts','http://localhost/13.ts'));
        return new Response(window(11));
      }
      probe=url;
      if (scenario==='missing') throw new AppError('missing');
      if (scenario==='html') return new Response('<html>error</html>',{headers:{'content-type':'text/html'}});
      return new Response(new Uint8Array(scenario==='empty'?0:188));
    }});
    manager.remux=async()=>{};
    try {
      const result=await manager.start(stream,'auto');
      assert.equal(result.mode,scenario==='live'?'hls':'remux',scenario);
      assert.equal(probe,['stale','ended','unsafe'].includes(scenario)?undefined:'https://al.hls.huya.com/13.ts',scenario);
    } finally {await manager.close();}
  }));
});
