/**
 * One visual evaluation of an edit: capture before and after (capture.js) on the shared preview browser, match and compare them
 * (match.js, diff.js), classify every difference against the request (scope.js), calibrate render noise where a pair shows unexpected
 * changes, and score the result (score.js). Every render is counted in, and may be refused by, the job's execution budget.
 *
 * `cache` is kept by the caller across correction rounds of one edit: the files before the edit do not change, so their captures and
 * noise calibrations are measured once (with the same clock and random seed as every later render of this edit).
 */
const { createCaptureSession, captureAll, captureRoute, STATUS } = require('./capture');
const { diffAll, diffCapture } = require('./diff');
const { buildLineMap } = require('./match');
const { classify } = require('./scope');
const { score, OUTCOMES } = require('./score');

const GEOMETRY = new Set(['moved', 'resized']);
const slotKey = (route, width) => `${route}@${width}`;

/** The largest movement or size change of a geometry finding, in CSS pixels. */
function magnitude(finding) {
  const values = [finding.own?.dx, finding.own?.dy, finding.delta?.dx, finding.delta?.dy, finding.delta?.dw, finding.delta?.dh].map((value) => Math.abs(Number(value) || 0));
  return Math.max(0, ...values);
}

/**
 * Renders the page before the edit once more and compares it with the first render of the same files: what differs is render noise.
 * Geometry jitter within VISUAL_NOISE_MARGIN_PX widens the tolerance of those elements; anything else (or more) makes the pair unstable.
 */
async function calibrate({ base, beforeFiles, session, signal, render, settings }) {
  const again = await captureRoute(beforeFiles, { route: base.route, viewport: base.viewport, session, signal, render, shots: { viewport: false, fullPage: false, sections: false } });
  if (again.status !== STATUS.CAPTURED) return { stable: false, reason: `the calibration render was ${again.status}${again.reasons?.length ? ` (${again.reasons[0]})` : ''}`, noise: null, notRun: again.status === STATUS.NOT_RUN };
  const same = await diffCapture(base, again, { lineMap: buildLineMap(beforeFiles, beforeFiles), settings: settings.diff });
  const jitter = same.findings || [];
  const beyond = jitter.filter((finding) => !GEOMETRY.has(finding.kind) || magnitude(finding) > settings.diff.noiseMarginPx);
  if (beyond.length) return { stable: false, reason: `two renders of the same files differ: ${beyond.slice(0, 3).map((finding) => `${finding.kind} ${finding.label || finding.tag || ''}`.trim()).join(', ')}`, noise: null };
  const byKey = new Map();
  for (const finding of jitter) {
    const key = finding.eid || finding.path;
    byKey.set(key, Math.max(byKey.get(key) || 0, magnitude(finding) + settings.diff.noiseMarginPx));
  }
  return { stable: true, reason: jitter.length ? `${jitter.length} element(s) jitter by up to ${settings.diff.noiseMarginPx}px between renders` : '', noise: { byKey } };
}

/**
 * Evaluates one candidate. `request` is the scope request for scope.classify; `retry` is { available, reason }; `render` is the shared
 * preview render (targetRenderVerifier.inspectRenderedPreview with the job's abort signal). Returns the verdict, the classified slots, the
 * captures' cost and the screenshot pairs for a review (buffers; the caller decides what is kept).
 */
