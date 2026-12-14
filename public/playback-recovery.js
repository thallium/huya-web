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
    // A disconnected conversion has already exhausted this CDN's automatic path.
    if (recoveringFrom === 'remux') candidates.push(candidates.shift());
  }
  for (const candidate of candidates) {
    if (cancelled()) return null;
    const method = mode === 'auto' && recoveringFrom === 'hls' && candidate === selected ? 'remux' : mode;
    try {
      const session = await start(candidate, method);
      return {session, stream: candidate};
    } catch (error) {
      if (cancelled()) return null;
      if (![502, 503, 504].includes(error.status) || candidates.length === 1) throw error;
      if (candidate === candidates.at(-1)) {
        throw Error('No tested CDN could start live playback at this quality. Try a lower quality or retry later. ' + error.message);
      }
    }
  }
}
