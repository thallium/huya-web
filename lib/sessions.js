import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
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
// A CDN can publish three short segments even when its target duration is much
// longer. Verify a new media sequence and its newest segment before accepting it.
function shortWindow(text, base) {
  const sequence = Number(text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1]);
  const durations = [...text.matchAll(/^#EXTINF:([\d.]+)/gm)].map(m => Number(m[1]));
  const segments = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (!Number.isSafeInteger(sequence) || durations.length < 3 || durations.length !== segments.length ||
      !durations.every(n => n > 0) || text.includes('#EXT-X-ENDLIST') || text.includes('#EXT-X-BYTERANGE')) {
    throw new AppError('Insufficient live media for an HLS probe.');
  }
  return {edge: sequence + segments.length, duration: durations.reduce((max, n) => Math.max(max, n), 0),
    url: safeMediaURL(new URL(segments.at(-1), base).href).href};
}

async function verifyShortWindow(fetcher, url, first, signal) {
  await delay(Math.min(4500, Math.max(1000, first.duration * 1000)), undefined, {signal});
  const response = await fetcher(url, {signal});
  const text = await boundedText(response, 1024 * 1024);
  const base = response.url || url;
  rewritePlaylist(text, base, value => value);
  const next = shortWindow(text, base);
  if (next.edge <= first.edge || next.url === first.url) throw new AppError('The HLS playlist stalled.');
  await verifySegment(fetcher, next.url, signal);
}

async function verifySegment(fetcher, url, signal) {
  const segment = await fetcher(url, {signal});
  let bytes = 0;
  for await (const chunk of segment.body) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw new AppError('HLS probe segment too large.');
  }
  if (!bytes || /^(text\/|application\/json)/i.test(segment.headers.get('content-type'))) {
    throw new AppError('The CDN did not return media.');
  }
}

function validateLivePlaylist(text, base) {
  if (text.includes('#EXT-X-ENDLIST')) throw new AppError('The CDN stream has already ended.');
  if (!/^#EXT(?:INF:|-X-STREAM-INF:)/m.test(text) || !/^[^#\s]/m.test(text)) {
    throw new AppError('No playable media in the HLS playlist.');
  }
  rewritePlaylist(text, base, value => value);
}

function renewalDueAt(s) {
  const expiry = new URL(s.upstream).searchParams.get('wsTime');
  return /^[a-f0-9]{1,12}$/i.test(expiry || '')
    ? parseInt(expiry, 16) * 1000 - 45000
    : s.lastRefresh + 600000;
}

// A renewed URL can number the same live segments from a different origin.
// Only align windows when the segment paths establish an unambiguous overlap.
function mediaWindow(text, base) {
  const match = text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m);
  if (!match || !text.includes('#EXTINF:')) return null;
  const first = Number(match[1]);
  const paths = text.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('#')).map(line => new URL(line, base).pathname);
  if (!Number.isSafeInteger(first) || !paths.length) return null;
  // Encrypted media may use the sequence number as its implicit IV.
  const alignable = !/^#EXT-X-(KEY|BYTERANGE|SKIP):/m.test(text) && new Set(paths).size === paths.length;
  return {first, paths, alignable};
}

function renewalOffset(previous, next, offset) {
  if (!previous || !next) return offset;
  if (previous.alignable && next.alignable) {
    const positions = new Map(previous.paths.map((path,i) => [path,previous.first+i]));
    const deltas = new Set();
    next.paths.forEach((path,i) => {
      if (positions.has(path)) deltas.add(positions.get(path) - (next.first+i));
    });
    if (deltas.size > 1) return null;
    if (deltas.size === 1) {
      const delta = [...deltas][0];
      if (delta !== offset && next.paths.filter(path => positions.has(path)).length < 2) return null;
      offset = delta;
    }
  }
  const first = next.first + offset;
  if (first < previous.first || first + next.paths.length < previous.first + previous.paths.length ||
      (offset && !next.alignable)) return null;
  return offset;
}

