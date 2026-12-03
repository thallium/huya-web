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
