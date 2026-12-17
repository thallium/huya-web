// Keep policy independent of the DOM so native Safari recovery can be tested.
export function playbackRecoveryReason({wanted, visible, userPaused, seeking, error, ended, paused, readyState, hasPlayed, now, lastProgressAt, mode}) {
  if (!wanted || !visible || userPaused || seeking) return null;
  if (error) return 'Playback error';
  if (ended) return 'Live stream ended unexpectedly';
  const stalledFor = now - lastProgressAt;
  if (!hasPlayed) return stalledFor >= 45000 ? 'Stream did not start' : null;
  if (paused && readyState >= 3) return null; // Respect a healthy, intentionally paused video.
  // hls.js can keep retrying playlist errors long after the buffer is empty.
  const timeout = mode === 'hls' && readyState < 3 ? 10000 : 30000;
  return stalledFor >= timeout ? 'Live stream stopped advancing' : null;
}

// Keep the viewer's quality and explicit playback methods. Each attempt is a
// separate request so the UI can show progress and Stop can cancel the search.
export async function startWithFallback({streams, selected, mode, recoveringFrom, start, cancelled}) {
  const candidates = [selected];
  const directRecovery = mode === 'hls' && recoveringFrom === 'hls';
  if (mode === 'auto' || directRecovery) {
    const seen = new Set([selected.cdn]);
    // Walk forward from the failed line so repeated drops can reach a third CDN.
    const index = streams.indexOf(selected);
    const ordered = directRecovery ? streams.slice(index + 1).concat(streams.slice(0, index)) : streams;
    for (const stream of ordered) {
      if (stream.bitrate !== selected.bitrate || seen.has(stream.cdn)) continue;
      candidates.push(stream);
      seen.add(stream.cdn);
      if (candidates.length === 3) break;
    }
    if (recoveringFrom === 'remux' || directRecovery) candidates.push(candidates.shift());
  }
  // Check other HLS lines before opening any FFmpeg process. Avoid immediately
  // reselecting the HLS feed that just failed in the browser.
  const attempts = mode === 'auto' ? [
    ...candidates.filter(s => recoveringFrom !== 'hls' || s !== selected)
      .map(stream => ({stream, method:'auto', hlsOnly:true})),
    ...candidates.map(stream => ({stream, method:'remux'})),
  ] : candidates.map(stream => ({stream, method:mode, hlsOnly:directRecovery || undefined}));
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
