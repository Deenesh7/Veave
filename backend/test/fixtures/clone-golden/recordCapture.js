#!/usr/bin/env node
// Records the capture fixture used by the clone prompt golden tests (deterministic cloning, WP1.7a).
//
// A small synthetic website (pages, CSS, images below) is served to a local headless Chromium through Playwright's page.route()
// on a made-up public host: nothing leaves the machine, no real website is opened, and no AI model is called. The pages are read
// with the SAME exported extractors the crawler uses (analyzeRenderedPage, extractSourcePage, extractStructuredData,
// captureAnimations, captureResponsiveLayouts, collectPageStylesheets) and composed the way crawlSingleRoute composes them; assets
// go through prepareLocalizedAssets and buildAssetPlacementQueue. The result is written to capture.json next to this file.
//
// The golden tests only READ capture.json (they never launch a browser), so the fixture stays fixed across Chromium versions.
// Re-record only on purpose, then re-record the goldens:   node test/fixtures/clone-golden/recordCapture.js
//                                                           UPDATE_CLONE_GOLDEN=1 npm test -- --test-name-pattern golden
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const capture = require('../../../src/services/clone/websiteCaptureService');
const cloneAnimations = require('../../../src/services/clone/cloneAnimations');
const { collectPageStylesheets } = require('../../../src/services/clone/capturedCss');
const { prepareLocalizedAssets, buildAssetPlacementQueue } = require('../../../src/services/clone/assetLocalizationService');
const { PNG_1PX } = require('../clone-capture/syntheticCapture');

const ORIGIN = 'https://golden-fixture.veave.test';
const CAPTURED_AT = '2026-12-28T00:00:00.000Z';
const png = Buffer.from(PNG_1PX);

const css = `
:root { --brand: #0b5fff; --ink: #14171f; }
body { margin: 0; font-family: "Inter", Arial, sans-serif; color: var(--ink); background: #fff; }
header.site { display: flex; justify-content: space-between; align-items: center; padding: 18px 48px; border-bottom: 1px solid #e6e8ee; }
header.site nav a { margin-left: 24px; color: var(--ink); text-decoration: none; font-weight: 500; }
.hero { display: grid; grid-template-columns: 1.2fr 1fr; gap: 48px; padding: 96px 48px; background: linear-gradient(135deg, #eef3ff, #fff); }
.hero h1 { font-size: 56px; line-height: 1.05; margin: 0 0 16px; }
.hero .cta { display: inline-block; padding: 14px 28px; border-radius: 999px; background: var(--brand); color: #fff; transition: transform .2s ease; }
.hero .cta:hover { transform: translateY(-2px); }
.features { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; padding: 72px 48px; }
.card { border: 1px solid #e6e8ee; border-radius: 16px; padding: 24px; box-shadow: 0 8px 24px rgba(20,23,31,.06); }
@keyframes fadeUp { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
.card { animation: fadeUp .6s ease both; }
footer.site { padding: 40px 48px; background: #14171f; color: #c9ccd6; }
@media (max-width: 768px) { .hero, .features { grid-template-columns: 1fr; padding: 48px 20px; } header.site nav { display: none; } }
`;

const shell = (title, body, description) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><meta name="description" content="${description}">
<link rel="stylesheet" href="/styles.css">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Golden Fixture Co","url":"${ORIGIN}/","telephone":"+1-555-0100"}</script>
</head><body>
<header class="site"><a href="/" class="logo"><img src="/img/logo.png" alt="Golden Fixture Co" width="140" height="32"></a>
<nav><a href="/">Home</a><a href="/about">About</a><a href="/services">Services</a><a href="/contact">Contact</a></nav></header>
${body}
<footer class="site"><p>© 2026 Golden Fixture Co · 1 Example Street · <a href="mailto:hello@golden-fixture.veave.test">hello@golden-fixture.veave.test</a></p></footer>
<script>window.__fixtureScriptRan = true;</script>
</body></html>`;

const PAGES = {
  '/': shell('Golden Fixture Co — Home', `
<main><section class="hero"><div><h1>Build calmer websites</h1><p>Deterministic fixtures for clone prompt regression tests. Unicode: café, 東京, 👋.</p>
<a class="cta" href="/contact">Get started</a></div><img src="/img/hero.png" alt="Product dashboard" width="560" height="380"></section>
<section class="features"><article class="card"><h2>Fast</h2><p>Pages load quickly on every device.</p></article>
<article class="card"><h2>Accessible</h2><p>Semantic HTML and keyboard navigation.</p></article>
<article class="card"><h2>Measured</h2><p>Every change is checked against a reference.</p></article></section>
<section><h2>Pricing</h2><table><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Starter</td><td>$9</td></tr><tr><td>Team</td><td>$29</td></tr></tbody></table></section></main>`, 'Home of the golden fixture site.'),
  '/about': shell('About — Golden Fixture Co', `
