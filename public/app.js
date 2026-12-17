import {playbackRecoveryReason, startWithFallback} from '/playback-recovery.js';
const $ = id => document.getElementById(id);
let room, session, hls, busy = false;
let playbackWanted = false, userPaused = false, playbackEpoch = 0;
let playbackProgressAt = 0, playbackTime = 0, playbackHasPlayed = false;
let recoveryInProgress = false, lastRecoveryAt = 0, recoveryHistory = [], activePlayback = null;
let lastVideoInteraction = 0;
function message(text, error = false) {
  const target = $('player-view').hidden ? $('message') : $('playback-message');
  target.textContent = text;
  target.className = 'message' + (error ? ' error' : '');
}
async function api(path,data,method='POST') {
  const response=await fetch(path,{method,headers:{'content-type':'application/json'},body:data?JSON.stringify(data):undefined});
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw Object.assign(Error(result?.error || 'Request failed.'), {status: response.status});
  return result;
}
async function stop({internal = false} = {}) {
  if (!internal) {playbackEpoch++; recoveryHistory = []; lastRecoveryAt = 0; activePlayback = null;}
  playbackWanted = false; userPaused = false;
  const old = session; session = null;
  if (hls) {hls.destroy(); hls = null;}
  $('video').pause(); $('video').removeAttribute('src'); $('video').load();
  $('unmute').hidden = true; $('stop').disabled = true;
  if (old) await api('/api/sessions/' + old.id, null, 'DELETE').catch(() => {});
}
function controls(){['load','example','browse'].forEach(id=>$(id).disabled=busy);['cdn','quality','play','refresh-stream'].forEach(id=>$(id).disabled=busy||!room);$('mode').disabled=busy;syncSavedControls();}
function qualities(preserve = true) {
  const old = $('quality').value;
  $('quality').replaceChildren();
  room.streams.filter(stream => stream.cdn === $('cdn').value).forEach(stream => $('quality').add(new Option(stream.label, stream.name)));
  if (preserve) {
    const suffix = old.split('_').slice(1).join('_');
    const preferred = [...$('quality').options].find(option => option.value.split('_').slice(1).join('_') === suffix);
    if (preferred) $('quality').value = preferred.value;
  }
}
function bestStream(streams) {
  // Streamlink ranks source above every advertised bitrate; ties retain CDN order.
  const weight = stream => stream.bitrate === 0 ? Infinity : stream.bitrate;
  return streams.reduce((best, stream) => !best || weight(stream) > weight(best) ? stream : best, null);
}
async function attemptAutoplay(expectedSession) {
  const video = $('video');
  try { await video.play(); }
  catch (error) {
    if (session !== expectedSession) return;
    if (error.name === 'NotAllowedError' && !video.muted) {
      // iPhone Safari permits inline autoplay without sound when audible autoplay is blocked.
      video.muted = true;
      try { await video.play(); return; } catch { /* Offer the native play control below. */ }
    }
    if (session === expectedSession) {
      if (error.name === 'NotAllowedError') userPaused = true;
      message('Stream ready. Tap the video play control to begin.');
    }
  }
}
async function playSelectedStream({recoveringFrom, mode = $('mode').value} = {}) {
  const recovering = !!recoveringFrom;
  const stopping = stop({internal: recovering});
  const epoch = playbackEpoch;
  await stopping;
  if (epoch !== playbackEpoch) return false;
  playbackWanted = true;
  const selected = room.streams.find(stream => stream.name === $('quality').value);
  $('badge').textContent = 'CONNECTING';
  $('stop').disabled = false;
  try {
    const result = await startWithFallback({
      streams: room.streams, selected, mode, recoveringFrom,
      cancelled: () => epoch !== playbackEpoch || !playbackWanted,
      start: (stream, method, hlsOnly) => {
        message((hlsOnly ? 'Checking HLS on ' : 'Connecting to ') + stream.cdn + ' · ' + stream.label + '…');
        return api('/api/sessions', {resolution: room.id, stream: stream.name, mode: method, hlsOnly});
      },
    });
    if (!result) return false;
    const {session: selectedSession, stream} = result;
    if (epoch !== playbackEpoch || !playbackWanted) {
      await api('/api/sessions/' + selectedSession.id, null, 'DELETE').catch(() => {});
      return false;
    }
    session = selectedSession;
    activePlayback = {...stream, mode};
    $('cdn').value = stream.cdn;
    qualities(false);
    $('quality').value = stream.name;
    playbackProgressAt = Date.now(); playbackTime = 0; playbackHasPlayed = false; userPaused = false;
    $('empty').hidden = true;
    $('stop').disabled = false;
    $('unmute').hidden = !$('video').muted;
    $('status').textContent = $('quality').value + ' · ' + (session.mode === 'hls' ? 'Direct HLS' : 'Server conversion');
    const video = $('video');
    message('Stream prepared. Starting playback…');
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = session.playback;
      void attemptAutoplay(selectedSession);
    } else if (window.Hls?.isSupported()) {
      const currentHls = new Hls({enableWorker: true});
      hls = currentHls;
      currentHls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (session === selectedSession && hls === currentHls) void attemptAutoplay(selectedSession);
      });
      currentHls.on(Hls.Events.ERROR, (_, data) => {
        if (session !== selectedSession || hls !== currentHls || !data.fatal) return;
        void recoverPlayback('Playback interrupted');
      });
      currentHls.loadSource(session.playback);
      currentHls.attachMedia(video);
    } else throw Error('This browser cannot play HLS. Try Safari on iPhone or a current desktop browser.');
    return true;
  } catch (error) {
    if (epoch !== playbackEpoch) return false;
    message(error.message, true); $('badge').textContent = 'ERROR'; await stop({internal: true});
    return false;
  }
}
async function refreshRoomSelection(channel, selection, epoch) {
  const refreshed = await api('/api/resolve', {room: channel, fresh: true});
  if (epoch !== playbackEpoch) return false;
  const selected = refreshed.streams.find(stream => stream.name === selection.name)
    || refreshed.streams.find(stream => stream.bitrate === selection.bitrate);
  if (!selected) throw Error('The selected quality is no longer available. Choose another room or quality.');
  room = refreshed;
  $('cdn').replaceChildren();
  [...new Set(room.streams.map(stream => stream.cdn))].forEach(cdn => $('cdn').add(new Option(cdn, cdn)));
  $('cdn').value = selected.cdn;
  qualities(false);
  $('quality').value = selected.name;
  return true;
}
async function recoverPlayback(reason) {
  if (!playbackWanted || userPaused || !session || !room || !activePlayback || busy || recoveryInProgress || document.hidden || Date.now() - lastRecoveryAt < 10000) return;
  const now = Date.now();
  recoveryHistory = recoveryHistory.filter(time => now - time < 120000);
  if (recoveryHistory.length >= 3) {
    await stop(); $('badge').textContent = 'ERROR';
    message('The stream keeps disconnecting. Try another CDN or start playback again.', true);
    return;
  }
  const epoch = playbackEpoch, selection = activePlayback, channel = room.channel;
  const recoveringFrom = session.mode;
  recoveryInProgress = true; busy = true; lastRecoveryAt = now; recoveryHistory.push(now); controls();
  $('badge').textContent = 'RECONNECTING';
  message(reason + '. Refreshing the stream and reconnecting…');
  try {
    if (!await refreshRoomSelection(channel, selection, epoch)) return;
    await playSelectedStream({recoveringFrom, mode: selection.mode});
  } catch (error) {
    if (epoch !== playbackEpoch) return;
    await stop({internal: true}); $('badge').textContent = 'ERROR';
    message('Could not reconnect: ' + error.message, true);
  } finally { recoveryInProgress = false; busy = false; controls(); }
}
$('form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  busy = true; room = null; chatChannel = null;
  stopChat(); clearChatMessages(); controls(); await stop();
  $('empty').hidden = false; $('badge').textContent = 'LOADING';
  message('Looking up the room and its best quality…');
  try {
    room = await api('/api/resolve', {room: $('room').value});
    updateSavedStreamerName(savedRoomURL(room.channel), room.author);
    $('title').textContent = room.title; $('author').textContent = room.author;
    const best = bestStream(room.streams);
    if (!best) throw Error('No playable streams were found.');
    $('cdn').replaceChildren();
    [...new Set(room.streams.map(stream => stream.cdn))].forEach(cdn => $('cdn').add(new Option(cdn, cdn)));
    $('cdn').value = best.cdn;
    qualities(false);
    $('quality').value = best.name;
    $('rooms-view').hidden = true;
    $('player-view').hidden = false;
    $('title').focus();
    chatChannel = room.channel; startChat();
    await playSelectedStream();
  } catch (error) {
    message(error.message, true); $('badge').textContent = 'UNAVAILABLE';
    $('status').textContent = 'No stream loaded'; $('title').textContent = 'Unable to load room';
    $('author').textContent = 'Check the link or try another room.';
  } finally { busy = false; controls(); }
});
$('play').addEventListener('click', async () => {
  if (busy || !room) return;
  busy = true; controls();
  try { await playSelectedStream(); } finally { busy = false; controls(); }
});
$('refresh-stream').addEventListener('click', async () => {
  if (busy || !room) return;
  const selection = room.streams.find(stream => stream.name === $('quality').value);
  if (!selection) return;
  busy = true;
  controls();
  $('badge').textContent = 'REFRESHING';
  message('Getting a fresh stream link…');
  try {
    if (await refreshRoomSelection(room.channel, selection, playbackEpoch)) {
      await playSelectedStream();
    }
  } catch (error) {
    $('badge').textContent = session && !$('video').paused ? 'PLAYING' : session ? 'PAUSED' : 'ERROR';
    message('Could not refresh the stream: ' + error.message, true);
  } finally {
    busy = false;
    controls();
  }
});
$('browse').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  controls();
  chatChannel = null;
  stopChat();
  clearChatMessages();
  const stopping = stop();
  room = null;
  $('player-view').hidden = true;
  $('rooms-view').hidden = false;
  message('Ready when you are.');
  $('room').focus();
  await stopping;
  busy = false;
  controls();
});
$('unmute').addEventListener('click', () => {
  $('video').muted = false;
  if (session) void attemptAutoplay(session);
});
$('video').addEventListener('volumechange', () => {
  $('unmute').hidden = !session || !$('video').muted;
});
$('cdn').addEventListener('change',qualities);
$('stop').addEventListener('click',async()=>{await stop();$('empty').hidden=false;$('badge').textContent='STOPPED';message('Stream stopped.');});
$('example').addEventListener('click',()=>{$('room').value='660000';$('form').requestSubmit();});
$('video').addEventListener('playing',()=>{
  playbackHasPlayed = true; userPaused = false; playbackProgressAt = Date.now(); playbackTime = $('video').currentTime;
  $('badge').textContent='PLAYING';message($('video').muted?'Playing muted. Select Turn on sound to unmute.':'Connected.');
});
$('video').addEventListener('timeupdate',()=>{
  const time = $('video').currentTime;
  if (Math.abs(time - playbackTime) > 0.05) {playbackTime = time; playbackProgressAt = Date.now();}
});
for (const event of ['pointerdown','touchstart','keydown']) $('video').addEventListener(event,()=>{lastVideoInteraction=Date.now();},{passive:true});
$('video').addEventListener('pause',()=>{
  if (!session || !playbackWanted || recoveryInProgress) return;
  const video = $('video');
  userPaused = !video.ended && !video.error && (video.readyState >= 3 || Date.now()-lastVideoInteraction < 2000);
  if (userPaused) $('badge').textContent='PAUSED';
});
$('video').addEventListener('play',()=>{if(session){userPaused=false;playbackProgressAt=Date.now();}});
$('video').addEventListener('waiting',()=>{if(session)$('badge').textContent='BUFFERING';});
$('video').addEventListener('error',()=>{if(session)void recoverPlayback('Playback error');});
$('video').addEventListener('ended',()=>{if(session){userPaused=false;void recoverPlayback('Live stream ended unexpectedly');}});
setInterval(()=>{
  if (!session || busy || recoveryInProgress) return;
  const video = $('video');
  const reason = playbackRecoveryReason({mode:session.mode,wanted:playbackWanted,visible:!document.hidden,userPaused,seeking:video.seeking,error:!!video.error,ended:video.ended,paused:video.paused,readyState:video.readyState,hasPlayed:playbackHasPlayed,now:Date.now(),lastProgressAt:playbackProgressAt});
  if (reason) void recoverPlayback(reason);
},5000);
document.addEventListener('visibilitychange',()=>{playbackProgressAt=Date.now();});
window.addEventListener('pagehide',()=>{if(session)fetch('/api/sessions/'+session.id,{method:'DELETE',keepalive:true}).catch(()=>{});});


