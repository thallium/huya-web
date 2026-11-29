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
function controls(){['load','example'].forEach(id=>$(id).disabled=busy);['cdn','quality','play'].forEach(id=>$(id).disabled=busy||!room);$('mode').disabled=busy;}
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
