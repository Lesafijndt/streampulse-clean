const TIKTOK_ORIGIN = 'https://www.tiktok.com';
const YOUTUBE_ORIGIN = 'https://www.youtube.com';
const TIKTOK_COMMANDS = new Set(['play', 'pause', 'mute', 'unMute', 'seekTo']);

/** Autoplay can report transient mute even when the viewer never chose mute. */
export function shouldAutoUnmuteTikTok({ mutedIntent = null, mutePreference = 'auto' } = {}) {
  return mutedIntent !== true && mutePreference !== 'muted';
}

/** Ignore the initial autoplay mute echo until host unmute is confirmed or startup settles. */
export function shouldIgnoreTikTokStartupMute({
  muted,
  startupMuteGuardActive = false,
  startupAudioConfirmed = false,
  explicitMutePreference = 'auto',
} = {}) {
  return muted === true &&
    startupMuteGuardActive &&
    !startupAudioConfirmed &&
    explicitMutePreference !== 'muted';
}

/** Build a TikTok player URL that autoplays without locking its volume controls. */
export function buildTikTokPlayerUrl(videoId, { paused = false } = {}) {
  const id = String(videoId || '').trim();
  if (!id) return '';
  // TikTok's muted=1 embed option prevents users from changing volume in the player.
  // Keep muted=0 so its inline volume button and the host's mute/unmute commands work.
  const autoplay = paused ? 0 : 1;
  return `https://www.tiktok.com/player/v1/${encodeURIComponent(id)}?autoplay=${autoplay}&loop=0&muted=0&controls=1&progress_bar=1&play_button=1&volume_control=1&fullscreen_button=1&timestamp=1&description=0&music_info=0&closed_caption=0&native_context_menu=0&rel=0`;
}
const YOUTUBE_COMMANDS = new Set(['addEventListener','playVideo','pauseVideo','mute','unMute','setVolume','seekTo','getCurrentTime','getDuration','getVolume','getPlayerState','isMuted']);

export function postTikTokPlayerCommand(target, type, value = null) {
  if (!target || typeof target.postMessage !== 'function' || !TIKTOK_COMMANDS.has(type)) return false;
  try { target.postMessage({ type, value, 'x-tiktok-player': true }, TIKTOK_ORIGIN); return true; }
  catch { return false; }
}

export function postYouTubePlayerCommand(target, command, args = []) {
  if (!target || typeof target.postMessage !== 'function' || !YOUTUBE_COMMANDS.has(command) || !Array.isArray(args)) return false;
  try { target.postMessage(JSON.stringify({ event: 'command', func: command, args }), YOUTUBE_ORIGIN); return true; }
  catch { return false; }
}


/**
 * Restore the viewer's previous play/pause and audio state after a tab switch.
 * A video that was playing should resume; a deliberate pause stays paused.
 */
export function getVisibilityRestoreCommands(platform, { paused = false, muted = null } = {}) {
  const commands = [];
  if (paused) {
    if (platform === 'youtube') commands.push('pauseVideo');
    else if (platform === 'tiktok') commands.push('pause');
  } else {
    if (platform === 'youtube') commands.push('playVideo');
    else if (platform === 'tiktok') commands.push('play');
  }
  if (muted === true) commands.push('mute');
  else if (muted === false) commands.push(platform === 'youtube' ? 'unMute' : platform === 'tiktok' ? 'unMute' : '');
  return commands.filter(Boolean);
}


/** Build ordered player commands to restore the prior position and controls after tab return. */
export function getVisibilityRestoreActions(platform, { paused = false, muted = null, currentTime = 0 } = {}) {
  const actions = [];
  const seconds = Number(currentTime);
  // Pause first so seeking after an iframe resumes from an unstarted state does not
  // briefly start playback when the viewer explicitly left it paused.
  if (paused) {
    if (platform === 'youtube') actions.push({ command: 'pauseVideo' });
    else if (platform === 'tiktok') actions.push({ command: 'pause' });
  }
  if (Number.isFinite(seconds) && seconds > 0.5) {
    if (platform === 'youtube') actions.push({ command: 'seekTo', args: [seconds, true] });
    else if (platform === 'tiktok') actions.push({ command: 'seekTo', value: seconds });
  }
  // Seek first, then resume videos that were active before the tab switch.
  if (!paused) {
    if (platform === 'youtube') actions.push({ command: 'playVideo' });
    else if (platform === 'tiktok') actions.push({ command: 'play' });
  }
  if (muted === true) actions.push({ command: 'mute' });
  else if (muted === false && (platform === 'youtube' || platform === 'tiktok')) actions.push({ command: 'unMute' });
  return actions;
}

/** Same media document can represent a later submission or an explicit replay. */
export function getPlaybackGeneration(video) {
  if (!video) return '';
  return [video.id, video.timestamp || video.createdAt || 0, video.playedAt || 0].map(String).join(':');
}

/** One completion per mounted request generation, based only on provider evidence. */
export function createPlaybackCompletionTracker() {
  let completed = false;
  let failed = false;
  let playing = false;
  let previousTime = null;
  let latestTime = null;
  let advanced = false;
  let providerDuration = null;
  const fail = () => {
    failed = true;
    completed = false;
    playing = false;
    previousTime = latestTime = null;
    advanced = false;
  };
  return {
    get completed() { return completed; },
    get failed() { return failed; },
    fail,
    observe({ state, currentTime, duration, paused = false, failed: reportedFailure = false } = {}) {
      if (reportedFailure && !failed) fail();
      if (completed) return false;
      // ENDED is authoritative even if PAUSED immediately preceded it, or the
      // listener attached too late to see PLAYING. A saved pause must not mask it.
      if (state === 0) {
        // An error's synthetic ENDED is not completion and must not latch it.
        // Require fresh PLAYING and forward samples after any such event.
        if (failed) { fail(); return false; }
        completed = true; return true;
      }
      if (Number.isFinite(state)) playing = state === 1;
      const time = typeof currentTime === 'number' ? currentTime : NaN;
      const reportedLength = typeof duration === 'number' ? duration : NaN;
      if (Number.isFinite(reportedLength) && reportedLength > 0) providerDuration = reportedLength;
      const length = providerDuration;
      // Player messages are partial: final time may arrive before duration.
      // Retain forward progress across stationary or duration-only updates, but
      // discard it on pause, buffering, or rewind so a seek cannot finish a clip.
      if (!playing || paused) {
        previousTime = null;
        latestTime = null;
        advanced = false;
      } else if (Number.isFinite(time) && time >= 0) {
        latestTime = time;
        if (previousTime !== null && time < previousTime) {
          previousTime = null;
          advanced = false;
        } else {
          if (previousTime !== null && time > previousTime) advanced = true;
          previousTime = time;
        }
      }
      // A state change or a single seek cannot establish recovery. Only forward
      // provider time while actively playing can dismiss a latched failure.
      if (failed && advanced) failed = false;
      // Some embeds report the final media time without an ended notification.
      // Require actual forward progress at the boundary; never use elapsed wall
      // time, metadata duration, a paused seek, or a near-end rewind as completion.
      const atEnd = !failed && playing && !paused && advanced && latestTime !== null && Number.isFinite(length) &&
        length > 0 && latestTime >= length;
      if (atEnd) completed = true;
      return atEnd;
    },
  };
}
