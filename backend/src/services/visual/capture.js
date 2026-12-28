/**
 * Before/after capture for the visual comparison of an edit.
 *
 * Renders a route of a project (files in memory: the saved revision for "before", the candidate for "after"; nothing is written) through
 * the one shared preview path (targetRenderVerifier.inspectRenderedPreview, with its queue, crash recovery and offline build), stabilised
 * (reduced motion, transitions off, animations finished, video and audio stopped, time and randomness fixed per comparison, fonts, images
 * and network settled), and returns:
 *   - snapshot: every visible element with its identity (Veave element id, source location, repeat-item key, section), geometry, computed
 *     styles, text hashes, link destination, event handlers and image source (layout/layoutGeometryCollector.collectInPage);
 *   - screenshots: the window, the full page (cut at VISUAL_MAX_SCREENSHOT_HEIGHT), each top-level section and each selected element, with
 *     video, canvas and embedded frames masked;
 *   - notCompared: the regions that cannot be compared (video, canvas, frames, endless animations);
 *   - status: captured | incomplete (something did not settle, or the element limit was reached) | did-not-render (the project's own code
 *     failed) | failed (the browser or the render failed, after the shared crash recovery); never "captured" unless it really was.
 * A session (one per comparison) carries the fixed clock and seed, the screenshot allowance (VISUAL_MAX_SCREENSHOTS) and the counts the
 * render budget reads.
 */
const { inspectRenderedPreview, PreviewRenderError, sharedBrowserStats } = require('../ai/targetRenderVerifier');
const { collectInPage } = require('../layout/layoutGeometryCollector');

// NOT_RUN: the job's render budget refused the render (executionBudget.renderRefusal); the pair is reported as not compared.
const STATUS = Object.freeze({ CAPTURED: 'captured', INCOMPLETE: 'incomplete', DID_NOT_RENDER: 'did-not-render', FAILED: 'failed', NOT_RUN: 'not-run' });

const captureSettings = (env = process.env) => require('../../config/aiConfig').visualSettings(env);

/** One comparison's capture session: the same clock and seed for every render, one screenshot allowance, and what was used. */
function createCaptureSession({ settings = captureSettings(), clockBase = Date.now(), seed = 1, onRender = null, budget = null } = {}) {
  const session = {
    clockBase, seed, settings, budget,
    maxShots: settings.capture.maxScreenshots,
    shots: 0, shotsRefused: 0, renders: 0, renderMs: 0, crashRecoveries: 0, refusedRenders: [],
    pendingShots: 0, // taken during the current render, counted into the job budget when it ends
    takeShot() {
      if (session.shots >= session.maxShots || (budget && !budget.allowScreenshot(session.pendingShots))) { session.shotsRefused += 1; return false; }
      session.shots += 1;
      session.pendingShots += 1;
      return true;
    },
    onRender
  };
  return session;
}

