// A synthetic website capture with the same shape websiteCaptureService.captureWebsite returns (test fixture, not real site data).
// It covers every kind of content the serializer separates: page HTML, stylesheet text, screenshots (data URLs), section pictures,
// asset bytes held in bodyBase64 and content (the same bytes), an asset held as a data URL, a document asset, a non-canonical
// base64 string, a failed page, an undefined property and the new deterministic namespaces.

const PNG_1PX = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const JPEG_BYTES = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const SVG_DATA_URL = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="3"/></svg>').toString('base64')}`;
const PDF_BYTES = Buffer.from('%PDF-1.4\n% synthetic document\n', 'latin1');

function syntheticCapture({ capturedAt = '2026-12-28T10:00:00.000Z', durationMs = 4321 } = {}) {
  const jpegDataUrl = `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`;
  return {
    sourceUrl: 'https://example.test/',
    canonicalUrl: 'https://www.example.test/',
    capturedAt,
    screenshots: {
      desktop: jpegDataUrl,
      mobile: jpegDataUrl,
      vision: null,
      routes: [{ path: '/', title: 'Home', dataUrl: jpegDataUrl }, { path: '/about', title: 'About', dataUrl: jpegDataUrl }]
    },
    pages: [
      {
        url: 'https://www.example.test/',
        path: '/',
        pageType: 'landing',
        captureStatus: 'captured',
        discoveredFrom: { source: 'entry', priority: -1 },
        scrollStatus: { reachedBottom: true, cappedByHeight: false, timedOut: false, finalHeight: 2400, iterations: 5 },
        title: 'Example home',
        headings: [{ level: 'H1', text: 'Welcome', rect: { x: 0, y: 80, documentY: 80, width: 600, height: 48 } }],
        extraction: {
          mode: 'browser-rendered-dom',
          html: '<html><head><title>Example home</title></head><body><header class="top">Example</header><main><h1>Welcome</h1><p>Caf\u00e9 \u2014 \u65e5\u672c</p></main></body></html>',
          domHierarchy: [{ tag: 'body', selector: 'body', childCount: 2 }],
          htmlSections: [{ selector: 'main', tag: 'main', heading: 'Welcome', html: '<main><h1>Welcome</h1></main>' }]
        },
        styles: { styleSheets: [{ href: null, accessible: true, rules: [{ type: 'CSSStyleRule', media: '', cssText: 'h1 { color: red; }' }] }], responsiveRules: [] },
        animations: { running: [], libraries: ['Swiper'], capturedAt: '2026-12-28T10:00:05.000Z' },
        sectionShots: [{ index: 0, heading: 'Welcome', rect: { x: 0, y: 0, width: 1440, height: 600 }, thumb: JPEG_BYTES.toString('base64') }],
        images: [{ src: 'https://www.example.test/logo.png', alt: 'Logo' }, { src: SVG_DATA_URL, alt: 'Inline icon', source: 'inline-svg' }],
        data: { fullText: 'Welcome Caf\u00e9', emails: [] },
        links: undefined,
        stylesheetKeys: ['abc123'],
        assetQueue: [{ id: '__VEAVE_CLONE_ASSET_0__:0', token: '__VEAVE_CLONE_ASSET_0__', page: '/', publicPath: '/assets/logos/logo-1.png' }],
        deterministic: { note: 'new capture data travels as is', states: [{ selector: '#tab-1', ariaBefore: 'false', ariaAfter: 'true' }] }
      },
      {
        url: 'https://www.example.test/about',
        path: '/about',
        pageType: 'about',
        captureStatus: 'captured',
        extraction: { mode: 'browser-rendered-dom', html: '<html><body><h1>About us</h1></body></html>', domHierarchy: [], htmlSections: [] },
        animations: null,
        sectionShots: []
      },
      { url: 'https://www.example.test/missing', path: '/missing', title: '', captureStatus: 'not-found', httpStatus: 404, images: [], design: {} }
    ],
    assets: [
      {
        token: '__VEAVE_CLONE_ASSET_0__', url: 'https://www.example.test/logo.png', mimeType: 'image/png',
        bodyBase64: PNG_1PX.toString('base64'), content: PNG_1PX.toString('base64'), encoding: 'base64',
        byteLength: PNG_1PX.length, hash: 'synthetic', sourceUrls: ['https://www.example.test/logo.png'], sourcePaths: ['/logo.png'],
        localPath: 'public/assets/logos/logo-1.png', publicPath: '/assets/logos/logo-1.png', alt: 'Logo', pages: ['/'], associations: []
      },
      {
        token: '__VEAVE_CLONE_ASSET_1__', url: jpegDataUrl, mimeType: 'image/jpeg', dataUrl: jpegDataUrl,
        content: JPEG_BYTES.toString('base64'), encoding: 'base64', byteLength: JPEG_BYTES.length,
        localPath: 'public/assets/images/asset-2.jpg', publicPath: '/assets/images/asset-2.jpg', pages: [], associations: []
      },
      {
        token: '__VEAVE_CLONE_ASSET_2__', url: 'https://www.example.test/brochure.pdf', mimeType: 'application/pdf',
        content: PDF_BYTES.toString('base64'), encoding: 'base64', isDocument: true, byteLength: PDF_BYTES.length,
        localPath: 'public/assets/documents/brochure-3.pdf', publicPath: '/assets/documents/brochure-3.pdf', pages: ['/'], linkedFrom: []
      },
      // Not canonical base64 (line breaks): kept exactly, as text.
      { token: '__VEAVE_CLONE_ASSET_3__', url: 'https://www.example.test/odd.png', mimeType: 'image/png', bodyBase64: `${PNG_1PX.toString('base64').slice(0, 8)}\n${PNG_1PX.toString('base64').slice(8)}` }
    ],
    assetQueue: [{ id: '__VEAVE_CLONE_ASSET_0__:0', order: 0, status: 'pending', token: '__VEAVE_CLONE_ASSET_0__', page: '/' }],
    coverage: { capturedPages: 2, unavailablePages: 1, durationMs, crawlLimit: 40, crawlReport: { complete: false, failedCount: 1 } },
    siteMap: { $page: { path: '/', title: 'Example home', pageType: 'landing' }, about: { $page: { path: '/about', title: 'About', pageType: 'about' } } },
    urlRegistry: { discoveredURLs: ['https://www.example.test/'], failedURLs: ['https://www.example.test/missing'] },
    assetDiscovery: { discoveredReferences: 3, missingReferences: [] },
    duplicateAudit: { found: 0, collected: { pages: [], assets: [], queue: 0 }, remaining: [] },
    stylesheets: [
      { href: 'https://www.example.test/site.css', key: 'abc123', text: 'body{margin:0}\n@media (max-width:600px){h1{font-size:2rem}}' },
      { href: null, key: 'def456', text: '.hero::before{content:"\u2605";color:var(--accent)}' }
    ],
    deterministic: { schemaNote: 'site-level namespace' }
  };
}

module.exports = { syntheticCapture, PNG_1PX, JPEG_BYTES, PDF_BYTES, SVG_DATA_URL };
