// Keep policy independent of the DOM so native Safari recovery can be tested.
export function playbackRecoveryReason({wanted, visible, userPaused, seeking, error, ended, paused, readyState, hasPlayed, now, lastProgressAt}) {
  if (!wanted || !visible || userPaused || seeking) return null;
  if (error) return 'Playback error';
  if (ended) return 'Live stream ended unexpectedly';
  const stalledFor = now - lastProgressAt;
  if (!hasPlayed) return stalledFor >= 45000 ? 'Stream did not start' : null;
  if (paused && readyState >= 3) return null; // Respect a healthy, intentionally paused video.
  return stalledFor >= 30000 ? 'Live stream stopped advancing' : null;
}

// Keep the viewer's quality and explicit playback methods. Each attempt is a
// separate request so the UI can show progress and Stop can cancel the search.
export async function startWithFallback({streams, selected, mode, recoveringFrom, start, cancelled}) {
  const candidates = [selected];
  if (mode === 'auto') {
    const seen = new Set([selected.cdn]);
    for (const stream of streams) {
      if (stream.bitrate !== selected.bitrate || seen.has(stream.cdn)) continue;
      candidates.push(stream);
      seen.add(stream.cdn);
      if (candidates.length === 3) break;
    }
    if (recoveringFrom === 'remux') candidates.push(candidates.shift());
  }
  // Check other HLS lines before opening any FFmpeg process. Avoid immediately
  // reselecting the HLS feed that just failed in the browser.
  const attempts = mode === 'auto' ? [
    ...candidates.filter(s => recoveringFrom !== 'hls' || s !== selected)
      .map(stream => ({stream, method:'auto', hlsOnly:true})),
    ...candidates.map(stream => ({stream, method:'remux'})),
  ] : [{stream:selected, method:mode}];
  let failure;
  for (const {stream, method, hlsOnly} of attempts) {
    if (cancelled()) return null;
    try {
      const session = await start(stream, method, hlsOnly);
      return {session, stream};
    } catch (error) {
      if (cancelled()) return null;
      if (![502, 503, 504].includes(error.status) || attempts.length === 1) throw error;
      failure = error;
    }
  }
  throw Error('No tested CDN could start live playback at this quality. Try a lower quality or retry later. ' + failure.message);
}
