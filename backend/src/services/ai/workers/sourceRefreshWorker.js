/**
 * "You missed some pages, crawl the real website again": find the pages the project lacks and build each one from its real page.
 *
 * Moved out of jobManager. It does not touch the job document: progress goes through `onStep` (which also throws when the job was
 * cancelled) and the caller saves the result. Collaborators are passed in `deps` so this module has no import cycle with jobManager.
 *
 * Failure rules (unchanged):
 *   nothing missing            throws "... The project was not changed."
 *   a page fails               recorded in `failures`, the other pages still build; a cancellation always propagates
 *   no page could be built     throws "... The project was not changed."
 */
const sourceRefreshService = require('../../clone/sourceRefreshService');

/**
 * @param deps { captureWebsite, hasRouteDefinition, pageExistsInFiles, fillMissingFromRealPage, localizeInternalRouteLinks, sumUsageRecords, logger }
 * Usage: `fillMissingFromRealPage` already returns normalized usage records (promptTokens, ...), so they are added with `sumUsageRecords`.
 *  (`mergeOpenRouterUsage` reads the provider's snake_case fields and would count these as zero tokens.)
 * @returns {Promise<{ working, recrawlResult, usage }>} usage is the summed usage of every page built, on top of `usage` passed in
 */
/** A page the site served with a 200 but whose content is its "page not found" screen. */
function looksNotFound(page) {
  const title = String(page?.title || '').trim();
  const text = String((page?.headings || []).map((heading) => (typeof heading === 'string' ? heading : heading?.text || '')).join(' '));
  return /^(?:404\b|error 404|page not found|not found|the page you (?:are|were) looking for)/i.test(title) || /\b(?:404|page not found|we couldn't find that page|this page (?:doesn't|does not) exist)\b/i.test(text) && (page?.sections || []).length <= 2;
}

