const $ = id => document.getElementById(id);
let room, session, hls, busy = false;
function message(text,error=false){$('message').textContent=text;$('message').className='message'+(error?' error':'');}
async function api(path,data,method='POST') {
  const response=await fetch(path,{method,headers:{'content-type':'application/json'},body:data?JSON.stringify(data):undefined});
  const result=await response.json();if(!response.ok)throw Error(result.error||'Request failed.');return result;
}
async function stop() {
  if(hls){hls.destroy();hls=null;}$('video').pause();$('video').removeAttribute('src');$('video').load();
  const old=session;session=null;$('stop').disabled=true;
  if(old)await api('/api/sessions/'+old.id,null,'DELETE').catch(()=>{});
}
function controls(){['load','example'].forEach(id=>$(id).disabled=busy);['cdn','quality','play'].forEach(id=>$(id).disabled=busy||!room);$('mode').disabled=busy;syncSavedControls();}
function qualities(){const old=$('quality').value;$('quality').replaceChildren();room.streams.filter(s=>s.cdn===$('cdn').value).forEach(s=>$('quality').add(new Option(s.label,s.name)));const preferred=[...$('quality').options].find(o=>o.value.split('_').slice(1).join('_')===old.split('_').slice(1).join('_'));if(preferred)$('quality').value=preferred.value;}
$('form').addEventListener('submit',async event=>{
  event.preventDefault();if(busy)return;busy=true;room=null;controls();await stop();$('empty').hidden=false;$('badge').textContent='LOADING';message('Looking up room and available streams…');
  try{room=await api('/api/resolve',{room:$('room').value});$('title').textContent=room.title;$('author').textContent=room.author;$('cdn').replaceChildren();[...new Set(room.streams.map(s=>s.cdn))].forEach(cdn=>$('cdn').add(new Option(cdn,cdn)));qualities();$('badge').textContent='READY';$('status').textContent='Room '+room.channel;message('Room loaded. Choose a quality, then start watching.');}
  catch(error){message(error.message,true);$('badge').textContent='UNAVAILABLE';$('status').textContent='No room loaded';$('title').textContent='Unable to load room';$('author').textContent='Check the link or try another room.';}
  finally{busy=false;controls();}
});
$('play').addEventListener('click',async()=>{
  if(busy||!room)return;busy=true;controls();await stop();$('badge').textContent='CONNECTING';message('Preparing playback. Conversion can take up to 35 seconds…');
  try{
    session=await api('/api/sessions',{resolution:room.id,stream:$('quality').value,mode:$('mode').value});
    $('empty').hidden=true;$('stop').disabled=false;$('status').textContent=$('quality').value+' · '+(session.mode==='hls'?'Direct HLS':'Server conversion');
    const video=$('video');
    if(video.canPlayType('application/vnd.apple.mpegurl'))video.src=session.playback;
    else if(window.Hls?.isSupported()) {hls=new Hls({enableWorker:true});hls.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal){message('Playback interrupted. Start watching again or try another CDN.',true);$('badge').textContent='ERROR';void stop();}});hls.loadSource(session.playback);hls.attachMedia(video);}
    else throw Error('This browser cannot play HLS. Try Safari on iPhone or a current desktop browser.');
    video.play().catch(()=>message('Ready. Tap the play control in the video to begin.'));message('Stream prepared. Tap play if it does not start automatically.');
  }catch(error){message(error.message,true);$('badge').textContent='ERROR';await stop();}
  finally{busy=false;controls();}
});
$('cdn').addEventListener('change',qualities);
$('stop').addEventListener('click',async()=>{await stop();$('empty').hidden=false;$('badge').textContent='STOPPED';message('Stream stopped.');});
$('example').addEventListener('click',()=>{$('room').value='660000';$('form').requestSubmit();});
$('video').addEventListener('playing',()=>{$('badge').textContent='PLAYING';message('Connected.');});
$('video').addEventListener('waiting',()=>{if(session)$('badge').textContent='BUFFERING';});
$('video').addEventListener('error',()=>{if(session){message('Playback failed. Try another CDN or Convert FLV to HLS.',true);$('badge').textContent='ERROR';void stop();}});
window.addEventListener('pagehide',()=>{if(session)fetch('/api/sessions/'+session.id,{method:'DELETE',keepalive:true}).catch(()=>{});});


const SAVED_ROOMS_KEY = 'huya.savedRooms.v1';
let savedRooms = [];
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
    const label = document.createElement('strong'); label.textContent = item.label;
    const url = document.createElement('span'); url.textContent = item.url;
    open.append(label, url);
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
      renderSavedRooms();
      message('Room removed from your saved list.');
      const next = $('saved-list').querySelector('.saved-open');
      (next || $('room')).focus();
    });
    row.append(open, remove);
    $('saved-list').append(row);
  }
  syncSavedControls();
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
  }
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
window.addEventListener('storage', event => {
  if (event.key !== SAVED_ROOMS_KEY && event.key !== null) return;
  try { savedRooms = readSavedRooms(); renderSavedRooms(); }
  catch { message('Saved rooms could not be updated from browser storage.', true); }
});
