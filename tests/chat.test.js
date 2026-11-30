import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JceReader,jceInt,jceString,jceBytes,jceStruct,jceList,command,groupRegistration,decodeChatFrame} from '../lib/chat-protocol.js';
import {ChatHub} from '../lib/chat.js';
import {createApp} from '../server.js';

function push(text='Hello <script>alert(1)</script>', batch=false) {
  const notice=Buffer.concat([jceStruct(0,Buffer.concat([jceInt(0,42),jceString(2,'Viewer')])),jceString(3,text)]);
  if(batch)return command(22,Buffer.concat([jceString(0,'chat:42'),jceList(1,[jceStruct(0,Buffer.concat([jceInt(0,1400),jceBytes(1,notice)]))])]));
  return command(7,Buffer.concat([jceInt(0,0),jceInt(1,1400),jceBytes(2,notice)]));
}
class FakeSocket extends EventTarget {
  constructor(){super();this.sent=[];this.closed=false;}
  send(value){this.sent.push(value);}
  close(){this.closed=true;this.dispatchEvent(new Event('close'));}
  open(){this.dispatchEvent(new Event('open'));}
  frame(value){this.dispatchEvent(new MessageEvent('message',{data:value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength)}));}
}
function fakeHub(options={}) {
  const sockets=[];let resolves=0;
  const hub=new ChatHub({resolveRoom:async()=>{resolves++;return {uid:'42',status:'online'};},socketFactory:()=>{const socket=new FakeSocket();sockets.push(socket);return socket;},...options});
  return {hub,sockets,get resolves(){return resolves;}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('group registration matches the independent JCE byte vector',()=>{
  assert.equal(groupRegistration('42').toString('hex'),'00101d0000170900020607636861743a343206076c6976653a34321600');
});
test('legacy and batched chat pushes decode Unicode as text and cap message size',()=>{
  for(const batch of [false,true]) {
    const decoded=decodeChatFrame(push('你好 <b>text only</b>',batch));
    assert.deepEqual(decoded.messages,[{author:'Viewer',text:'你好 <b>text only</b>'}]);
    assert.equal(decodeChatFrame(push('x'.repeat(3000),batch)).messages[0].text.length,2000);
  }
  assert.deepEqual(decodeChatFrame(command(6)).messages,[]);
  assert.deepEqual(decodeChatFrame(command(7,Buffer.concat([jceInt(1,6501),jceBytes(2,Buffer.from('not chat'))]))).messages,[]);
});
test('malformed or oversized binary frames are rejected with bounded parsing',()=>{
  assert.throws(()=>new JceReader(Buffer.alloc(2*1024*1024+1)));
  assert.throws(()=>decodeChatFrame(Buffer.from([0x1d,0,0,100])));
  assert.throws(()=>new JceReader(Buffer.from([0x0a])).record());
  assert.throws(()=>new JceReader(Buffer.from([0x09,0x00,0xff])).record());
});
test('viewers share one receive-only connection and cleanup stops retries',async()=>{
  const f=fakeHub();const first=[],second=[];
  const a=f.hub.subscribe('660527',(event,data)=>first.push({event,data}));
  const b=f.hub.subscribe('660527',(event,data)=>second.push({event,data}));
  await tick();assert.equal(f.resolves,1);assert.equal(f.sockets.length,1);
  const socket=f.sockets[0];socket.open();
  assert.deepEqual(socket.sent.map(frame=>new JceReader(frame).record()[0]),[16,5]);
  socket.frame(command(17,jceInt(0,0)));socket.frame(push());
  assert.equal(first.at(-1).event,'message');assert.equal(second.at(-1).data.author,'Viewer');assert.equal(first.at(-1).data.text,'Hello <script>alert(1)</script>');
  a();assert.equal(socket.closed,false);b();assert.equal(socket.closed,true);
  await delay(15);assert.equal(f.hub.rooms.size,0);assert.equal(f.hub.clients,0);assert.equal(f.sockets.length,1);f.hub.close();
});
test('chat reconnects after upstream loss and enforces room/client limits',async()=>{
  const f=fakeHub({retryMs:5,maxRooms:1,maxClients:2});
  const a=f.hub.subscribe('660527',()=>{}),b=f.hub.subscribe('660527',()=>{});
  assert.throws(()=>f.hub.subscribe('660527',()=>{}),{status:429});assert.throws(()=>f.hub.subscribe('660000',()=>{}),{status:429});
  await tick();f.sockets[0].dispatchEvent(new Event('error'));await delay(30);assert.equal(f.sockets.length,2);
  a();b();f.hub.close();assert.equal(f.sockets[1].closed,true);
});
test('offline rooms retry without sockets; disconnect cancels pending room lookup',async()=>{
  const f=fakeHub({resolveRoom:async()=>({uid:'42',status:'offline'})});const events=[];
  const stop=f.hub.subscribe('688',(event,data)=>events.push(data));await tick();assert.equal(events.at(-1).state,'offline');assert.equal(f.sockets.length,0);stop();f.hub.close();
  let finish,signal;
  const pending=fakeHub({resolveRoom:(_channel,options)=>{signal=options.signal;return new Promise(resolve=>finish=resolve);}});
  const cancel=pending.hub.subscribe('660527',()=>{});cancel();assert.equal(signal.aborted,true);finish({uid:'42',status:'online'});await tick();assert.equal(pending.sockets.length,0);pending.hub.close();
});
test('SSE delivers chat, disables proxy buffering, rejects cross-site requests, and releases sockets',async()=>{
  const f=fakeHub(),app=createApp({chat:f.hub});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+app.server.address().port;
  const controller=new AbortController();
  try {
    const blocked=await fetch(base+'/api/chat?room=660527',{headers:{origin:'https://evil.test'}});assert.equal(blocked.status,403);
    const response=await fetch(base+'/api/chat?room=660527',{signal:controller.signal});
    assert.match(response.headers.get('content-type'),/text\/event-stream/);assert.equal(response.headers.get('x-accel-buffering'),'no');assert.match(response.headers.get('cache-control'),/no-transform/);
    const reader=response.body.getReader();let received=new TextDecoder().decode((await reader.read()).value);assert.match(received,/event: status/);
    await tick();f.sockets[0].open();f.sockets[0].frame(push('Read only test',true));
    while(!received.includes('Read only test'))received+=new TextDecoder().decode((await reader.read()).value);
    assert.match(received,/event: message/);controller.abort();await reader.cancel().catch(()=>{});await delay(30);
    assert.equal(f.hub.clients,0);assert.equal(f.sockets[0].closed,true);
  }finally{controller.abort();await app.close();}
});