async function recrawlMissingPages({ jobId, project, files, model, signal, onStep, usage = null, maxNewPages = null, deps }) {
  const { captureWebsite, hasRouteDefinition, pageExistsInFiles, fillMissingFromRealPage, recloneRoute = null, localizeInternalRouteLinks, sumUsageRecords, logger } = deps;
  await onStep('Crawling the real website again to find the pages that were missed...');
  const batchSize = Math.max(1, Math.min(25, Number.parseInt(maxNewPages, 10) || Number.parseInt(process.env.SOURCE_RECRAWL_MAX_PAGES, 10) || 8));
  // An explicit batch only needs the crawl to reach that many pages past the ones the project has (plus a margin for pages that fail to open).
  const crawlLimit = maxNewPages ? (project.provenance?.routes?.length || 0) + batchSize + 5 : null;
  let found = null;
  let lightRemaining = null;
  let requestedPaths = [];
  // "Clone the next N pages": find the addresses without a browser and capture only those pages (no full crawl of the pages the project already has).
  if (maxNewPages) {
    try {
      const { validatePublicUrl } = require('../../clone/websiteCaptureService');
      const urls = await sourceRefreshService.discoverMissingUrls({ project, signal, exists: (pagePath) => hasRouteDefinition(files, pagePath), validateUrl: validatePublicUrl });
      if (!urls.length && urls.complete) {
        // The real website was read and every page it links to is already in the project (or is a duplicate address or a site tool).
        return {
          working: files, usage,
          recrawlResult: { routes: project.provenance?.routes || [], siteMap: project.provenance?.siteMap, created: [], failures: [], remaining: [], unreachable: [], totalCaptured: (project.provenance?.routes || []).length, noNewPages: true,
            message: `There is nothing new to add: the real website has no other pages that the project is missing (${(project.provenance?.routes || []).length} pages are cloned).` }
        };
      }
      if (urls.length) {
        await onStep(`Found ${urls.length} page(s) not in the project yet. Downloading the next ${Math.min(batchSize, urls.length)}...`);
        requestedPaths = urls.slice(0, batchSize + 3).map((item) => item.path);
        const targeted = await captureWebsite(project.provenance.sourceUrl, { signal, onlyRoutes: urls.slice(0, batchSize + 3).map((item) => item.url) });
        const usable = (targeted.pages || []).filter((page) => page.captureStatus === 'captured' && page.path && !looksNotFound(page));
        if (usable.length) {
          found = { capture: targeted, missing: usable, failed: (targeted.pages || []).filter((page) => page.captureStatus !== 'captured').map((page) => ({ path: page.path, status: page.captureStatus })), totalCaptured: usable.length };
          lightRemaining = urls.slice(batchSize + 3).map((item) => item.path);
        }
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || /^Cancelled$/.test(error?.message)) throw error;
      logger.warn(`Job ${jobId} light page discovery failed (${String(error?.message || error).slice(0, 160)}); crawling the site instead.`);
    }
  }
  if (!found) found = await sourceRefreshService.findMissingPages({
    project, signal, capture: captureWebsite, maxRoutes: crawlLimit,
    exists: (pagePath) => hasRouteDefinition(files, pagePath)
  });
  // A page counts as new only if its final address (after redirects) is not already a page of the project and not already in this batch.
  const keyOf = (pagePath) => String(pagePath || '/').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase() || '/';
  const have = new Set((project.provenance?.routes || []).map((route) => keyOf(route.path)));
  const fresh = [];
  for (const page of found.missing) {
    const key = keyOf(page.path);
    if (have.has(key) || hasRouteDefinition(files, page.path)) continue;
    have.add(key);
    fresh.push(page);
  }
  found = { ...found, missing: fresh };
  let batch = found.missing.slice(0, batchSize);
  let capture = found.capture;
  if (batch.length && !lightRemaining) {
    // The discovery crawl also re-downloads every page the project already has, and those images use up the asset budget, so the new
    // pages would get about half of theirs. Capture just the new pages: they then get the whole budget, as in a first clone.
    try {
      await onStep(`Downloading the pages and images of the next ${batch.length} page(s)...`);
      const targeted = await captureWebsite(project.provenance.sourceUrl, { signal, onlyRoutes: batch.map((page) => page.url).filter(Boolean) });
      const usable = new Map((targeted.pages || []).filter((page) => page.captureStatus === 'captured' && page.path).map((page) => [page.path, page]));
      const rebuilt = batch.map((page) => usable.get(page.path)).filter(Boolean);
      if (rebuilt.length) { batch = rebuilt; capture = targeted; }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || /^Cancelled$/.test(error?.message)) throw error;
      logger.warn(`Job ${jobId} targeted capture of the next pages failed (${String(error?.message || error).slice(0, 160)}); using the discovery crawl's copy.`);
    }
  }
  if (!batch.length && requestedPaths.length && found.totalCaptured > 0) {
    // Every address that opened is a page the project already has (the site serves it under another address too, or redirects to it).
    // They are remembered so they stop counting as missing pages and are not tried again.
    const failedPaths = new Set((found.failed || []).map((item) => keyOf(item.path)));
    const aliases = requestedPaths.filter((pagePath) => !failedPaths.has(keyOf(pagePath)));
    if (aliases.length && typeof deps.recordAliases === 'function') {
      try { await deps.recordAliases(aliases); } catch (error) { logger.warn(`Job ${jobId} could not record the duplicate addresses: ${String(error?.message || error).slice(0, 160)}`); }
    }
    const message = `There is nothing new to add: ${aliases.length ? `${aliases.length} remaining address(es) (${aliases.slice(0, 6).join(', ')}) open` : 'the remaining addresses open'} pages the project already has, so ${aliases.length ? 'they are no longer counted as missing' : 'nothing was added'}.`;
    // The caller still checks the menu against the real one; it stops with this message when that finds nothing to repair either.
    return {
      working: files, usage,
      recrawlResult: { routes: project.provenance?.routes || [], siteMap: project.provenance?.siteMap || found.capture?.siteMap, created: [], failures: [], remaining: [], unreachable: found.failed.slice(0, 20), totalCaptured: found.totalCaptured, noNewPages: true, message }
    };
  }
  if (!batch.length) {
    const failedNote = found.failed.length ? ` ${found.failed.length} page(s) could not be opened (${found.failed.slice(0, 5).map((item) => item.path).join(', ')}).` : '';
    throw new Error(`Crawled the real website again: ${found.totalCaptured} page(s) found, and the project already has all of them.${failedNote} The project was not changed.`);
  }
  let routes = [...(project.provenance.routes || [])];
  const created = [];
  const failures = [];
  let working = files;
  let totalUsage = usage;
  for (let index = 0; index < batch.length; index += 1) {
    const page = batch[index];
    try {
      const filled = await fillMissingFromRealPage({
        files: working, source: { page, capture }, provenance: { ...project.provenance, routes },
        model, signal, treatAsNew: true,
        onStep: (message) => onStep(`Page ${index + 1} of ${batch.length} (${page.path}): ${message}`)
      });
      if (!filled.changed.length || !pageExistsInFiles(filled.files, page.path, { routes })) throw new Error('the page could not be added to the project routes');
      working = filled.files;
      if (filled.usage) totalUsage = sumUsageRecords(totalUsage, filled.usage);
      // A page written by the model can leave empty boxes where pictures were not available, or miss content. Every new page is measured
      // against the real page and replaced by the exact rebuild from the capture when that matches the real page better.
      if (recloneRoute) {
        try {
          const checked = await recloneRoute({
            files: working, source: { page, routePath: page.path, capture }, provenance: { ...project.provenance, routes }, model, signal,
            onStep: (message) => onStep(`Page ${index + 1} of ${batch.length} (${page.path}): ${message}`)
          });
          if (checked.usage) totalUsage = sumUsageRecords(totalUsage, checked.usage);
          if (checked.changed.length && checked.report?.via && pageExistsInFiles(checked.files, page.path, { routes })) {
            working = checked.files;
            logger.info(`Job ${jobId} re-crawl: ${page.path} matched the real page ${Math.round((checked.report.before ?? 0) * 100)}% -> ${Math.round((checked.report.after ?? 0) * 100)}% (${checked.report.via}).`);
          }
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError' || /^Cancelled$/.test(error?.message)) throw error;
          logger.warn(`Job ${jobId} re-crawl could not compare ${page.path} with the real page: ${String(error?.message || error).slice(0, 200)}`);
        }
      }
      routes = [...routes, { path: page.path, title: page.title, description: page.description, headings: (page.headings || []).slice(0, 12), sections: (page.sections || []).slice(0, 20).map(({ tag, id, text }) => ({ tag, id, text })) }];
      created.push({ path: page.path, textMissingAfter: filled.report.after.missing, textTotal: filled.report.after.total });
    } catch (error) {
      if (signal?.aborted || /^Cancelled$/.test(error?.message)) throw error;
      failures.push({ path: page.path, reason: String(error?.message || error).slice(0, 300) });
      logger.warn(`Job ${jobId} re-crawl could not add ${page.path}: ${failures[failures.length - 1].reason}`);
    }
  }
  if (!created.length) throw new Error(`Found ${found.missing.length} missing page(s) but could not build any: ${failures.map((item) => `${item.path} (${item.reason})`).join('; ')}. The project was not changed.`);
  // Menus and links elsewhere that still point at the real site now go to the new local pages.
  const builtPages = batch.filter((page) => created.some((item) => item.path === page.path));
  working = localizeInternalRouteLinks(working, { pages: builtPages });
  // Placeholder menu links ("/") for these pages now go to them, and src/data/routes.js lists them.
  const wiring = require('../../clone/assetLocalizationService').wireNavigationLinks(working, builtPages);
  working = wiring.files;
  if (wiring.wired.length) logger.info(`Job ${jobId} re-crawl pointed ${wiring.wired.length} menu link(s) at the new pages: ${[...new Set(wiring.wired.map((item) => `${item.label} -> ${item.path}`))].join(', ')}`);
  return {
    working,
    usage: totalUsage,
    recrawlResult: {
      routes, siteMap: lightRemaining ? (project.provenance?.siteMap || found.capture.siteMap) : found.capture.siteMap, created, failures,
      remaining: lightRemaining ? [...found.missing.slice(batchSize).map((page) => page.path), ...lightRemaining] : found.missing.slice(batchSize).map((page) => page.path),
      unreachable: found.failed.slice(0, 20), totalCaptured: found.totalCaptured
    }
  };
}

