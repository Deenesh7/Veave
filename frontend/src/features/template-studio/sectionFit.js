// How the section editor shows a section on desktop: the layout width it is laid out at and the scale it is drawn at.
//
// A section that is a little too tall for the window is laid out wider (it reflows and gets shorter) and scaled down, so all of it is seen
// at once. But a very tall section would have to be shrunk so far that its text, its toolbars and their menus become too small to use
// (they are drawn inside the same scaled box). Such a section is shown at its normal size instead, and the editor's canvas scrolls.

export const DESKTOP_WIDTH = 1240;
export const MAX_LAYOUT_WIDTH = 2400;
// The smallest scale a section is shrunk to so that it fits the window's height. Below it, the canvas scrolls instead.
export const MIN_HEIGHT_FIT = 0.6;
// The tallest section the editor shows (a guard against a page that keeps growing). Anything up to it can be scrolled to.
export const MAX_SECTION_HEIGHT = 20000;

/**
 * @param {{ cw: number, room: number, height: number, layoutW: number }} m  the canvas width, the height available in the window, the
 *   section's natural height at the current layout width, and that layout width
 * @returns {{ layoutW: number, fit: number, scrolls: boolean }}
 */
export function desktopFit({ cw, room, height, layoutW }) {
  const widthFit = Math.min(1, cw / DESKTOP_WIDTH);
  const heightFit = room / height;
  // Too tall to fit at a usable size: normal width and size, and the canvas scrolls. A wider layout is never taller, so a section that is
  // too tall at the current width is too tall at the normal width too: this cannot flip back and forth.
  if (height * widthFit > room && heightFit < MIN_HEIGHT_FIT) return { layoutW: DESKTOP_WIDTH, fit: widthFit, scrolls: true };
  // Otherwise (as before): laid out as wide as needed for the whole section to fit the window's height at the window's full width.
  // Changes smaller than 24px are ignored so the layout settles instead of jittering.
  const wanted = Math.round(Math.min(MAX_LAYOUT_WIDTH, Math.max(DESKTOP_WIDTH, cw / Math.min(1, heightFit))));
  const width = Math.abs(wanted - layoutW) > 24 ? wanted : layoutW;
  return { layoutW: width, fit: Math.max(0.3, Math.min(1, cw / width, heightFit)), scrolls: false };
}
