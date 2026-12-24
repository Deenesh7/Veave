import { sectionEditScript, sectionVisualScript } from './sectionEditScripts';
import { sectionResizeScript } from './sectionResizeScript';
import { sectionDesignScript } from './sectionDesignScript';
import { sectionLayoutScript } from './sectionLayoutScript';
import { YOUTUBE_STILL_SCRIPT } from './previewScripts';
import { frameShimScript, throughShim } from '../../utils/frameSecurity';

const esc = (value) => String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// The popup's frame is tall and shown inside a scrolling window, so the browser treats a picture far down the section as "not near the screen"
// and never loads a loading="lazy" one until it is scrolled to. The section is edited as a whole: every picture is loaded at once.
const LAZY = /\sloading\s*=\s*(?:"lazy"|'lazy'|lazy)(?=[\s>/])/gi;
export const eagerImages = (html) => String(html || '').replace(/<img\b[^>]*>/gi, (tag) => tag.replace(LAZY, ' loading="eager"'));

// The copy of a section loses "muted" (the browser keeps it as a state of the video, not in the markup), so a background video would play
// with its audio here, whatever the owner chose. Every video is silent in the popup; the page preview and the website play the sound.
const silentVideos = (html) => html.replace(/<video\b(?=[\s>])/gi, '<video muted');

// Pictures that a script fills in later (data-src, data-lazy-src) have no such script in the popup: the address is put into src here.
function fillPictures() {
  var empty = function (value) { return !value || /^data:image\/(?:gif|svg\+xml);base64,(?:R0lGODlhAQABA|PHN2ZyB)/i.test(value) || /^about:blank$/i.test(value); };
  Array.prototype.forEach.call(document.querySelectorAll('img'), function (img) {
    var lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
    if (lazy && empty(img.getAttribute('src'))) img.setAttribute('src', lazy);
    var set = img.getAttribute('data-srcset') || img.getAttribute('data-lazy-srcset');
    if (set && !img.getAttribute('srcset')) img.setAttribute('srcset', set);
  });
}

export const SECTION_FRAME_CSS = `html,body{margin:0;background:transparent;overflow-x:hidden;max-width:100%}#studio-edit-root{max-width:100%}#studio-edit-root :is([class*="min-h-screen"],[class*="h-screen"],[class*="min-h-[100"],[class*="h-[100"],[style*="vh"]){min-height:0!important;height:auto!important}#studio-edit-root img,#studio-edit-root video,#studio-edit-root svg,#studio-edit-root canvas,#studio-edit-root iframe,#studio-edit-root table{max-width:100%}#studio-edit-root :is([class*="overflow-x-auto"],[class*="overflow-x-scroll"],[class*="overflow-auto"],[class*="snap-x"],[style*="overflow-x: auto"],[style*="overflow-x: scroll"],[style*="overflow: auto"],[style*="overflow: scroll"]){overflow-x:visible!important;flex-wrap:wrap!important;max-width:100%}#studio-edit-root :is([class*="snap-x"],[class*="overflow-x-"])>*{scroll-snap-align:none;min-width:0;max-width:100%}[data-studio-edit]{min-width:1ch}[data-studio-hidden]{opacity:.3!important;outline:1px dashed #A4493A}[data-studio-edit]:focus{outline:2px solid #2F7BFF;background:rgba(47,123,255,.08)}[style*="opacity: 0"]:not([data-veave-bg] *),[style*="opacity:0"]:not([data-veave-bg] *),[data-veave-reveal]{opacity:1!important}[style*="visibility: hidden"][style*="opacity"]:not([data-veave-bg] *),[style*="visibility:hidden"][style*="opacity"]:not([data-veave-bg] *),[data-veave-reveal]{visibility:visible!important}[data-veave-reveal]{transition:none!important}`;

// The page of the popup: the real styles of the website and only this section, with its text editable in place.
export function buildSectionDocument(payload, { youtube = false } = {}) {
  return `<!doctype html><html class="${esc(payload.htmlClass)}"><head><meta charset="utf-8"><script>(${frameShimScript.toString()})();</script>${payload.head}
<style>${SECTION_FRAME_CSS}${youtube ? 'iframe[src*="youtube"]{display:none!important}' : ''}</style></head>
<body class="${esc(payload.bodyClass)}"><div id="studio-edit-root">${silentVideos(eagerImages(payload.html))}</div><script>(${fillPictures.toString()})();</script><script>(${throughShim(sectionLayoutScript.toString())})();</script><script>(${throughShim(sectionEditScript.toString())})();</script><script>(${throughShim(sectionVisualScript.toString())})();</script><script>(${throughShim(sectionResizeScript.toString())})();</script><script>(${throughShim(sectionDesignScript.toString())})();</script>${youtube ? '' : YOUTUBE_STILL_SCRIPT}</body></html>`;
}