/**
 * After "clone this page again": the rebuilt page is a copy of the real one WITHOUT the real site's scripts. Make its content visible,
 * then let the model fix what still differs from the real page, so validation judges the repaired page, not the raw copy.
 *
 * Failure rules (unchanged): a cancellation propagates; any other failure is logged and the repair is skipped. The returned
 * `files` are then whatever state was reached (visibility guard applied or not), and `failed` is true so the caller keeps its
 * own change list.
 *
 * @param deps { capturedVisibility, cloneVisualRepair, incrementalValidation, fidelityAudit, inspectRenderedPreview, snapshotLivePage, logger }
 * @param ask  async (messages) => completion; the caller bills it
 * @returns {Promise<{ files, repair, failed }>} repair is { initial, final, passes, remaining } or null
 */
async function repairRecloned({ jobId, files, source, signal, onState, ask, deps }) {
  const { capturedVisibility, cloneVisualRepair, incrementalValidation, fidelityAudit, inspectRenderedPreview, snapshotLivePage, logger, structuralAudit, inspectLivePage } = deps;
  let current = files;
  try {
    const guarded = await capturedVisibility.ensureCapturedContentVisible(current, { signal, routes: [source.routePath] });
    current = guarded.files;
    let repair = null;
    const repairPasses = Number.parseInt(process.env.CLONE_VISUAL_REPAIR_PASSES ?? '2', 10);
    if (repairPasses > 0 && process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key') {
      const repaired = await cloneVisualRepair.runCloneVisualRepair({
        files: current, routes: [source.routePath], maxPasses: repairPasses, signal,
        validation: incrementalValidation, fidelity: fidelityAudit,
        render: (renderFiles, options) => inspectRenderedPreview(renderFiles, { signal, ...options }),
        reference: async () => ({ url: source.url, snapshot: source.page.fidelity || await snapshotLivePage(source.url, { signal }) }),
        ask, onState
      });
      if (repaired.passes?.length) {
        current = repaired.files;
        repair = { initial: repaired.initial, final: repaired.final, passes: repaired.passes, remaining: repaired.remaining };
        logger.info(`Job ${jobId} re-cloned ${source.routePath}: ${repaired.initial.issues} -> ${repaired.final.issues} difference(s) from the real page after repair.`);
      }
    }
    // The final check, against the real page: structure (logos, headers, buttons, profile counts, empty boxes, text), not only words and colours.
    let validation = null;
    if (structuralAudit && inspectLivePage) {
      try {
        const audited = await structuralAudit.auditRoute({ files: current, routePath: source.routePath, originUrl: source.url, assets: source.capture?.assets || [], signal, deps: { inspectRenderedPreview, inspectLivePage } });
        validation = { route: source.routePath, ok: audited.ok, summary: structuralAudit.describe(audited), blocking: audited.blocking.map(({ kind, message, expected, actual, samples, labels }) => ({ kind, message, expected, actual, samples, labels })), advisory: audited.advisory.map(({ kind, message }) => ({ kind, message })), text: audited.text, counts: audited.summary };
      } catch (auditError) {
        if (signal?.aborted || auditError?.name === 'AbortError') throw auditError;
        validation = { route: source.routePath, ok: null, summary: `The structure could not be checked: ${String(auditError.message).slice(0, 160)}` };
      }
    }
    return { files: current, repair, validation, failed: false };
  } catch (repairError) {
    if (signal?.aborted || repairError?.name === 'AbortError') throw repairError;
    logger.warn(`Job ${jobId} re-clone visual repair skipped: ${repairError.message}`);
    return { files: current, repair: null, failed: true };
  }
}

module.exports = { recrawlMissingPages, repairRecloned, looksNotFound };
