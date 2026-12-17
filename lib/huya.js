// Adapted from streamlink/plugins/huya.py (BSD-2-Clause, see ../LICENSE).
// Changes: JavaScript port, HLS URLs, strict inputs and browser-compatible qualities.
import https from 'node:https';
import { createHash, randomInt } from 'node:crypto';

export class AppError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}
const md5 = value => createHash('md5').update(value).digest('hex');
export const HEADERS = { 'User-Agent': 'Mozilla/5.0', Origin: 'https://www.huya.com', Referer: 'https://www.huya.com/' };
export function channelFrom(value) {
  value = String(value || '').trim();
  if (/^[\w-]{1,80}$/.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { throw new AppError('Enter a Huya room ID or room URL.', 400); }
  if (!['https:', 'http:'].includes(url.protocol) || !['www.huya.com', 'huya.com'].includes(url.hostname) || url.port || url.username || url.password) throw new AppError('Only huya.com room URLs are supported.', 400);
  const match = url.pathname.match(/^\/([\w-]{1,80})\/?$/);
  if (!match) throw new AppError('Enter a single Huya room URL.', 400);
  return match[1];
}
export function parsePage(html) {
  const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].find(m => /var\s+hyPlayerConfig\s*=\s*\{/.test(m[1]))?.[1];
  if (!script) throw new AppError('No stream configuration found. The room may be offline or unavailable in this region.', 404);
  const match = /"?stream"?\s*:\s*/.exec(script);
  if (!match) throw new AppError('Huya stream configuration is missing.');
  const rest = script.slice(match.index + match[0].length).trimStart();
  let depth = 0, quoted = false, escaped = false;
  // Scan a JSON value without executing any upstream JavaScript.
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (quoted) {
      if (!escaped && ch === '"') {
        quoted = false;
        if (rest[0] === '"') {
          try { return JSON.parse(Buffer.from(JSON.parse(rest.slice(0, i + 1)), 'base64').toString('utf8')); }
          catch { throw new AppError('Invalid encoded Huya stream configuration.'); }
        }
      }
      if (!escaped && ch === '\\') escaped = true; else escaped = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(rest.slice(0, i + 1)); } catch { break; }
    }
  }
  throw new AppError('Unsupported Huya stream configuration.');
}
function unescapeHTML(value) {
  return value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, entity => {
    const named = {'&amp;':'&','&quot;':'"','&apos;':"'",'&lt;':'<','&gt;':'>'};
    if (named[entity]) return named[entity];
    const n = entity.startsWith('&#x') ? parseInt(entity.slice(3),16) : parseInt(entity.slice(2),10);
    return n <= 0x10ffff ? String.fromCodePoint(n) : entity;
  });
}
export function streamParams(anticode, name, bitrate, uid = randomInt(12340000,12350000), timestamp = Date.now()) {
  const qs = new URLSearchParams(unescapeHTML(anticode));
  const converted = ((uid << 8) | (uid >>> 24)) >>> 0;
  const seqid = uid + timestamp, ctype = qs.get('ctype') || 'huya_live';
  let prefix;
  try { prefix = Buffer.from(decodeURIComponent(qs.get('fm') || ''),'base64').toString('utf8').split('_')[0]; }
  catch { throw new AppError('Invalid Huya signing data.'); }
  if (!prefix || !qs.get('wsTime')) throw new AppError('Missing Huya signing data.');
  const hash = md5(`${seqid}|${ctype}|100`);
  return new URLSearchParams({wsSecret:md5(`${prefix}_${converted}_${name}_${hash}_${qs.get('wsTime')}`),wsTime:qs.get('wsTime'),ctype,fs:qs.get('fs')||'',seqid:String(seqid),u:String(converted),sdk_sid:String(timestamp),ratio:String(bitrate),t:'100',ver:'1',sv:'2401090219',codec:'264'});
}
export function safeMediaURL(value) {
  let url;
  try { url = new URL(value); } catch { throw new AppError('Invalid Huya CDN URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !/^(?:[a-z0-9-]+\.)+(?:huya\.com|huyacdn\.com|msstatic\.com)$/.test(url.hostname)) throw new AppError('Unsupported Huya CDN host.');
  return url;
}
export async function boundedText(response, max = 8*1024*1024) {
  const chunks = [];
  let size = 0;
  // Exiting the iterator early cancels both web and native response streams.
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw new AppError('Upstream response is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Keep streaming responses off Undici: a socket closing while its parser is
// paused can terminate the process (nodejs/undici#5360).
function requestMedia(url, {signal, headers}) {
  return new Promise((resolve, reject) => {
    https.get(url, {
      signal,
      headers: {...HEADERS, ...headers, 'Accept-Encoding': 'identity'},
    }, resolve).on('error', reject);
  });
}

export async function fetchMedia(value, options = {}) {
  let url = safeMediaURL(value);
  for (let i = 0; i < 4; i++) {
    const body = await requestMedia(url, options);
    const status = body.statusCode;
    if (status >= 200 && status < 300) {
      return {body, status, url: url.href, headers: new Headers(body.headers)};
    }
    body.destroy();
    if ([301,302,303,307,308].includes(status)) {
      const location = body.headers.location;
      if (!location) throw new AppError('Missing CDN redirect location.');
      url = safeMediaURL(new URL(location, url).href);
      continue;
    }
    const error = new AppError(`Huya CDN returned HTTP ${status}. Try another connection.`);
    error.upstreamStatus = status;
    throw error;
  }
  throw new AppError('Too many CDN redirects.');
}
// Use the room's web authorization. Like the PiP HLS selector, leave the
// bitrate unspecified for source quality and request only explicit lower rates.
export function buildHlsURL(cdn, bitrate) {
  if (!cdn.sHlsUrl || !cdn.sHlsAntiCode || !cdn.sHlsUrlSuffix) return undefined;
  const base = cdn.sHlsUrl.replace(/^http:/, 'https:').replace(/\/$/, '');
  const url = safeMediaURL(base + '/' + cdn.sStreamName + '.' + cdn.sHlsUrlSuffix);
  const params = streamParams(cdn.sHlsAntiCode, cdn.sStreamName, bitrate);
  if (bitrate === 0) params.delete('ratio');
  url.search = params.toString();
  return url.href;
}

export function streamsFrom(data) {
  const room = data?.data?.[0], info = room?.gameLiveInfo;
  if (!info || !Array.isArray(room.gameStreamInfoList) || !Array.isArray(data.vMultiStreamInfo)) throw new AppError('This room has no available live streams.',404);
  const streams = [];
  for (const cdn of room.gameStreamInfoList.slice(0,20)) {
    for (const q of data.vMultiStreamInfo.slice(0,20)) {
      // codec=264 in Streamlink's protocol: omit HEVC/HDR-only advertised qualities.
      if (!Number.isInteger(q.iBitRate) || q.iBitRate<0 || q.iCodecType > 0) continue;
      const entry = {name:String(cdn.sCdnType).toLowerCase()+'_'+(q.iBitRate===0?'source':q.iBitRate+'k'),cdn:String(cdn.sCdnType),bitrate:q.iBitRate,label:q.iBitRate===0?'Source':q.iBitRate+' kbps'};
      entry.hls = buildHlsURL(cdn, q.iBitRate);
      if (cdn.sFlvUrl && cdn.sFlvAntiCode) {
        const base = cdn.sFlvUrl.replace(/^http:/, 'https:').replace(/\/$/, '');
        const url = safeMediaURL(base + '/' + cdn.sStreamName + '.' + cdn.sFlvUrlSuffix);
        url.search = streamParams(cdn.sFlvAntiCode, cdn.sStreamName, q.iBitRate).toString();
        entry.flv = url.href;
      }
      if(entry.flv || entry.hls) streams.push(entry);
    }
  }
  streams.sort((a,b)=>(b.bitrate===0?Infinity:b.bitrate)-(a.bitrate===0?Infinity:a.bitrate));
  if (!streams.length) throw new AppError('No browser-compatible streams found.',404);
  return {title:String(info.roomName||''),author:String(info.nick||''),liveId:String(info.liveId||''),streams};
}
export async function resolveRoom(value, {fresh = false} = {}) {
  const channel = channelFrom(value);
  const url = new URL('https://www.huya.com/'+channel);
  if (fresh) url.searchParams.set('_', String(Date.now()));
  const response = await fetch(url,{headers:{...HEADERS,...(fresh?{'Cache-Control':'no-cache'}:{})},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok) {await response.body?.cancel(); throw new AppError(`Huya returned HTTP ${response.status}.`);}
  return {channel,...streamsFrom(parsePage(await boundedText(response)))};
}


// Room metadata is available independently of playable stream URLs, including offline rooms.
export function metadataFromProfile(payload, channel) {
  if (payload?.status !== 200 || !payload.data || typeof payload.data !== 'object') {
    throw new AppError('Huya room information is unavailable.', payload?.status === 422 ? 404 : 502);
  }
  const data = payload.data;
  const reported = data.liveStatus ?? data.realLiveStatus;
  const status = reported === 'ON' ? 'online' : reported === 'OFF' ? 'offline' : reported === 'REPLAY' ? 'replay' : 'unknown';
  return {
    channel,
    author: String(data.profileInfo?.nick || data.liveData?.nick || ''),
    title: String(data.liveData?.roomName || data.liveData?.introduction || ''),
    status,
    checkedAt: Date.now(),
  };
}
async function fetchRoomProfile(value, signal) {
  const channel = channelFrom(value);
  const url = new URL('https://mp.huya.com/cache.php');
  url.search = new URLSearchParams({m: 'Live', do: 'profileRoom', roomid: channel}).toString();
  const deadline = AbortSignal.timeout(12000);
  const response = await fetch(url, {headers: HEADERS, redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline});
  if (!response.ok) {await response.body?.cancel(); throw new AppError(`Huya returned HTTP ${response.status}.`);}
  let payload;
  try {payload = JSON.parse(await boundedText(response));}
  catch (error) {if (error instanceof AppError) throw error; throw new AppError('Invalid Huya room information.');}
  return {channel, payload};
}
export async function resolveRoomMetadata(value) {
  const {channel, payload} = await fetchRoomProfile(value);
  return metadataFromProfile(payload, channel);
}
export async function resolveChatRoom(value, {signal} = {}) {
  const {channel, payload} = await fetchRoomProfile(value, signal);
  const metadata = metadataFromProfile(payload, channel);
  const raw = payload.data.profileInfo?.uid;
  if ((typeof raw === 'number' && !Number.isSafeInteger(raw)) || !/^\d{1,19}$/.test(String(raw))) throw new AppError('Huya chat room ID is unavailable.');
  const uid = BigInt(raw);
  if (uid <= 0n || uid > 9223372036854775807n) throw new AppError('Invalid Huya chat room ID.');
  return {channel, uid: uid.toString(), status: metadata.status};
}