// Keep diagnostics independent of the secret playback ID, URLs and room names.
export function playbackEvent(s, event, details = {}) {
  console.info(JSON.stringify({event, trace:s.trace, mode:s.mode, ageSec:Math.floor((Date.now()-s.startedAt)/1000), ...details}));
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
  async start(stream,mode='auto',{refreshStream, hlsOnly=false}={}) {
    if(!['auto','hls','remux'].includes(mode)) throw new AppError('Unknown playback mode.',400);
    if(this.sessions.size>=this.maxSessions) throw new AppError('Server playback limit reached. Stop another stream and try again.',429);
    const s={id:newId(),mode:null,touched:Date.now(),assets:new Map(),byURL:new Map(),controller:new AbortController(),refreshStream,lastRefresh:Date.now(),lastRefreshAttempt:0};
    s.trace = randomBytes(5).toString('hex');
    s.startedAt = Date.now();
    this.sessions.set(s.id,s);
    try {
      if (!stream.hls && (mode === 'hls' || hlsOnly)) throw new AppError('No HLS stream is available.');
      if(mode!=='remux' && stream.hls) {
        try {
          const signal = AbortSignal.any([s.controller.signal, AbortSignal.timeout(12000)]);
          const response = await this.fetcher(stream.hls, {signal});
          const playlist=await boundedText(response,1024*1024);
          validateLivePlaylist(playlist, response.url || stream.hls);
          if ((mode === 'auto' || hlsOnly) && playlist.includes('#EXTINF:') && !readyPlaylist(playlist)) {
            const first = shortWindow(playlist, response.url || stream.hls);
            await verifyShortWindow(this.fetcher, stream.hls, first, signal);
          } else if (mode === 'hls' && hlsOnly && playlist.includes('#EXTINF:')) {
            // A healthy-looking replacement playlist can still point to missing media.
            const latest = shortWindow(playlist, response.url || stream.hls);
            await verifySegment(this.fetcher, latest.url, signal);
          }
          s.mode='hls';s.upstream=stream.hls;
          s.sequenceOffset = 0;
          s.window = mediaWindow(playlist, response.url || stream.hls);
          this.scheduleRenewal(s);
          playbackEvent(s, 'playback-start');
          return {id:s.id,mode:s.mode,playback:`/hls/${s.id}/index.m3u8`};
        } catch(error) {if(mode==='hls' || hlsOnly || s.controller.signal.aborted) throw error;}
      }
      if(!stream.flv) throw new AppError('No FLV stream is available for conversion.');
      s.mode='remux';
      await this.remux(s,stream.flv);
      playbackEvent(s, 'playback-start');
      return {id:s.id,mode:s.mode,playback:`/hls/${s.id}/index.m3u8`};
    } catch(error) {await this.stop(s.id);throw error;}
  }
  scheduleRenewal(s) {
    clearTimeout(s.renewTimer);
    if (!s.refreshStream || s.controller.signal.aborted) return;
    const wait = Math.max(10000, renewalDueAt(s) - Date.now());
    s.renewTimer = setTimeout(() => {
      if (Date.now() - s.touched >= this.idleMs) return;
      if (Date.now() < renewalDueAt(s)) this.scheduleRenewal(s);
      else void this.renewStream(s);
    }, Math.min(wait, 2147483647)).unref();
  }
  async renewStream(s, force = false) {
    if (!s.refreshStream || s.controller.signal.aborted) return false;
    if (s.renewal) return s.renewal;
    const now = Date.now();
    if ((!force && now < renewalDueAt(s)) || now - s.lastRefreshAttempt < 10000) return false;
    s.lastRefreshAttempt = now;
    s.renewal = (async () => {
      try {
        const stream = await s.refreshStream();
        if (s.controller.signal.aborted || !stream?.hls) return false;
        const candidate = safeMediaURL(stream.hls).href;
        if (candidate === s.upstream) return false;
        // A newly resolved link may already have ended or been rejected. Keep
        // serving the current URL until the replacement passes its own check.
        const signal = AbortSignal.any([s.controller.signal, AbortSignal.timeout(8000)]);
        const response = await this.fetcher(candidate, {signal});
        const text = await boundedText(response, 1024 * 1024);
        const base = response.url || candidate;
        validateLivePlaylist(text, base);
        const next = mediaWindow(text, base);
        const offset = renewalOffset(s.window, next, s.sequenceOffset);
        if (signal.aborted) return false;
        if (offset === null || (!!s.window !== !!next)) {
          playbackEvent(s, 'hls-renewal-incompatible');
          return false;
        }
        playbackEvent(s, 'hls-renewed', {realigned:offset !== s.sequenceOffset});
        s.sequenceOffset = offset;
        s.upstream = candidate;
        s.lastRefresh = Date.now();
        return true;
      } catch (error) {
        if (!s.controller.signal.aborted) playbackEvent(s, 'hls-renewal-failed', {status:error.upstreamStatus});
        return false;
      }
    })();
    try { return await s.renewal; } finally {
      s.renewal = null;
      this.scheduleRenewal(s);
    }
  }
  async fetchPlaylist(s, options = {}) {
    // Let ongoing playback continue while the next URL is being prepared.
    if (!s.renewal && Date.now() >= renewalDueAt(s)) void this.renewStream(s);
    if (s.controller.signal.aborted) throw new AppError('Playback was cancelled.',409);
    const current = s.upstream;
    const request = async (source, offset) => {
      const response = await this.fetcher(source, options);
      return {body: response.body, status: response.status, url: response.url || source, source, offset};
    };
    for (let attempt = 0; ; attempt++) {
      try { return await request(current, s.sequenceOffset); }
      catch (error) {
        if (![401,403,404,410].includes(error.upstreamStatus)) throw error;
        // A CDN edge can briefly reject a working URL minutes before expiry.
        // Retry once before spending the player's short buffer on room resolution.
        if (attempt === 0 && error.upstreamStatus === 403 && current === s.upstream &&
            !s.renewal && Date.now() < renewalDueAt(s)) {
          const signal = options.signal ? AbortSignal.any([options.signal, s.controller.signal]) : s.controller.signal;
          await delay(350, undefined, {signal});
          if (current === s.upstream) continue;
        }
        if ((current !== s.upstream || await this.renewStream(s, true)) && !s.controller.signal.aborted) {
          return request(s.upstream, s.sequenceOffset);
        }
        throw error;
      }
    }
  }
  async readLivePlaylist(s, options) {
    // A response from the old URL can finish after the switch. Never apply
    // the new offset to its bytes or let it roll back the tracked window.
    for (let attempt = 0; attempt < 2; attempt++) {
      const {body, url, source, offset} = await this.fetchPlaylist(s, options);
      let text = await boundedText({body}, 1024 * 1024);
      if (source !== s.upstream) continue;
      const window = mediaWindow(text, url);
      if (offset) {
        if (!window?.alignable) throw new AppError('The HLS timeline changed. Reconnect to resume.');
        window.first += offset;
        text = text.replace(/^#EXT-X-MEDIA-SEQUENCE:\d+/m, '#EXT-X-MEDIA-SEQUENCE:' + window.first);
      }
      if (window && (!s.window || window.first >= s.window.first)) s.window = window;
      return {text, url};
    }
    throw new AppError('The HLS playlist changed during refresh.');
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
      if (!s.controller.signal.aborted) playbackEvent(s, 'conversion-exit', {code, inputFailed:!!s.failure});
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
    const s=this.sessions.get(id); if(!s)return;this.sessions.delete(id);clearTimeout(s.renewTimer);s.controller.abort();s.inputController?.abort();
    if(s.child && !s.exited) {
      s.child.kill('SIGTERM');const timer=setTimeout(()=>s.child.kill('SIGKILL'),1500).unref();
      await s.closed;clearTimeout(timer);
    }
    if(s.directory) await rm(s.directory,{recursive:true,force:true});
  }
  async close() {clearInterval(this.timer);await Promise.all([...this.sessions.keys()].map(id=>this.stop(id)));}
}