/** Runs in the page: the outermost section roots (Veave sections) and the selected elements, with their document rectangles. */
function regionsInPage({ selectedIds = [], maxSections = 12 }) {
  const rectOf = (element) => {
    const r = element.getBoundingClientRect();
    return { x: Math.max(0, Math.round(r.left + window.scrollX)), y: Math.max(0, Math.round(r.top + window.scrollY)), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const roots = [...document.querySelectorAll('#root [data-veave-section]')].filter((element) => element.getAttribute('data-veave-section') === element.getAttribute('data-veave-id'));
  const outermost = roots.filter((element) => !roots.some((other) => other !== element && other.contains(element)));
  const sections = outermost.map((element) => ({ sectionId: element.getAttribute('data-veave-id'), src: element.getAttribute('data-veave-src') || '', rect: rectOf(element) }))
    .filter((item) => item.rect.width > 0 && item.rect.height > 0);
  const elements = selectedIds.map((id) => {
    const element = document.querySelector(`#root [data-veave-id="${CSS.escape(String(id))}"]`);
    return element ? { elementId: id, rect: rectOf(element) } : { elementId: id, rect: null };
  });
  const doc = document.documentElement;
  return { sections: sections.slice(0, maxSections), sectionsFound: sections.length, elements, docHeight: Math.max(doc.scrollHeight, document.body.scrollHeight) };
}

/**
 * Captures one route at one window size. `shots` chooses the pictures ({ viewport, fullPage, sections, elements: [element ids] });
 * `render` is the shared render (inspectRenderedPreview unless a test gives another).
 */
async function captureRoute(files, { route = '/', viewport, session, signal = null, shots = {}, render = inspectRenderedPreview } = {}) {
  const settings = session.settings;
  const want = { viewport: shots.viewport !== false, fullPage: shots.fullPage !== false, sections: shots.sections !== false, elements: shots.elements || [] };
  const started = Date.now();
  let settle = null;
  const screenshots = { viewport: null, fullPage: null, sections: [], elements: [] };
  const notes = [];
  let shotsMs = 0;
  // The job's render budget decides first: a refused render is reported (NOT_RUN, with the reason), never skipped silently.
  const refused = session.budget ? session.budget.beforeRender() : null;
  if (refused) {
    session.refusedRenders.push(`${route}@${viewport.width}: ${refused.message}`);
    return { route, viewport: { name: viewport.name || null, width: viewport.width, height: viewport.height }, status: STATUS.NOT_RUN, reasons: [`not rendered: ${refused.message}`], snapshot: null, screenshots, notCompared: [], settle: null, notes, timings: { totalMs: 0, settleMs: null, shotsMs: 0 }, budget: refused };
  }
  const browserBefore = sharedBrowserStats();
  let recoveries = 0;
  session.pendingShots = 0;
  const result = { route, viewport: { name: viewport.name || null, width: viewport.width, height: viewport.height }, status: STATUS.FAILED, reasons: [], snapshot: null, screenshots, notCompared: [], settle: null, timings: null };
  try {
    const snapshot = await render(files, {
      signal, routePath: route, viewport: { width: viewport.width, height: viewport.height },
      inspect: collectInPage, argument: { maxElements: settings.capture.maxElements },
      stabilize: { clockBase: session.clockBase, seed: session.seed },
      onSettled: (report) => { settle = report; },
      onRecovery: () => { session.crashRecoveries += 1; recoveries += 1; },
      onPage: async (page) => {
        const shotStarted = Date.now();
        const mask = [page.locator('video, canvas, iframe, embed, object')];
        const take = async (options) => {
          if (!session.takeShot()) return null;
          return page.screenshot({ type: 'png', animations: 'disabled', caret: 'hide', mask, scale: 'css', ...options });
        };
        const regions = await page.evaluate(regionsInPage, { selectedIds: want.elements, maxSections: want.sections ? settings.capture.maxSectionShots : 0 });
        const maxHeight = settings.capture.maxScreenshotHeight;
        const cut = (rect) => ({ x: rect.x, y: rect.y, width: Math.max(1, rect.width), height: Math.max(1, Math.min(rect.height, maxHeight)) });
        if (want.viewport) {
          const buffer = await take({ fullPage: false });
          if (buffer) screenshots.viewport = { buffer, width: viewport.width, height: viewport.height };
        }
        if (want.fullPage) {
          const height = Math.min(regions.docHeight, maxHeight);
          const buffer = await take({ fullPage: true, clip: { x: 0, y: 0, width: viewport.width, height: Math.max(1, height) } });
          if (buffer) screenshots.fullPage = { buffer, width: viewport.width, height, truncated: regions.docHeight > maxHeight, docHeight: regions.docHeight };
        }
        for (const section of regions.sections) {
          const clip = cut(section.rect);
          const buffer = await take({ fullPage: true, clip });
          if (buffer) screenshots.sections.push({ sectionId: section.sectionId, src: section.src, rect: section.rect, clip, buffer, truncated: section.rect.height > maxHeight });
        }
        if (regions.sectionsFound > regions.sections.length) notes.push(`${regions.sectionsFound - regions.sections.length} section(s) were not photographed (VISUAL_MAX_SECTION_SHOTS)`);
        for (const element of regions.elements) {
          if (!element.rect || !element.rect.width || !element.rect.height) { notes.push(`the selected element ${element.elementId} is not on the page`); continue; }
          const clip = cut(element.rect);
          const buffer = await take({ fullPage: true, clip });
          if (buffer) screenshots.elements.push({ elementId: element.elementId, rect: element.rect, clip, buffer });
        }
        shotsMs = Date.now() - shotStarted;
      }
    });
    result.snapshot = snapshot;
    result.settle = settle;
    result.notCompared = snapshot.elements.filter((element) => element.dynamic).map((element) => ({ eid: element.identity?.eid || null, path: element.path, tag: element.tag, kind: element.dynamic, rect: element.rect, reason: element.dynamic === 'animating' ? 'still animating after the page was settled' : `${element.dynamic} content changes on its own` }));
    const incomplete = [...(settle?.incomplete || [])];
    if (!settle) incomplete.push('the page was not stabilised before it was measured');
    if (snapshot.truncated) incomplete.push(`the page has more than ${snapshot.elementLimit} elements (VISUAL_MAX_ELEMENTS); the rest were not measured`);
    result.reasons = incomplete;
    result.status = incomplete.length ? STATUS.INCOMPLETE : STATUS.CAPTURED;
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    result.status = error instanceof PreviewRenderError ? STATUS.DID_NOT_RENDER : STATUS.FAILED;
    result.reasons = [String(error?.message || error).slice(0, 300)];
  }
  if (session.shotsRefused) notes.push(`pictures beyond the allowance of ${session.maxShots} (VISUAL_MAX_SCREENSHOTS) were not taken`);
  result.notes = notes;
  result.timings = { totalMs: Date.now() - started, settleMs: settle?.settleMs ?? null, shotsMs };
  session.renders += 1;
  session.renderMs += result.timings.totalMs;
  if (session.budget) {
    const browserAfter = sharedBrowserStats();
    session.budget.afterRender({
      ms: result.timings.totalMs, screenshots: session.pendingShots, crashRecoveries: recoveries,
      launches: Math.max(0, browserAfter.launches - browserBefore.launches), queueWaitMs: Math.max(0, browserAfter.queueWaitMs - browserBefore.queueWaitMs)
    });
  }
  session.pendingShots = 0;
  if (session.onRender) await session.onRender(result);
  return result;
}

/** Captures every route at every window size, one after the other (the shared browser queue limits the renders running at once). */
async function captureAll(files, { routes, viewports, session, signal = null, shots = {}, render } = {}) {
  const results = [];
  for (const route of routes) {
    for (const viewport of viewports) {
      signal?.throwIfAborted?.();
      results.push(await captureRoute(files, { route, viewport, session, signal, shots, render }));
    }
  }
  return results;
}

module.exports = { STATUS, createCaptureSession, captureRoute, captureAll, regionsInPage, captureSettings };
