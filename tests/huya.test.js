import test from 'node:test';
import assert from 'node:assert/strict';
import {channelFrom,parsePage,streamParams,streamsFrom,safeMediaURL,metadataFromProfile} from '../lib/huya.js';
import {rewritePlaylist,SessionManager} from '../lib/sessions.js';

const anticode='fm=cHJlZml4XyQwXyQxXyQyXyQz&wsTime=abcdef&ctype=huya_live&fs=bgct';
const data={data:[{gameLiveInfo:{nick:'主播',roomName:'A } and " quoted title',liveId:'123'},gameStreamInfoList:[{sCdnType:'AL',sStreamName:'example',sFlvUrl:'http://al-game.flv.huya.com/src',sFlvUrlSuffix:'flv',sFlvAntiCode:anticode,sHlsUrl:'http://al.hls.huya.com/src',sHlsUrlSuffix:'m3u8',sHlsAntiCode:anticode}]}],vMultiStreamInfo:[{iBitRate:0,iCodecType:0},{iBitRate:2000,iCodecType:0},{iBitRate:14000,iCodecType:1}]};
test('validates and normalizes Huya room inputs',()=>{
  for(const input of ['660000','https://www.huya.com/660000?foo=1','http://huya.com/660000/'])assert.equal(channelFrom(input),'660000');
  for(const input of ['https://huya.com.evil.test/660000','https://huya.com@evil.test/room','https://huya.com:1234/room','http://127.0.0.1/room','https://huya.com/a/b','', '../room'])assert.throws(()=>channelFrom(input));
});
test('parses both JSON and base64 configs without evaluating code',()=>{
  for(const value of [JSON.stringify(data),JSON.stringify(Buffer.from(JSON.stringify(data)).toString('base64'))])assert.deepEqual(parsePage(`<script>var hyPlayerConfig = {stream: ${value}, other: 1};</script>`),data);
  assert.throws(()=>parsePage('<script>var hyPlayerConfig = {stream: (()=>42)()};</script>'));
  assert.throws(()=>parsePage('<html>offline</html>'),{status:404});
});
test('matches an independently computed Python signature vector',()=>{
  const result=streamParams(anticode,'example',2000,12345678,1700000000123);
  assert.equal(result.get('wsSecret'),'cd002d658749068166913a31aecb27eb');
  assert.equal(result.get('u'),'3160493568');assert.equal(result.get('seqid'),'1700012345801');
  assert.equal(result.get('ratio'),'2000');assert.equal(result.get('codec'),'264');
  assert.deepEqual(streamParams(anticode.replaceAll('&','&amp;'),'example',2000,12345678,1700000000123),result);
});
test('builds HTTPS HLS/FLV variants and excludes HEVC-only qualities',()=>{
  const result=streamsFrom(data);assert.equal(result.streams.length,2);assert.equal(result.streams[0].name,'al_source');
  assert.ok(result.streams[0].hls.startsWith('https://al.hls.huya.com/src/example.m3u8?'));
  assert.equal(new URL(result.streams[0].hls).searchParams.has('ratio'),false);
  assert.equal(new URL(result.streams[0].flv).searchParams.get('ratio'),'0');
  assert.equal(new URL(result.streams[1].hls).searchParams.get('ratio'),'2000');
  assert.ok(result.streams[1].flv.includes('ratio=2000'));assert.equal(result.author,'主播');
});
test('rejects arbitrary or insecure media URLs',()=>{
  for(const url of ['http://al.hls.huya.com/a','https://127.0.0.1/a','https://huya.com.evil.test/a','https://al.hls.huya.com:444/a','https://user@al.hls.huya.com/a','file:///etc/passwd'])assert.throws(()=>safeMediaURL(url));
});
test('rewrites segments, variants, keys, maps and alternate tracks',()=>{
  const targets=[];
  const text='#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio?id=1"\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvariant?id=2\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\nseg.ts\n';
  const result=rewritePlaylist(text,'https://al.hls.huya.com/live/index.m3u8',(url,playlist)=>{targets.push({url,playlist});return '/local/'+targets.length;});
  assert.equal(targets.length,5);assert.equal(targets[0].playlist,true);assert.equal(targets[1].playlist,true);assert.equal(targets[2].playlist,false);assert.equal(targets[4].url,'https://al.hls.huya.com/live/seg.ts');assert.ok(result.includes('URI="/local/3"'));
  assert.throws(()=>rewritePlaylist('#EXTM3U\nhttp://127.0.0.1/secret','https://al.hls.huya.com/a',()=>'/local'));
});
test('HLS session cleanup, bounded assets and startup failures',async()=>{
  const manager=new SessionManager({maxSessions:1,fetcher:async()=>new Response('#EXTM3U\n#EXTINF:4,\nseg.ts')});
  try {
    const s=await manager.start({hls:'https://al.hls.huya.com/live.m3u8'},'hls');assert.equal(s.mode,'hls');
    await assert.rejects(manager.start({hls:'https://al.hls.huya.com/live.m3u8'}),{status:429});
    const record=manager.get(s.id);for(let i=0;i<1600;i++)manager.register(record,'https://al.hls.huya.com/'+i+'.ts',false);assert.equal(record.assets.size,1500);assert.equal(record.byURL.size,1500);
    await manager.stop(s.id);assert.throws(()=>manager.get(s.id),{status:404});
    await assert.rejects(manager.start({},'invalid'),{status:400});
    await assert.rejects(manager.start({},'remux'));assert.equal(manager.sessions.size,0);
  }finally{await manager.close();}
});


test('room status supports offline names and never infers offline from missing data',()=>{
  const profile={status:200,data:{liveStatus:'ON',profileInfo:{nick:'Streamer'},liveData:{introduction:'Title'}}};
  const online=metadataFromProfile(profile,'660000');assert.equal(online.status,'online');assert.equal(online.author,'Streamer');assert.ok(Number.isFinite(online.checkedAt));
  assert.equal(metadataFromProfile({status:200,data:{liveStatus:'REPLAY'}},'123').status,'replay');
  const offline=metadataFromProfile({status:200,data:{liveStatus:'OFF',profileInfo:{nick:'Offline streamer'},stream:null}},'123');
  assert.equal(offline.status,'offline');assert.equal(offline.author,'Offline streamer');
  for(const liveStatus of [undefined,null,'',false,'unexpected'])assert.equal(metadataFromProfile({status:200,data:{liveStatus}},'123').status,'unknown');
  assert.equal(metadataFromProfile({status:200,data:{realLiveStatus:'OFF'}},'123').status,'offline');
  assert.throws(()=>metadataFromProfile({status:422,data:null},'123'),{status:404});
  assert.throws(()=>metadataFromProfile({status:500,data:null},'123'),{status:502});
});
