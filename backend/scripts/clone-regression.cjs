/**
 * Clone regression check on REAL websites (needs network; not part of `npm test`).
 *   node scripts/clone-regression.cjs [url ...]
 * For each site: capture it, rebuild its pages from the capture (no AI), render the rebuild and compare it with the source:
 *   - the source's running animations, transitions and hover changes are also present in the clone
 *   - the clone's web fonts really load
 *   - text / images / colours / layout scores, and the section-by-section picture comparison
 * Prints one JSON report per site and exits with 1 when a check fails.
 */
require('../src/config/loadEnv');
const S = '../src/services/';
const capture = require(`${S}clone/websiteCaptureService.js`);
const localize = require(`${S}clone/assetLocalizationService.js`);
const routeGuarantee = require(`${S}ai/cloneRouteGuarantee.js`);
const fidelity = require(`${S}clone/cloneFidelity.js`);
const animations = require(`${S}clone/cloneAnimations.js`);
const verifier = require(`${S}ai/targetRenderVerifier.js`);

const MIN = { text: 0.9, colors: 0.8, layout: 0.8, sectionAverage: 0.75 };
const DEFAULT_SITES = ['https://animate.style'];

async function checkSite(url) {
  const problems = [];
  const captured = await capture.captureWebsite(url, { maxRoutes: 1 });
  const siteCss = routeGuarantee.buildSiteCss(captured.stylesheets || [], { assets: captured.assets, localizeCss: (css) => localize.replaceAssetReferences(css, captured.assets) });
  let files = [
    { path: 'src/main.jsx', content: "import React from 'react';import ReactDOM from 'react-dom/client';import App from './App.jsx';import './index.css';ReactDOM.createRoot(document.getElementById('root')).render(<App/>);" },
    { path: 'src/App.jsx', content: "import { Routes, Route } from 'react-router-dom';\nexport default function App(){ return <Routes><Route path=\"/\" element={<div/>} /></Routes>; }\n" },
    { path: 'src/index.css', content: 'body{margin:0}' }
  ];
  const rebuilt = routeGuarantee.overrideRoutes(files, captured.pages, ['/'], { localize: (html) => localize.replaceAssetReferences(html, captured.assets), assets: captured.assets, siteCss, originUrl: captured.canonicalUrl, allRoutes: ['/'] });
  files = localize.materializeLocalizedAssets(rebuilt.files, captured.assets);

  let cloneMotion = null;
  let fontState = [];
  await verifier.inspectRenderedPreview(files, {
    routePath: '/', inspect: fidelity.inspectRenderedPage,
    onPage: async (page) => {
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(1200);
      cloneMotion = animations.summarizeAnimations(await animations.captureAnimations(page));
      fontState = await page.evaluate(() => [...document.fonts].map((font) => ({ family: font.family, status: font.status })));
    }
  });
  const score = (await fidelity.measureCloneFidelity(files, captured, { responsive: true })).perPage[0] || {};
  const source = animations.summarizeAnimations(captured.pages[0].animations) || { running: [], transitions: [], hover: [] };

  const names = (summary) => new Set((summary?.running || []).map((item) => item.name || item.property).filter(Boolean));
  const missingMotion = [...names(source)].filter((name) => !names(cloneMotion).has(name));
  if (missingMotion.length) problems.push(`animations missing in the clone: ${missingMotion.join(', ')}`);
  if ((cloneMotion?.transitions?.length || 0) < Math.min(source.transitions.length, 1)) problems.push('transitions missing in the clone');
  if ((cloneMotion?.hover?.length || 0) < Math.min(source.hover.length, 1)) problems.push('hover effects missing in the clone');
  const notLoaded = fontState.filter((font) => font.status !== 'loaded');
  if (notLoaded.length) problems.push(`fonts not loaded: ${[...new Set(notLoaded.map((font) => font.family))].join(', ')}`);
  for (const [key, floor] of Object.entries(MIN)) {
    const value = score[key];
    if (typeof value === 'number' && value < floor) problems.push(`${key} ${value.toFixed(2)} is below ${floor}`);
  }
  return {
    url, ok: problems.length === 0, problems,
    scores: { text: score.text, images: score.images, colors: score.colors, layout: score.layout, sectionAverage: score.sectionAverage },
    weakSections: (score.weakSections || []).map((item) => ({ index: item.index, heading: item.heading, score: item.score })),
    responsive: score.responsive || null,
    motion: { source: { running: source.running.length, transitions: source.transitions.length, hover: source.hover.length }, clone: { running: cloneMotion?.running?.length ?? 0, transitions: cloneMotion?.transitions?.length ?? 0, hover: cloneMotion?.hover?.length ?? 0 } },
    layoutProblems: score.layoutProblems || []
  };
}

(async () => {
  const sites = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_SITES;
  let failed = false;
  for (const url of sites) {
    try {
      const report = await checkSite(url);
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) failed = true;
    } catch (error) {
      failed = true;
      console.log(JSON.stringify({ url, ok: false, problems: [`could not be checked: ${error.message}`] }, null, 2));
    }
  }
  process.exit(failed ? 1 : 0);
})();
