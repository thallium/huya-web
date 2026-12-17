import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { timingSafeEqual, createHash } from 'node:crypto';
import { AppError, boundedText, fetchMedia, resolveRoom, resolveRoomMetadata, channelFrom } from './lib/huya.js';
import { SessionManager, newId, rewritePlaylist, playbackEvent } from './lib/sessions.js';
import { ChatHub } from './lib/chat.js';

const publicDir=fileURLToPath(new URL('./public/',import.meta.url));
function json(res,status,data) {res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(data));}
async function body(req) {
  let text='';for await(const chunk of req){text+=chunk;if(text.length>4096)throw new AppError('Request is too large.',413);}
  try{return JSON.parse(text);}catch{throw new AppError('Invalid JSON request.',400);}
}
export function createApp({manager=new SessionManager(),chat=new ChatHub(),resolver=resolveRoom,metadataResolver=resolveRoomMetadata,authToken=process.env.AUTH_TOKEN||''}={}) {
  const resolutions=new Map(),metadataCache=new Map();let resolving=0;
  const cleanup=setInterval(()=>{for(const [id,r] of resolutions)if(r.expires<Date.now())resolutions.delete(id);},30000).unref();
  const server=createServer(async(req,res)=>{
    res.setHeader('x-content-type-options','nosniff');res.setHeader('referrer-policy','no-referrer');
    try {
      const url=new URL(req.url,'http://localhost');
      if(authToken) {
        let provided='';try{const raw=(req.headers.authorization||'').replace(/^Basic /,'');provided=Buffer.from(raw,'base64').toString().split(':').slice(1).join(':');}catch{}
        if(!provided || Buffer.byteLength(provided)!==Buffer.byteLength(authToken) || !timingSafeEqual(Buffer.from(provided),Buffer.from(authToken))) {res.writeHead(401,{'www-authenticate':'Basic realm="Huya Player"','cache-control':'no-store'});res.end('Enter any username and the server password.');return;}
      }
      if(['POST','DELETE'].includes(req.method) || url.pathname==='/api/chat') {
        if(req.headers['sec-fetch-site']==='cross-site')throw new AppError('Cross-site request rejected.',403);
        if(req.headers.origin){let origin;try{origin=new URL(req.headers.origin);}catch{throw new AppError('Invalid origin.',403);}if(origin.host!==req.headers.host)throw new AppError('Cross-site request rejected.',403);}
      }
      if(req.method==='GET' && url.pathname==='/api/health')return json(res,200,{ok:true});
      if(req.method==='GET' && url.pathname==='/api/chat') {
        const channel=channelFrom(url.searchParams.get('room'));
        const send=(event,data)=>{
          if(res.destroyed || res.writableEnded)return;
          if(res.writableLength>65536){res.destroy();return;}
          if(!res.headersSent)res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-cache, no-transform','connection':'keep-alive','x-accel-buffering':'no'});
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const unsubscribe=chat.subscribe(channel,send);
        const heartbeat=setInterval(()=>{
          if(res.writableLength>65536)res.destroy();
          else if(!res.destroyed)res.write(': keepalive\n\n');
        },15000).unref();
        res.once('close',()=>{clearInterval(heartbeat);unsubscribe();});
        return;
      }
      if(req.method==='POST' && url.pathname==='/api/resolve') {
        const input=await body(req);
        const metadataOnly=input.metadataOnly===true;
        const channel=metadataOnly?channelFrom(input.room):null;
        const cached=metadataOnly?metadataCache.get(channel):null;
        if(cached && cached.expires>Date.now())return json(res,200,cached.info);
        if(resolving>=4 || (!metadataOnly && resolutions.size>=100))throw new AppError('Server is busy. Try again shortly.',429);
        resolving++;
        let room;try{room=await (metadataOnly?metadataResolver:resolver)(input.room,{fresh:input.fresh===true});}finally{resolving--;}
        // Saved-room name lookups must not consume playback resolution slots.
        if(metadataOnly){
          if(metadataCache.size>=100)metadataCache.delete(metadataCache.keys().next().value);
          metadataCache.set(channel,{info:room,expires:Date.now()+30000});
          return json(res,200,room);
        }
        const id=newId();resolutions.set(id,{room,expires:Date.now()+5*60*1000});
        return json(res,200,{id,channel:room.channel,title:room.title,author:room.author,streams:room.streams.map(({name,cdn,bitrate,label})=>({name,cdn,bitrate,label}))});
      }
      if(req.method==='POST' && url.pathname==='/api/sessions') {
        const input=await body(req),r=resolutions.get(input.resolution);
        if(!r || r.expires<Date.now())throw new AppError('Room link expired. Load the room again.',410);
        const stream=r.room.streams.find(s=>s.name===input.stream);if(!stream)throw new AppError('Unknown stream.',400);
        const session=await manager.start(stream,input.mode||'auto',{hlsOnly:input.hlsOnly===true,refreshStream:async()=>{
          const refreshed=await resolver(r.room.channel,{fresh:true});
          if (refreshed.channel !== r.room.channel ||
              (r.room.liveId && refreshed.liveId !== r.room.liveId)) return undefined;
          return refreshed.streams.find(candidate => candidate.name === stream.name &&
            candidate.bitrate === stream.bitrate && candidate.cdn === stream.cdn);
        }});
        if(res.destroyed){await manager.stop(session.id);return;}
        return json(res,201,session);
      }
      const sessionRoute=url.pathname.match(/^\/api\/sessions\/([a-f0-9]{48})$/);
      if(sessionRoute && req.method==='DELETE'){await manager.stop(sessionRoute[1]);return json(res,200,{ok:true});}
      const media=url.pathname.match(/^\/hls\/([a-f0-9]{48})\/([a-f0-9]{48}|index\.m3u8|segment-\d{9}\.ts)$/);
      if(media && req.method==='GET') {
        const s=manager.get(media[1]),asset=media[2];
        // Let clients finish already advertised segments while the playlist signals recovery.
        if (s.failure && asset === 'index.m3u8') throw new AppError(s.failure);
        if(s.mode==='remux') {
          if(asset!=='index.m3u8' && !/^segment-\d{9}\.ts$/.test(asset))throw new AppError('Not found.',404);
          let data;try{data=await readFile(join(s.directory,asset));}catch(error){if(error.code==='ENOENT')throw new AppError('Segment is no longer available.',404);throw error;}
          res.writeHead(200,{'content-type':asset.endsWith('.m3u8')?'application/vnd.apple.mpegurl':'video/mp2t','cache-control':'no-store'});return res.end(data);
        }
        const target=asset==='index.m3u8'?{url:s.upstream,playlist:true}:s.assets.get(asset);
        if(!target)throw new AppError('Segment is no longer available.',404);
        const controller=new AbortController(),abort=()=>controller.abort();res.once('close',abort);
        try {
          const options={headers:req.headers.range?{Range:req.headers.range}:{},signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)])};
          if(target.playlist) {
            let playlist;
            if (asset === 'index.m3u8') playlist = await manager.readLivePlaylist(s, options);
            else {
              const response = await fetchMedia(target.url, options);
              playlist = {text: await boundedText(response, 1024*1024), url: response.url || target.url};
            }
            const text=rewritePlaylist(playlist.text,playlist.url,(value,isPlaylist)=>manager.register(s,value,isPlaylist));
            res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl','cache-control':'no-store'});res.end(text);
          } else {
            const response = await fetchMedia(target.url, options);
            const headers={'content-type':response.headers.get('content-type')||'application/octet-stream','cache-control':'no-store'};
            for(const key of ['content-range','accept-ranges','content-length'])if(response.headers.has(key))headers[key]=response.headers.get(key);
            res.writeHead(response.status,headers);await pipeline(response.body,res);
          }
        } catch (error) {
          if (!controller.signal.aborted && Date.now() - (s.lastErrorLog || 0) >= 5000) {
            s.lastErrorLog = Date.now();
            playbackEvent(s, 'hls-request-failed', {playlist:target.playlist, status:error.upstreamStatus || error.status || 502});
          }
          throw error;
        } finally {res.removeListener('close',abort);}
        return;
      }
      if(req.method==='GET') {
        const files={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript'],'/playback-recovery.js':['playback-recovery.js','text/javascript'],'/style.css':['style.css','text/css'],'/hls.min.js':['hls.min.js','text/javascript'],'/hls-LICENSE.txt':['hls-LICENSE.txt','text/plain'],'/streamlink-LICENSE.txt':['streamlink-LICENSE.txt','text/plain']};
        const file=files[url.pathname];
        if(file){
          let data=await readFile(join(publicDir,file[0]));
          if(file[0]==='index.html'){
            const [script,style,recovery]=await Promise.all([readFile(join(publicDir,'app.js')),readFile(join(publicDir,'style.css')),readFile(join(publicDir,'playback-recovery.js'))]);
            const version=createHash('sha256').update(script).update(style).update(recovery).digest('hex').slice(0,16);
            data=data.toString('utf8').replace('src="/app.js"',`src="/app.js?v=${version}"`).replace('href="/style.css"',`href="/style.css?v=${version}"`);
          }
          res.setHeader('content-security-policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; worker-src blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
          res.writeHead(200,{'content-type':file[1],'cache-control':'no-cache'});
          return res.end(data);
        }
      }
      json(res,404,{error:'Not found.'});
    }catch(error){if(res.headersSent){res.destroy();return;}json(res,error instanceof AppError?error.status:502,{error:error instanceof AppError?error.message:'Unable to reach Huya. Try again or choose another CDN.'});}
  });
  server.headersTimeout=15000;server.requestTimeout=60000;
  return {server,manager,chat,async close(){clearInterval(cleanup);chat.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await manager.close();}};
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const app=createApp(),host=process.env.HOST||'127.0.0.1',port=Number(process.env.PORT||3000);
  app.server.listen(port,host,()=>console.log(`Huya player listening on http://${host}:${port}`));
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await app.close();process.exit(0);});
}