<main><section class="hero"><div><h1>About us</h1><p>We make stable test data.</p></div><img src="/img/team.png" alt="The team" width="480" height="320"></section>
<section class="features"><article class="card"><h2>Mission</h2><p>Reproducible results.</p></article><article class="card"><h2>History</h2><p>Founded for tests.</p></article></section></main>`, 'About the golden fixture company.'),
  '/contact': shell('Contact — Golden Fixture Co', `
<main><section><h1>Contact</h1><form action="/contact" method="post"><label>Name <input name="name" required></label>
<label>Email <input type="email" name="email" required></label><input type="hidden" name="csrf" value="fixture-token">
<label>Message <textarea name="message"></textarea></label><button type="submit">Send</button></form></section></main>`, 'Contact the golden fixture company.')
};

// Three distinct images (a valid PNG followed by a different trailer each), so asset de-duplication keeps all three.
const IMAGES = Object.fromEntries(['/img/logo.png', '/img/hero.png', '/img/team.png'].map((name) => [name, Buffer.concat([png, Buffer.from(name)])]));

async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort(); // nothing outside the synthetic site is ever fetched
    if (url.pathname === '/styles.css') return route.fulfill({ status: 200, contentType: 'text/css', body: css });
    if (IMAGES[url.pathname]) return route.fulfill({ status: 200, contentType: 'image/png', body: IMAGES[url.pathname] });
    if (PAGES[url.pathname]) return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGES[url.pathname] });
    return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  });
  const fetchSheetText = async (href) => (new URL(href).pathname === '/styles.css' ? css : '');
  const pages = [];
  for (const routePath of Object.keys(PAGES)) {
    const page = await context.newPage();
    await page.goto(`${ORIGIN}${routePath}`, { waitUntil: 'load' });
    await capture.waitForStablePage(page);
    const [analysis, sourceExtraction, structuredData] = await Promise.all([capture.analyzeRenderedPage(page), capture.extractSourcePage(page), capture.extractStructuredData(page)]);
    analysis.extraction = sourceExtraction.extraction;
    analysis.styles = sourceExtraction.styles;
    analysis.animations = await cloneAnimations.captureAnimations(page);
    analysis.animations.capturedAt = CAPTURED_AT;
    analysis.responsiveLayouts = await capture.captureResponsiveLayouts(page);
    analysis.images = [...(analysis.images || []), ...(sourceExtraction.assetReferences || [])];
    const pageType = capture.classifyPage({ path: routePath, title: analysis.title, headings: analysis.headings });
    const stylesheets = await collectPageStylesheets(page, fetchSheetText).catch(() => []);
    pages.push({ url: page.url(), path: routePath, pageType, captureStatus: 'captured', discoveredFrom: routePath === '/' ? null : { source: '/', priority: 1, text: routePath.slice(1) }, scrollStatus: { complete: true }, ...analysis, data: structuredData, links: undefined, stylesheets });
    await page.close();
  }
  pages.push({ url: `${ORIGIN}/services`, path: '/services', captureStatus: 'not-found', title: '', images: [] });
  await browser.close();

  const rawAssets = Object.entries(IMAGES).map(([assetPath, body]) => ({
    url: `${ORIGIN}${assetPath}`, sourceUrls: [`${ORIGIN}${assetPath}`], mimeType: 'image/png', bodyBase64: body.toString('base64'), byteLength: body.length,
    pages: pages.filter((page) => (page.images || []).some((image) => image.src === `${ORIGIN}${assetPath}`)).map((page) => page.path),
    alt: assetPath.slice(5, -4), associations: []
  }));
  const assets = prepareLocalizedAssets(rawAssets).map((asset, index) => ({ ...asset, token: `__VEAVE_CLONE_ASSET_${index}__` }));
  const assetQueue = buildAssetPlacementQueue(assets.filter((asset) => !asset.isDocument), pages);
  for (const page of pages) page.assetQueue = assetQueue.filter((item) => item.page === page.path);
  const result = {
    sourceUrl: `${ORIGIN}/`, canonicalUrl: `${ORIGIN}/`, capturedAt: CAPTURED_AT, pages, assets, assetQueue,
    siteMap: capture.buildSiteMap(pages), screenshots: {}, coverage: { routes: pages.length, durationMs: 0 }
  };
  const out = path.join(__dirname, 'capture.json');
  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`Recorded ${pages.length} pages, ${assets.length} assets, ${fs.statSync(out).size} bytes -> ${path.relative(process.cwd(), out)}\n`);
}

main().catch((error) => { console.error(error); process.exit(1); });
