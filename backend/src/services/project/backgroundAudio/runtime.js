/* Veave background audio: the background videos of this website play as their owner chose when putting each one behind its section.
   data-veave-sound="on": with its sound, which starts once the visitor has used the page (browsers allow no sound before).
   data-veave-sound="off", or no choice at all: always muted with the volume at zero, never heard. Nothing is shown on the page.
   Added to the website when it is built: one copy serves every page and every background video (uploaded files and YouTube). */
(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.__veaveBackgroundAudio) return; // once per page
  window.__veaveBackgroundAudio = true;

  var YOUTUBE = /^https:\/\/www\.youtube(-nocookie)?\.com$/;
  var inStudio = typeof window.__veavePathname === 'function'; // the preview of the studio, which keeps the choice for its sandboxed page
  var quiet = Boolean(window.__veaveAudioQuiet); // a thumbnail, or Veave itself looking at the page: everything stays muted and nothing is asked
  var preference = quiet ? 'muted' : 'sound';   // a thumbnail, or Veave looking at the page, is always silent
  var touched = false;       // the visitor has used the page, so the browser may allow sound
  var refused = false;       // the browser did not allow it: tried again at the visitor's next click
  var firstSeen = new WeakMap(); // video -> when it was first seen playing
  var tubes = new WeakMap();     // YouTube frame -> what its player reported: { muted, known }
  var relayed = '';

  /* ---- the background videos of the page ---- */
  function isBackground(video) { return !video.controls && (video.autoplay || video.loop || Boolean(video.closest('[data-veave-bg]'))); }
  // The owner's choice for this video (on the element or a wrapper around it): only "on" may ever be heard.
  function wanted(element) { var marked = element.closest('[data-veave-sound]'); return Boolean(marked && marked.getAttribute('data-veave-sound') === 'on'); }
  // A video that may never be heard: muted, and its volume at zero as well.
  function silence(video) { if (!video.defaultMuted) video.defaultMuted = true; if (!video.muted) video.muted = true; if (video.volume !== 0) video.volume = 0; }
  // true / false once the browser knows, null before. A browser that cannot tell counts as having sound.
  function hasAudio(video) {
    if (video.readyState < 2) return null;
    if (typeof video.mozHasAudio === 'boolean') return video.mozHasAudio;
    if (video.audioTracks && typeof video.audioTracks.length === 'number') return video.audioTracks.length > 0;
    if (typeof video.webkitAudioDecodedByteCount === 'number') {
      if (video.webkitAudioDecodedByteCount > 0) return true;
      if (video.paused) return null;
      if (!firstSeen.has(video)) firstSeen.set(video, Date.now());
      return Date.now() - firstSeen.get(video) > 1200 ? false : null;
    }
    return true;
  }
  function youtubeFrames() {
    return Array.prototype.filter.call(document.querySelectorAll('iframe[src*="youtube"],iframe[data-studio-yt]'), function (frame) {
      if (frame.hasAttribute('data-studio-yt')) return true;
      var src = frame.getAttribute('src') || '';
      return /\/embed\//.test(src) && /[?&]autoplay=1/.test(src) && /[?&]controls=0/.test(src);
    });
  }
  // How much of it is on the screen (0: none, or faded out in a slideshow).
  function visible(element) {
    var box = element.getBoundingClientRect();
    var height = Math.min(box.bottom, window.innerHeight) - Math.max(box.top, 0);
    var width = Math.min(box.right, window.innerWidth) - Math.max(box.left, 0);
    if (height < 60 || width < 60) return 0;
    for (var node = element, depth = 0; node && node.nodeType === 1 && depth < 3; node = node.parentElement, depth += 1) {
      var style = getComputedStyle(node);
      if (style.visibility === 'hidden' || Number(style.opacity) < 0.5) return 0;
    }
    return height * width;
  }
  // The visitor plays something else with sound (a video with controls, an audio file): the background stays quiet meanwhile.
  function somethingElsePlays(background) {
    return Array.prototype.some.call(document.querySelectorAll('video,audio'), function (media) {
      return background.indexOf(media) < 0 && !media.paused && !media.ended && !media.muted && media.volume > 0;
    });
  }

  /* ---- sound of one video ---- */
  function mute(video) { if (!video.muted) video.muted = true; }
  function resumeMuted(video) {
    video.muted = true;
    var run = video.play();
    if (run && run.catch) run.catch(function () { /* the browser plays no video at all now (battery saver) */ });
  }
  // Setting muted to false is not enough: a browser that does not allow it stops the video. play() tells; the position is never touched.
  function unmute(video) {
    video.muted = false;
    var run;
    try { run = video.play(); } catch (e) { refuse(video); return; }
    if (run && run.then) run.then(function () { if (video.paused) refuse(video); }, function (error) { if (!error || error.name !== 'AbortError') refuse(video); });
  }
  function refuse(video) { refused = true; resumeMuted(video); }

  function tell(frame, message) { try { frame.contentWindow.postMessage(JSON.stringify(message), '*'); } catch (e) { /* still loading */ } }
  function command(frame, name) { tell(frame, { event: 'command', func: name, args: [] }); }
  function tubeState(frame) {
    var state = tubes.get(frame);
    if (!state) {
      state = { muted: true, known: false };
      tubes.set(frame, state);
      frame.addEventListener('load', function () { state.muted = true; state.known = false; });
      // The player takes commands only when its address says so. Done as soon as it is found, before the visitor sees it play.
      var src = frame.getAttribute('src') || '';
      if (src && !/[?&]enablejsapi=1/.test(src)) frame.setAttribute('src', src + '&enablejsapi=1');
    }
    return state;
  }
  window.addEventListener('message', function (event) {
    if (!YOUTUBE.test(event.origin)) return;
    var data; try { data = JSON.parse(event.data); } catch (e) { return; }
    var info = data && data.info;
    if (!info || typeof info !== 'object') return;
    youtubeFrames().forEach(function (frame) {
      if (frame.contentWindow !== event.source) return;
      var state = tubeState(frame);
      state.known = true;
      if (typeof info.muted === 'boolean') state.muted = info.muted;
      if (info.playerState === 2 && !state.muted) { command(frame, 'mute'); command(frame, 'playVideo'); refused = true; } // stopped by the browser
    });
  });

  /* ---- what is heard now ---- */
  function allowed() { return touched || Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive); }
  function survey() {
    var videos = Array.prototype.filter.call(document.querySelectorAll('video'), isBackground);
    var frames = youtubeFrames();
    var players = videos.filter(function (video) { return wanted(video) && hasAudio(video) === true; }).map(function (video) { return { video: video, size: visible(video) }; })
      .concat(frames.filter(wanted).map(function (frame) { return { frame: frame, size: visible(frame.parentElement || frame) }; }));
    var best = null;
    players.forEach(function (player) { if (player.size > 0 && (!best || player.size > best.size)) best = player; });
    return { videos: videos, frames: frames, players: players, best: best };
  }
  // One video is heard at a time: the one that fills most of the screen. All others are muted, and all of them when sound is off.
  function apply() {
    var now = survey();
    var on = preference === 'sound' && allowed() && !refused && !somethingElsePlays(now.videos);
    now.videos.forEach(function (video) { if (!wanted(video)) silence(video); else if (!(on && now.best && now.best.video === video)) mute(video); });
    now.frames.forEach(function (frame) {
      if (frame.hasAttribute('data-studio-yt')) return;
      var state = tubeState(frame);
      var heard = on && Boolean(now.best) && now.best.frame === frame;
      if (!state.known) tell(frame, { event: 'listening', id: 1, channel: 'widget' });
      if (heard === state.muted) { command(frame, heard ? 'unMute' : 'mute'); if (!state.known) state.muted = !heard; }
    });
    if (on && now.best && now.best.video && (now.best.video.muted || now.best.video.paused)) { if (now.best.video.volume === 0) now.best.video.volume = 1; unmute(now.best.video); }
    if (inStudio) relay(on && now.best && now.best.frame ? now.best.frame.getAttribute('data-studio-yt') || '' : '');
    return now;
  }
  // In the studio the YouTube videos are played by the studio, behind this page: it is told which one is heard, and the choice to keep.
  function relay(youtube) {
    var key = youtube + '|' + preference;
    if (key === relayed || window.parent === window) return;
    relayed = key;
    window.parent.postMessage({ type: 'studio-audio', youtube: youtube, preference: preference || '' }, '*');
  }

  function used(event) {
    if (event.isTrusted === false) return;
    touched = true;
    if (preference !== 'sound') return;
    refused = false; // the sound starts with the visitor's first click, tap or key, as browsers ask
    apply();
  }
  ['pointerup', 'touchend', 'keydown'].forEach(function (name) { window.addEventListener(name, used, { capture: true, passive: true }); });

  // A video is muted the moment it is put on the page, before it can play, and again at once if the page's own code unmutes or starts it.
  function quieten(video) { if (!isBackground(video)) return; if (!wanted(video)) silence(video); else if (!(preference === 'sound' && allowed())) mute(video); }
  function muteIn(node) {
    if (node.nodeType !== 1) return;
    if (node.tagName === 'VIDEO') { quieten(node); return; }
    Array.prototype.forEach.call(node.getElementsByTagName('video'), quieten);
  }
  new MutationObserver(function (records) { records.forEach(function (record) { Array.prototype.forEach.call(record.addedNodes, muteIn); if (record.type === 'attributes') muteIn(record.target); }); }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-veave-sound'] });
  ['play', 'playing', 'volumechange'].forEach(function (name) {
    document.addEventListener(name, function (event) { var video = event.target; if (!video || video.tagName !== 'VIDEO' || !isBackground(video)) return; if (!wanted(video)) { silence(video); return; } if (!video.muted) apply(); }, true);
  });

  function start() { muteIn(document.documentElement); apply(); setInterval(apply, 500); }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
}());
