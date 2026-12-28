import { T } from '../../utils/frameSecurity.js';

/**
 * What the section editor's frame is allowed to tell the studio (nothing else is accepted), and the shape each message must have.
 * Fields that are not named here are kept, so a new harmless field does not break the editor; a missing or wrongly typed one does.
 */
const element = T.obj();
const optionalText = T.opt(T.str(200000));
export const SECTION_EDITOR_MESSAGES = {
  'sec-edit-ready': {},
  'sec-edit-change': { edits: T.arr(500) },
  'sec-selection': { id: T.num(), part: T.str(5000), href: T.opt(T.str(4000)), text: optionalText, old: optionalText },
  'sec-guides': { box: T.opt(T.obj()) },
  'sec-dragging': { on: T.opt(T.bool()) },
  'sec-edit-height': { height: T.num() },
  'sec-drag-end': { reorder: T.opt(T.obj()), history: T.opt(T.oneOf('undo', 'redo')) },
  'sec-group': { count: T.num(), items: T.opt(T.arr(200)) },
  'sec-layout-problem': { text: T.str(500) },
  'sec-press': { index: T.num() },
  'sec-key': { key: T.oneOf('delete', 'duplicate', 'undo', 'redo') },
  'sec-op': { kind: T.oneOf('style', 'attr'), elementId: T.str(200), ref: T.opt(T.obj()) },
  'section-root': { element },
  'design-group-state': { state: T.obj() },
  'visual-element-selected': { element },
  'visual-element-rect-updated': { elementId: T.str(200), rect: T.opt(T.obj()) },
  'clear-inspect-selection': {},
  'studio-pending-text': { pendId: T.str(100), text: T.str(5000) },
  'studio-insert-moved': { pendId: T.str(100), ref: T.obj(), placement: T.opt(T.str(30)) },
  'studio-image-edit': { src: T.opt(T.str(4000)), alt: T.opt(T.str(2000)) }
};

/** What the live website preview (a generated site plus the studio's own scripts) may tell the studio. */
// The HTML and stylesheets of a whole section: a big section (many cards, photos and code marks) is well over 200,000 characters.
const sectionText = T.opt(T.large(8 * 1024 * 1024));
/** The largest message the preview may send (a whole section with its stylesheets). */
export const SITE_PREVIEW_MAX_BYTES = 24 * 1024 * 1024;
export const SITE_PREVIEW_MESSAGES = {
  'preview-rendered': {},
  'preview-route-changed': { route: T.opt(T.str(2000)) },
  'veave-component-registry': {},
  'studio-open-external': { url: T.str(2048) },
  'studio-yt-layers': { items: T.opt(T.arr(200)) },
  'studio-audio': { youtube: T.opt(T.str(20)), preference: T.opt(T.str(10)) },
  'studio-edit-texts': { items: T.opt(T.arr(2000)) },
  'studio-text-list': { items: T.opt(T.arr(5000)) },
  'studio-text-part': {},
  'studio-text-selected': {},
  'studio-text-deselected': {},
  'studio-text-typed': {},
  'studio-scroll': { y: T.opt(T.num()) },
  'studio-section-html': { key: T.opt(T.str(200)), html: sectionText, head: sectionText },
  'studio-section-edit': { html: sectionText, head: sectionText },
  'studio-section-missing': {},
  'studio-chrome-missing': {},
  'studio-lift-state': {},
  'studio-nav-section': {},
  'studio-image-edit': { src: T.opt(T.str(4000)), alt: T.opt(T.str(2000)) },
  'studio-image-remove': { src: T.opt(T.str(4000)) },
  'studio-preview-touch': {},
  // window.VEAVE_AI.ask in the preview of a draft: the studio asks the server with the signed-in account and answers the frame.
  'veave-ai-ask': { id: T.str(64), question: T.str(600), topic: T.opt(T.str(200)) }
};

/** What the studio's generated-code preview may tell the studio. */
export const CODE_PREVIEW_MESSAGES = {
  'preview-rendered': {},
  'visual-text-edited': { oldText: T.str(20000), newText: T.str(20000) },
  'veave-component-registry': {},
  'visual-element-selected': { element: T.obj() },
  'clear-inspect-selection': {},
  'visual-element-rect-updated': { rect: T.opt(T.obj()) },
  'preview-route-changed': { route: T.opt(T.str(2000)) },
  'studio-open-external': { url: T.str(2048) }
};
