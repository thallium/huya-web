import test from 'node:test';
import assert from 'node:assert/strict';
import {playbackRecoveryReason} from '../public/playback-recovery.js';
import {SessionManager,readyPlaylist} from '../lib/sessions.js';
import {AppError,fetchMedia} from '../lib/huya.js';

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
test('CDN HTTP status is preserved for signed-URL recovery',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response('denied',{status:403}));
  await assert.rejects(fetchMedia('https://al.hls.huya.com/test.m3u8'),{upstreamStatus:403});
});

test('live conversion waits for a complete playback window instead of a single startup segment',()=>{
  const header='#EXTM3U\n#EXT-X-TARGETDURATION:4\n';const segment='#EXTINF:4.000000,\nsegment.ts\n';
  assert.equal(readyPlaylist(header),false);assert.equal(readyPlaylist(header+segment),false);assert.equal(readyPlaylist(header+segment.repeat(2)),false);assert.equal(readyPlaylist(header+segment.repeat(3)),true);
  assert.equal(readyPlaylist(header+'#EXTINF:1,\nshort.ts\n'.repeat(3)),false);
  assert.equal(readyPlaylist(header+segment+'#EXT-X-ENDLIST\n'),true);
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
