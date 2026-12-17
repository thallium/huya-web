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
    // Existing requests can finish on the working URL while a single replacement is checked.
    assert.equal(refreshes,1);
    assert.equal(session.upstream,old);
    assert.deepEqual(fetched,[old,old,old,old]);
    await session.renewal;
    assert.equal(session.upstream,fresh);
    assert.deepEqual(fetched,[old,old,old,old,fresh]);
    session.lastRefresh=Date.now()-180000;session.lastRefreshAttempt=0;await manager.fetchPlaylist(session);assert.equal(refreshes,1);
  }finally{await manager.close();}
});
test('CDN authorization failure refreshes a signed URL and retries only once',async()=>{
  const old='https://al.hls.huya.com/old.m3u8',fresh='https://al.hls.huya.com/fresh.m3u8';let requests=0,refreshes=0;
  const denied=()=>Object.assign(new AppError('CDN rejected the URL'),{upstreamStatus:403});
  const manager=new SessionManager({fetcher:async url=>{requests++;if(requests>1&&String(url)===old)throw denied();return playlist();}});
  try{
    const result=await manager.start({hls:old},'hls',{refreshStream:async()=>{refreshes++;return {hls:fresh};}});
    await manager.fetchPlaylist(manager.get(result.id));
    // Startup, two rejections, replacement validation, then one playback retry.
    assert.equal(requests,5);assert.equal(refreshes,1);
    manager.fetcher=async()=>{throw denied();};await assert.rejects(manager.fetchPlaylist(manager.get(result.id)),{upstreamStatus:403});assert.equal(refreshes,1);
  }finally{await manager.close();}
});
test('a failed renewal keeps a still-working stream and stopping cancels pending renewal',async()=>{
  const old='https://al.hls.huya.com/live.m3u8?wsTime=1';const manager=new SessionManager({fetcher:async()=>playlist()});
  try{
    const result=await manager.start({hls:old},'hls',{refreshStream:async()=>{throw Error('Huya unavailable');}});const s=manager.get(result.id);
    assert.equal((await manager.fetchPlaylist(s)).status,200);assert.equal(s.upstream,old);
    let finish;s.lastRefreshAttempt=0;s.refreshStream=()=>new Promise(resolve=>finish=resolve);
    await manager.fetchPlaylist(s);
    const pending=s.renewal;
    assert.ok(pending);
    await manager.stop(s.id);
    finish({hls:'https://al.hls.huya.com/new.m3u8'});
    assert.equal(await pending,false);
    await assert.rejects(manager.fetchPlaylist(s),{status:409});assert.equal(s.upstream,old);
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

test('recovery rotates a dropped conversion and avoids a failed HLS feed', async () => {
  const start = async (s,mode) => mode;
  const converted = await startWithFallback({...options,start,recoveringFrom:'remux'});
  assert.equal(converted.stream,streams[1]);
  assert.equal(converted.session,'auto');
  const direct = await startWithFallback({...options,start,recoveringFrom:'hls'});
  assert.equal(direct.stream,streams[1]);
  assert.equal(direct.session,'auto');
});

test('fallback respects Stop, manual methods, server limits and a three-CDN cap', async () => {
  for (const [mode,status,count] of [['hls',502,1],['remux',502,1],['auto',429,1],['auto',502,6]]) {
    let attempts=0;
    const start=async()=>{attempts++;throw new AppError('unavailable',status);};
    await assert.rejects(startWithFallback({...options,mode,start}),count===6?/No tested CDN/:/unavailable/);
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

test('a rejected, unsafe or ended replacement never displaces a working HLS URL', async () => {
  const old='https://al.hls.huya.com/current.m3u8';
  const next='https://al.hls.huya.com/replacement.m3u8';
  for (const body of ['#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST', '#EXTM3U\n#EXTINF:4,\nhttp://localhost/a.ts', 'denied', null]) {
    const manager=new SessionManager({fetcher:async url=>{
      if (url===old) return playlist();
      if (body===null) throw new AppError('rejected');
      return new Response(body);
    }});
    try {
      const result=await manager.start({hls:old},'hls',{refreshStream:async()=>({hls:next})});
      const s=manager.get(result.id);
      assert.equal(await manager.renewStream(s,true),false);
      assert.equal(s.upstream,old);
      assert.equal((await manager.fetchPlaylist(s)).status,200);
    } finally {await manager.close();}
  }
});

test('idle browser needs no playlist request to renew and Stop clears the timer', async t => {
  const now=1700000000000;
  t.mock.timers.enable({apis:['Date','setTimeout'],now});
  const url=seconds=>'https://al.hls.huya.com/live.m3u8?wsTime='+(now/1000+seconds).toString(16);
  let calls=0;
  const manager=new SessionManager({fetcher:async()=>playlist()});
  try {
    const result=await manager.start({hls:url(60)},'hls',{refreshStream:async()=>{
      calls++;
      return {hls:url(120)};
    }});
    const session=manager.get(result.id);
    t.mock.timers.tick(14999);
    assert.equal(calls,0);
    t.mock.timers.tick(1);
    await session.renewal;
    assert.equal(calls,1);
    assert.equal(session.upstream,url(120));
    await manager.stop(result.id);
    t.mock.timers.tick(70000);
    assert.equal(calls,1);
  } finally {await manager.close();}
});

test('automatic selection checks all HLS lines before a single conversion', async () => {
  const calls=[];
  const manager=new SessionManager({fetcher:async url=>{
    calls.push(url);
    throw new AppError('HLS unavailable');
  }});
  manager.remux=async(s,url)=>{calls.push(url);};
  try {
    const result=await startWithFallback({...options,start:(stream,mode,hlsOnly)=>
      manager.start({hls:stream.cdn+'.m3u8',flv:stream.cdn+'.flv'},mode,{hlsOnly})});
    assert.deepEqual(calls,['AL.m3u8','TX.m3u8','HS.m3u8','AL.flv']);
    assert.equal(result.session.mode,'remux');
    assert.equal(manager.sessions.size,1);
    await assert.rejects(manager.start({flv:'AL.flv'},'hls'),/No HLS/);
    assert.equal(manager.sessions.size,1);
  } finally {await manager.close();}
});

function liveWindow(sequence, segment, extra='') {
  return '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:' + sequence + '\n' + extra +
    [segment,segment+1,segment+2].map(n=>'#EXTINF:2,\n'+n+'.ts?signature='+sequence+'\n').join('');
}

test('renewal preserves the browser timeline across resets, late responses and subsequent updates', async () => {
  const old='https://al.hls.huya.com/before.m3u8', fresh='https://al.hls.huya.com/after.m3u8';
  let n=5, late;
  const manager=new SessionManager({fetcher:async url=>{
    if (url===fresh) return new Response(liveWindow(n,n));
    if (late) return new Promise(resolve=>{late=resolve;});
    return new Response(liveWindow(1004,4));
  }});
  try {
    const {id}=await manager.start({hls:old},'hls',{refreshStream:async()=>({hls:fresh})});
    const session=manager.get(id);
    late=true;
    const pending=manager.readLivePlaylist(session);
    assert.equal(await manager.renewStream(session,true),true);
    late(new Response(liveWindow(1004,4)));
    const first=await pending;
    assert.equal(first.url,fresh);
    assert.match(first.text,/MEDIA-SEQUENCE:1005\n/);
    assert.match(first.text,/7\.ts\?signature=5/);
    n=8;
    assert.match((await manager.readLivePlaylist(session)).text,/MEDIA-SEQUENCE:1008\n/);
  } finally {await manager.close();}
});

test('renewal rejects an unanchored rewind or an encrypted sequence reset',async()=>{
  const old='https://al.hls.huya.com/old.m3u8', fresh='https://al.hls.huya.com/new.m3u8';
  for (const next of [liveWindow(1,27),liveWindow(1,5,'#EXT-X-KEY:METHOD=AES-128,URI="key"\n')]) {
    const manager=new SessionManager({fetcher:async url=>new Response(url===old?liveWindow(1004,4):next)});
    try {
      const {id}=await manager.start({hls:old},'hls',{refreshStream:async()=>({hls:fresh})});
      const session=manager.get(id);
      assert.equal(await manager.renewStream(session,true),false);
      assert.equal(session.upstream,old);
    } finally {await manager.close();}
  }
});

test('a transient playlist 403 recovers without replacing the signed URL', async () => {
  let requests=0, refreshes=0;
  const manager=new SessionManager({fetcher:async()=>{
    if (++requests===2) throw Object.assign(new AppError('rejected'),{upstreamStatus:403});
    return playlist();
  }});
  try {
    const {id}=await manager.start({hls:'https://al.hls.huya.com/live.m3u8'},'hls',{refreshStream:async()=>{refreshes++;}});
    const session=manager.get(id);
    assert.match((await manager.readLivePlaylist(session)).text,/segment.ts/);
    assert.equal(requests,3);
    assert.equal(refreshes,0);
  } finally {await manager.close();}
});

test('Direct HLS recovery skips missing segments, stays at source quality and never converts',async()=>{
  const calls=[];
  const manager=new SessionManager({fetcher:async url=>{
    const {hostname,pathname}=new URL(url);
    if (pathname.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:42\n#EXT-X-TARGETDURATION:3\n'+
      [42,43,44].map(n=>'#EXTINF:3,\n'+n+'.ts\n').join(''));
    if (hostname.startsWith('tx.')) throw new AppError('missing segment');
    return new Response(new Uint8Array(188));
  }});
  const start=(stream,mode,hlsOnly)=>{
    calls.push([stream.name,mode,hlsOnly]);
    return manager.start({hls:'https://'+stream.cdn.toLowerCase()+'.hls.huya.com/live.m3u8'},mode,{hlsOnly});
  };
  try {
    const result=await startWithFallback({...options,mode:'hls',recoveringFrom:'hls',start});
    assert.equal(result.stream,streams[2]);
    assert.deepEqual(calls,[['TX_source','hls',true],['HS_source','hls',true]]);
    assert.equal(manager.sessions.size,1);
  } finally {await manager.close();}
});

test('Direct HLS recovery retries the original line last and respects Stop',async()=>{
  const calls=[];
  const config={...options,mode:'hls',recoveringFrom:'hls',selected:streams[1],start:async stream=>{
    calls.push(stream.cdn);
    if(stream!==streams[1])throw new AppError('rejected');
    return {mode:'hls'};
  }};
  await startWithFallback(config);
  assert.deepEqual(calls,['HS','OTHER','TX']);
  calls.length=0;
  assert.equal(await startWithFallback({...config,cancelled:()=>calls.length>0}),null);
  assert.deepEqual(calls,['HS']);
});

test('HLS recovers earlier only when previously playing and out of buffer',()=>{
  const stalled={...healthy,mode:'hls',readyState:2,lastProgressAt:90000};
  assert.equal(playbackRecoveryReason(stalled),'Live stream stopped advancing');
  for(const change of [{lastProgressAt:90001},{readyState:3},{hasPlayed:false},{mode:'remux'},{userPaused:true},{seeking:true},{visible:false}]) {
    assert.equal(playbackRecoveryReason({...stalled,...change}),null);
  }
});