const SAVED_ROOMS_KEY = 'huya.savedRooms.v1';
let savedRooms = [];
const savedPresence = new Map();
function savedRoomURL(value) {
  value = String(value || '').trim();
  if (/^[\w-]{1,80}$/.test(value)) return 'https://www.huya.com/' + value;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !['huya.com', 'www.huya.com'].includes(url.hostname) || url.username || url.password || url.port) return null;
    const match = url.pathname.match(/^\/([\w-]{1,80})\/?$/);
    return match ? 'https://www.huya.com/' + match[1] : null;
  } catch { return null; }
}
function syncSavedControls() {
  const url = savedRoomURL($('room').value);
  const exists = savedRooms.some(item => item.url === url);
  $('save').textContent = exists ? 'Saved' : 'Save room';
  $('save').disabled = busy || !url || exists;
  $('saved-list').querySelectorAll('.saved-open').forEach(button => button.disabled = busy);
}
function renderSavedRooms() {
  $('saved-list').replaceChildren();
  $('saved-empty').hidden = savedRooms.length > 0;
  $('saved-count').textContent = savedRooms.length + (savedRooms.length === 1 ? ' room' : ' rooms');
  for (const item of savedRooms) {
    const row = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'saved-open';
    open.setAttribute('aria-label', 'Load ' + item.label);
    const presence = document.createElement('span');
    presence.className = 'saved-presence'; presence.dataset.url = item.url;
    const label = document.createElement('strong'); label.textContent = item.label;
    const url = document.createElement('span'); url.textContent = item.url;
    open.append(label, presence, url);
    open.addEventListener('click', () => {
      if (busy) return;
      $('room').value = item.url;
      syncSavedControls();
      $('form').requestSubmit();
    });
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'saved-remove'; remove.textContent = 'Remove';
    remove.setAttribute('aria-label', 'Remove ' + item.label + ' from saved rooms');
    remove.addEventListener('click', () => {
      if (!persistSavedRooms(savedRooms.filter(entry => entry.url !== item.url))) return;
      savedPresence.delete(item.url);
      renderSavedRooms();
      message('Room removed from your saved list.');
      const next = $('saved-list').querySelector('.saved-open');
      (next || $('room')).focus();
    });
    row.append(open, remove);
    $('saved-list').append(row);
  }
  syncSavedControls();
  updateSavedPresence();
}
function persistSavedRooms(next) {
  try {
    localStorage.setItem(SAVED_ROOMS_KEY, JSON.stringify(next));
    savedRooms = next;
    return true;
  } catch {
    message('Unable to save rooms. Browser storage may be blocked or full.', true);
    return false;
  }
}
$('room').addEventListener('input', syncSavedControls);
$('save').addEventListener('click', () => {
  if (busy) return;
  const url = savedRoomURL($('room').value);
  if (!url) { message('Enter a Huya room URL or ID to save.', true); return; }
  if (savedRooms.some(item => item.url === url)) { message('This room is already saved.'); return; }
  if (savedRooms.length >= 100) { message('Your list is full. Remove a saved room before adding another.', true); return; }
  const channel = url.split('/').pop();
  const label = room?.channel === channel && room.author ? room.author : 'Room ' + channel;
  if (persistSavedRooms([...savedRooms, {url, label}])) {
    renderSavedRooms();
    message('Room saved. Select it in Saved rooms to load it again.');
    void refreshSavedRoom(url);
  }
});
function updateSavedStreamerName(url, author) {
  if (typeof author !== 'string' || !author.trim()) return;
  const label = author.trim().slice(0, 200);
  if (!savedRooms.some(item => item.url === url && item.label !== label)) return;
  const next = savedRooms.map(item => item.url === url ? {...item, label} : item);
  if (persistSavedRooms(next)) renderSavedRooms();
}
function updateSavedPresence() {
  $('saved-list').querySelectorAll('.saved-presence').forEach(badge => {
    const info = savedPresence.get(badge.dataset.url);
    const stale = info?.checkedAt && Date.now() - info.checkedAt > 120000;
    const status = stale ? 'unknown' : info?.status || 'checking';
    const labels = {online: 'Online', offline: 'Offline', replay: 'Replay', unknown: 'Unknown', checking: 'Checking…'};
    badge.textContent = labels[status] || labels.unknown;
    badge.className = 'saved-presence presence-' + status;
    const item = savedRooms.find(item => item.url === badge.dataset.url);
    badge.parentElement.setAttribute('aria-label', 'Load ' + (item?.label || 'room') + ', ' + (labels[status] || labels.unknown));
    badge.title = stale ? 'Status is out of date. It will refresh when this page is active.'
      : info?.error ? 'Could not check this room. Its status will be retried.'
      : info?.checkedAt ? 'Last checked ' + new Date(info.checkedAt).toLocaleTimeString()
      : 'Checking room status';
  });
}
const pendingSavedRoomLookups = new Set();
async function refreshSavedRoom(url) {
  if (!savedRooms.some(item => item.url === url) || pendingSavedRoomLookups.has(url)) return;
  const previous = savedPresence.get(url);
  if (previous?.checkedAt && Date.now() - previous.checkedAt < 45000) return;
  pendingSavedRoomLookups.add(url);
  savedPresence.set(url, {status: 'checking'});
  updateSavedPresence();
  try {
    const info = await api('/api/resolve', {room: url, metadataOnly: true});
    if (!savedRooms.some(item => item.url === url)) return;
    savedPresence.set(url, {
      status: ['online', 'offline', 'replay'].includes(info.status) ? info.status : 'unknown',
      checkedAt: Number.isFinite(info.checkedAt) ? info.checkedAt : Date.now(),
    });
    updateSavedStreamerName(url, info.author);
  } catch {
    // A failed request is not evidence that the streamer is offline.
    savedPresence.set(url, {status: 'unknown', checkedAt: Date.now(), error: true});
  } finally {
    pendingSavedRoomLookups.delete(url);
    updateSavedPresence();
  }
}
let refreshingSavedRooms = false;
async function refreshSavedRooms() {
  if (refreshingSavedRooms || document.hidden) return;
  refreshingSavedRooms = true;
  try {
    // Avoid flooding Huya or the server when many rooms are saved.
    for (const item of [...savedRooms]) {
      if (document.hidden) break;
      await refreshSavedRoom(item.url);
    }
  } finally { refreshingSavedRooms = false; }
}
setInterval(() => {
  updateSavedPresence();
  void refreshSavedRooms();
}, 60000);
document.addEventListener('visibilitychange', () => {
  updateSavedPresence();
  if (!document.hidden) void refreshSavedRooms();
});
function readSavedRooms() {
  const stored = JSON.parse(localStorage.getItem(SAVED_ROOMS_KEY) || '[]');
  if (!Array.isArray(stored)) throw Error('Invalid saved list');
  const seen = new Set();
  return stored.slice(0, 100).flatMap(item => {
    const url = savedRoomURL(item?.url);
    if (!url || seen.has(url)) return [];
    seen.add(url);
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.slice(0, 200) : 'Room ' + url.split('/').pop();
    return [{url, label}];
  });
}
try { savedRooms = readSavedRooms(); }
catch { message('Saved rooms could not be read. Browser storage may be unavailable.', true); }
renderSavedRooms();
void refreshSavedRooms();
window.addEventListener('storage', event => {
  if (event.key !== SAVED_ROOMS_KEY && event.key !== null) return;
  try { savedRooms = readSavedRooms(); renderSavedRooms(); void refreshSavedRooms(); }
  catch { message('Saved rooms could not be updated from browser storage.', true); }
});