async function evaluateVisual({
  beforeFiles, afterFiles, routes, viewports, request = {}, render, signal = null, retry = { available: false, reason: 'no correction is possible' },
  settings = require('../../config/aiConfig').visualSettings(), budget = require('../ai/executionBudget').current(), cache = {}
}) {
  const started = Date.now();
  cache.clockBase = cache.clockBase || Date.now();
  cache.seed = cache.seed || 1;
  cache.noise = cache.noise || {};
  cache.stability = cache.stability || {};
  const session = createCaptureSession({ settings, clockBase: cache.clockBase, seed: cache.seed, budget });
  if (!cache.before) cache.before = await captureAll(beforeFiles, { routes, viewports, session, signal, render });
  const after = await captureAll(afterFiles, { routes, viewports, session, signal, render });
  const lineMap = buildLineMap(beforeFiles, afterFiles);

  const compare = async () => {
    const pixelsStarted = Date.now();
    const diffs = await diffAll({ before: cache.before, after, beforeFiles, afterFiles, noise: cache.noise, settings: settings.diff });
    budget?.notePixelWork(Date.now() - pixelsStarted);
    return { diffs, classified: classify({ diffs, captures: { before: cache.before, after }, request, beforeFiles, afterFiles, lineMap, settings: settings.diff }) };
  };
  let { diffs, classified } = await compare();

  // Selective noise calibration: only pairs that show an unexpected change get a second render of the files before the edit.
  if (settings.score.calibrate) {
    let recalibrated = false;
    for (const slot of classified.slots) {
      const key = slotKey(slot.route, slot.viewportSize.width);
      if (!slot.compared || key in cache.stability || !slot.findings.some((finding) => ['potential', 'severe'].includes(finding.class))) continue;
      const base = cache.before.find((item) => item.route === slot.route && item.viewport.width === slot.viewportSize.width);
      if (!base || base.status !== STATUS.CAPTURED) continue;
      const result = await calibrate({ base, beforeFiles, session, signal, render, settings });
      if (result.notRun) continue; // refused by the budget: not measured, so not known to be stable (reported below)
      cache.stability[key] = { stable: result.stable, reason: result.reason };
      if (result.noise) { cache.noise[key] = result.noise; recalibrated = true; }
    }
    if (recalibrated) ({ diffs, classified } = await compare());
  }

  // A page that rendered before the edit and no longer renders is a severe regression (a missing route), not a gap in the comparison.
  const slots = classified.slots.map((slot) => {
    const key = slotKey(slot.route, slot.viewportSize.width);
    const base = cache.before.find((item) => item.route === slot.route && item.viewport.width === slot.viewportSize.width);
    const now = after.find((item) => item.route === slot.route && item.viewport.width === slot.viewportSize.width);
    if (!slot.compared && base?.status === STATUS.CAPTURED && now?.status === STATUS.DID_NOT_RENDER) {
      return {
        ...slot, compared: true, routeMissing: true, match: { identified: 0, structural: 0, total: 0, share: 0 },
        findings: [{ kind: 'route-missing', class: 'severe', route: slot.route, viewport: slot.viewport, slot: `${slot.route}@${slot.viewport}`, label: slot.route, detail: `the page rendered before the edit and does not render after it (${(now.reasons || []).join('; ').slice(0, 200)})`, reason: `a page that worked before the edit no longer renders: ${(now.reasons || [])[0] || ''}`.slice(0, 300) }]
      };
    }
    const calibration = cache.stability[key];
    return { ...slot, stable: calibration ? calibration.stable : true, unstableReason: calibration && !calibration.stable ? calibration.reason : '', calibration: calibration?.reason || '' };
  });
  const budgetStop = session.refusedRenders.length ? session.refusedRenders[0] : null;
  const verdict = score({ slots, retry, settings: settings.score, budgetStop });

  // Screenshot pairs for a review: the whole page of every compared pair, then the sections that hold an unexpected change.
  const shots = [];
  for (const slot of slots) {
    const base = cache.before.find((item) => item.route === slot.route && item.viewport.width === slot.viewportSize.width);
    const now = after.find((item) => item.route === slot.route && item.viewport.width === slot.viewportSize.width);
    if (base?.screenshots?.fullPage || now?.screenshots?.fullPage) {
      shots.push({ route: slot.route, viewport: slot.viewport, region: 'page', before: base?.screenshots?.fullPage?.buffer || null, after: now?.screenshots?.fullPage?.buffer || null, unexpected: (slot.findings || []).filter((finding) => ['potential', 'severe'].includes(finding.class)).length });
    }
    const flagged = new Set((slot.findings || []).filter((finding) => ['potential', 'severe'].includes(finding.class)).map((finding) => finding.section || finding.sectionBefore).filter(Boolean));
    for (const sectionId of flagged) {
      const was = base?.screenshots?.sections?.find((item) => item.sectionId === sectionId);
      const is = now?.screenshots?.sections?.find((item) => item.sectionId === sectionId);
      if (was || is) shots.push({ route: slot.route, viewport: slot.viewport, region: `section ${sectionId}`, before: was?.buffer || null, after: is?.buffer || null, unexpected: (slot.findings || []).filter((finding) => (finding.section || finding.sectionBefore) === sectionId && ['potential', 'severe'].includes(finding.class)).length });
    }
  }
  shots.sort((a, b) => b.unexpected - a.unexpected);

  const omit = (object, keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
  const trim = (finding) => omit(finding, ['ancestry', 'ancestryBefore', 'ancestryAfter']);
  return {
    outcome: verdict.outcome,
    verdict,
    region: classified.region,
    slots: slots.map((slot) => ({ ...omit(slot, ['findings', 'pairs', 'page', 'pixelRegions', 'notCompared']), findings: (slot.findings || []).map(trim), notCompared: (slot.notCompared || []).slice(0, 20) })),
    findings: slots.flatMap((slot) => (slot.findings || []).map(trim)),
    shots,
    cost: {
      renders: session.renders, refusedRenders: session.refusedRenders, renderMs: session.renderMs, screenshots: session.shots, screenshotsRefused: session.shotsRefused,
      crashRecoveries: session.crashRecoveries, calibrated: Object.keys(cache.stability).length, totalMs: Date.now() - started
    },
    diffs
  };
}

module.exports = { evaluateVisual, calibrate, magnitude, OUTCOMES };
