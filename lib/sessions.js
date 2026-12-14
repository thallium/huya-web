import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { AppError, boundedText, fetchMedia, safeMediaURL } from './huya.js';

export const newId = () => randomBytes(24).toString('hex');
export function rewritePlaylist(text, base, register) {
  if (!text.trimStart().startsWith('#EXTM3U')) throw new AppError('Huya did not return an HLS playlist.');
  let variant = false;
  return text.split(/\r?\n/).map(line => {
    if (line.startsWith('#EXT-X-STREAM-INF:')) variant = true;
    if (!line || line.startsWith('#')) {
      return line.replace(/\bURI="([^"]+)"/g, (_,uri) => 'URI="'+register(safeMediaURL(new URL(uri,base).href).href, /\.m3u8(?:\?|$)/i.test(uri) || /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line))+'"');
    }
    const uri = line.trim(), playlist = variant || /\.m3u8(?:\?|$)/i.test(uri); variant = false;
    return register(safeMediaURL(new URL(uri,base).href).href,playlist);
  }).join('\n');
}
export function readyPlaylist(text) {
  const durations = [...text.matchAll(/^#EXTINF:([0-9]+(?:\.[0-9]+)?)/gm)].map(match => Number(match[1]));
  if (!durations.length) return false;
  if (text.includes('#EXT-X-ENDLIST')) return false;
  const target = Number(text.match(/^#EXT-X-TARGETDURATION:([0-9]+)/m)?.[1]);
  // Buffer three target durations before advertising a live window.
  // A one-segment startup window can make native players stop at its end.
  return target > 0 && durations.reduce((sum, duration) => sum + duration, 0) >= 3 * target;
}
export class SessionManager {
  constructor({ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg',idleMs = 120000,maxSessions = 4,fetcher = fetchMedia} = {}) {
    this.ffmpeg=ffmpeg; this.idleMs=idleMs; this.maxSessions=maxSessions; this.fetcher=fetcher; this.sessions=new Map();
    this.timer=setInterval(()=>{for(const s of this.sessions.values()) if(Date.now()-s.touched>this.idleMs) void this.stop(s.id);},15000).unref();
  }
  get(id) {
    const s=this.sessions.get(id); if(!s) throw new AppError('Playback session expired. Load the room again.',404);
    s.touched=Date.now(); return s;
  }
  register(s,url,playlist) {
    const known=s.byURL.get(url); if(known) return `/hls/${s.id}/${known}`;
    const id=newId(); s.assets.set(id,{url,playlist});s.byURL.set(url,id);
    if(s.assets.size>1500) {const first=s.assets.keys().next().value; s.byURL.delete(s.assets.get(first).url);s.assets.delete(first);}
    return `/hls/${s.id}/${id}`;
  }
  async start(stream,mode='auto',{refreshStream}={}) {
    if(!['auto','hls','remux'].includes(mode)) throw new AppError('Unknown playback mode.',400);
    if(this.sessions.size>=this.maxSessions) throw new AppError('Server playback limit reached. Stop another stream and try again.',429);
    const s={id:newId(),mode:null,touched:Date.now(),assets:new Map(),byURL:new Map(),controller:new AbortController(),refreshStream,lastRefresh:Date.now(),lastRefreshAttempt:0};
    this.sessions.set(s.id,s);
    try {
      if(mode!=='remux' && stream.hls) {
        try {
          const response=await this.fetcher(stream.hls,{signal:AbortSignal.any([s.controller.signal,AbortSignal.timeout(12000)])});
          const playlist=await boundedText(response,1024*1024);
          if(!playlist.trimStart().startsWith('#EXTM3U')) throw new AppError('Invalid HLS response.');
          if(playlist.includes('#EXT-X-ENDLIST')) throw new AppError('The CDN stream has already ended.');
          if(mode==='auto' && playlist.includes('#EXTINF:') && !readyPlaylist(playlist)) throw new AppError('The CDN live playlist window is too short for reliable playback.');
          // Validate referenced hosts before advertising successful startup.
          rewritePlaylist(playlist,response.url||stream.hls,(url,isPlaylist)=>this.register(s,url,isPlaylist));
          s.mode='hls';s.upstream=stream.hls;
          return {id:s.id,mode:s.mode,playback:`/hls/${s.id}/index.m3u8`};
        } catch(error) {if(mode==='hls' || s.controller.signal.aborted) throw error;}
      }
      if(!stream.flv) throw new AppError('No FLV stream is available for conversion.');
      s.mode='remux';
      await this.remux(s,stream.flv);
      return {id:s.id,mode:s.mode,playback:`/hls/${s.id}/index.m3u8`};
    } catch(error) {await this.stop(s.id);throw error;}
  }
  async renewStream(s, force = false) {
    if (!s.refreshStream || s.controller.signal.aborted) return false;
    if (s.renewal) return s.renewal;
    const expires = parseInt(new URL(s.upstream).searchParams.get('wsTime') || '', 16) * 1000;
    const due = Number.isFinite(expires) ? expires - Date.now() < 45000 : Date.now() - s.lastRefresh >= 600000;
    if ((!force && !due) || Date.now() - s.lastRefreshAttempt < 10000) return false;
    s.lastRefreshAttempt = Date.now();
    s.renewal = (async () => {
      try {
        const stream = await s.refreshStream();
        if (s.controller.signal.aborted || !stream?.hls) return false;
        s.upstream = safeMediaURL(stream.hls).href;
        s.lastRefresh = Date.now();
        return true;
      } catch { return false; }
    })();
    try { return await s.renewal; } finally { s.renewal = null; }
  }
  async fetchPlaylist(s, options = {}) {
    await this.renewStream(s);
    if (s.controller.signal.aborted) throw new AppError('Playback was cancelled.',409);
    try { return await this.fetcher(s.upstream, options); }
    catch (error) {
      if ([401,403,404,410].includes(error.upstreamStatus) && await this.renewStream(s, true)) {
        return this.fetcher(s.upstream, options);
      }
      throw error;
    }
  }
  async remux(s,url) {
    s.directory=await mkdtemp(join(tmpdir(),'huya-hls-'));
    // Clear only the connection deadline once headers arrive; live input has no duration limit.
    const inputController=new AbortController();
    const onAbort=()=>inputController.abort();s.controller.signal.addEventListener('abort',onAbort,{once:true});
    const timer=setTimeout(()=>inputController.abort(),15000);
    let live;
    try {live=await this.fetcher(url,{signal:inputController.signal});} finally {clearTimeout(timer);}
    s.inputController=inputController;
    // Only server-validated bytes reach FFmpeg. It never receives remote URLs.
    const args=['-hide_banner','-loglevel','warning','-nostdin','-f','flv','-i','pipe:0','-map','0:v:0','-map','0:a:0?','-c:v','copy','-c:a','aac','-b:a','128k','-f','hls','-hls_time','4','-hls_list_size','6','-hls_delete_threshold','3','-hls_flags','delete_segments+temp_file','-hls_segment_filename',join(s.directory,'segment-%09d.ts'),join(s.directory,'index.m3u8')];
    const child=spawn(this.ffmpeg,args,{stdio:['pipe','ignore','pipe']});s.child=child;s.stderr='';
    child.stderr.on('data',chunk=>{s.stderr=(s.stderr+chunk).slice(-4000);});
    child.on('error',()=>{s.failure='FFmpeg could not start. Install FFmpeg or set FFMPEG_PATH.';inputController.abort();});
    child.on('exit', code => {
      s.exited = true;
      inputController.abort();
      if (!s.controller.signal.aborted && !s.failure) {
        s.failure = code === 0 ? 'The live feed ended. Try another CDN.' : 'Stream conversion stopped. Try another quality or CDN.';
      }
    });
    s.closed=new Promise(resolve=>child.once('close',resolve));
    s.pump=pipeline(live.body,child.stdin).catch(()=>{if(!s.failure && !s.exited && !s.controller.signal.aborted) {s.failure='The Huya stream disconnected. Load the room again.';child.kill('SIGTERM');}});
    const deadline=Date.now()+35000;
    while(Date.now()<deadline) {
      if(s.controller.signal.aborted) throw new AppError('Playback was cancelled.',409);
      if(s.failure) throw new AppError(s.failure);
      try {
        const text = await readFile(join(s.directory,'index.m3u8'),'utf8');
        if (s.failure || text.includes('#EXT-X-ENDLIST')) throw new AppError(s.failure || 'The live feed ended during startup.');
        if (readyPlaylist(text)) return;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    throw new AppError('Timed out waiting for video. Try a different CDN or lower quality.');
  }
  async stop(id) {
    const s=this.sessions.get(id); if(!s)return;this.sessions.delete(id);s.controller.abort();s.inputController?.abort();
    if(s.child && !s.exited) {
      s.child.kill('SIGTERM');const timer=setTimeout(()=>s.child.kill('SIGKILL'),1500).unref();
      await s.closed;clearTimeout(timer);
    }
    if(s.directory) await rm(s.directory,{recursive:true,force:true});
  }
  async close() {clearInterval(this.timer);await Promise.all([...this.sessions.keys()].map(id=>this.stop(id)));}
}