// Chat uses its own connection, independent of video/CDN selection.
let chatSource = null, chatChannel = null, chatRetryTimer = null;
function chatState(state, text) {
  const allowed = ['connecting', 'live', 'reconnecting', 'offline', 'error', 'paused'];
  $('chat-status').className = 'chat-connection chat-' + (allowed.includes(state) ? state : 'connecting');
  $('chat-status').textContent = text;
}
function stopChat() {
  clearTimeout(chatRetryTimer); chatRetryTimer = null;
  if (chatSource) {chatSource.close(); chatSource = null;}
  chatState('paused', chatChannel ? 'Paused' : 'Load a room');
}
function clearChatMessages() {
  $('chat-messages').replaceChildren();
  $('chat-empty').hidden = false;
  $('chat-empty').textContent = chatChannel ? 'Waiting for messages…' : 'Load a room to see its live chat.';
}
function appendChatMessage(data) {
  if (typeof data.author !== 'string' || typeof data.text !== 'string') return;
  const list = $('chat-messages');
  const row = document.createElement('li');
  const name = document.createElement('strong'); name.textContent = data.author.slice(0, 200) + ': ';
  const content = document.createElement('span'); content.textContent = data.text.slice(0, 2000);
  row.append(name, content); list.append(row);
  while (list.children.length > 200) list.firstElementChild.remove();
  $('chat-empty').hidden = true;
  if ($('chat-autoscroll').checked) list.scrollTop = list.scrollHeight;
}
function startChat() {
  stopChat();
  if (!chatChannel || !$('chat-panel').open) return;
  if (typeof EventSource === 'undefined') {chatState('error', 'Chat unavailable in this browser');return;}
  chatState('connecting', 'Connecting…');
  let source;
  try {source = new EventSource('/api/chat?room=' + encodeURIComponent(chatChannel));}
  catch {chatState('error', 'Chat unavailable');return;}
  chatSource = source;
  source.addEventListener('status', event => {
    if (chatSource !== source) return;
    try {
      const data = JSON.parse(event.data);
      if (typeof data.message === 'string') chatState(data.state, data.message.slice(0, 100));
    } catch { /* Ignore malformed events. */ }
  });
  source.addEventListener('message', event => {
    if (chatSource !== source) return;
    try {appendChatMessage(JSON.parse(event.data));} catch { /* Ignore malformed events. */ }
  });
  source.onerror = () => {
    if (chatSource !== source) return;
    chatState('reconnecting', 'Reconnecting…');
    if (source.readyState === EventSource.CLOSED) {
      source.close(); chatSource = null;
      chatRetryTimer = setTimeout(startChat, 30000);
    }
  };
}
$('chat-clear').addEventListener('click', clearChatMessages);
$('chat-autoscroll').addEventListener('change', () => {
  if ($('chat-autoscroll').checked) $('chat-messages').scrollTop = $('chat-messages').scrollHeight;
});
$('chat-messages').addEventListener('scroll', () => {
  const list = $('chat-messages');
  $('chat-autoscroll').checked = list.scrollHeight - list.clientHeight - list.scrollTop < 40;
});
$('chat-panel').addEventListener('toggle', () => {
  if ($('chat-panel').open) startChat(); else stopChat();
});
window.addEventListener('pagehide', stopChat);
window.addEventListener('pageshow', event => {if (event.persisted && chatChannel) startChat();});
