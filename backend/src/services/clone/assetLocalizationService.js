const { createHash } = require('node:crypto');
const path = require('node:path').posix;

const MIME_TYPES = {
  'image/png': { extension: 'png', signature: (body) => body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { extension: 'jpg', signature: (body) => body[0] === 0xff && body[1] === 0xd8 },
  'image/webp': { extension: 'webp', signature: (body) => body.subarray(0, 4).toString('ascii') === 'RIFF' && body.subarray(8, 12).toString('ascii') === 'WEBP' },
  'image/gif': { extension: 'gif', signature: (body) => /^GIF8[79]a$/.test(body.subarray(0, 6).toString('ascii')) },
  'image/avif': { extension: 'avif', signature: (body) => body.subarray(4, 12).toString('ascii').includes('ftyp') },
  'image/svg+xml': { extension: 'svg', signature: (body) => /<svg(?:\s|>)/i.test(body.toString('utf8', 0, Math.min(body.length, 2048))) },
  'image/x-icon': { extension: 'ico', signature: (body) => body.length > 4 && body[0] === 0 && body[1] === 0 && body[2] === 1 && body[3] === 0 },
  'image/vnd.microsoft.icon': { extension: 'ico', signature: (body) => body.length > 4 && body[0] === 0 && body[1] === 0 && body[2] === 1 && body[3] === 0 },
  'font/woff2': { extension: 'woff2', signature: (body) => body.subarray(0, 4).toString('ascii') === 'wOF2' },
  'font/woff': { extension: 'woff', signature: (body) => body.subarray(0, 4).toString('ascii') === 'wOFF' },
  'application/font-woff': { extension: 'woff', signature: (body) => body.subarray(0, 4).toString('ascii') === 'wOFF' },
  'font/ttf': { extension: 'ttf', signature: (body) => body.subarray(0, 4).equals(Buffer.from([0x00, 0x01, 0x00, 0x00])) || body.subarray(0, 4).toString('ascii') === 'true' },
  'application/x-font-ttf': { extension: 'ttf', signature: (body) => body.subarray(0, 4).equals(Buffer.from([0x00, 0x01, 0x00, 0x00])) || body.subarray(0, 4).toString('ascii') === 'true' },
  'font/otf': { extension: 'otf', signature: (body) => body.subarray(0, 4).toString('ascii') === 'OTTO' },
  // Moving media of the source page: background / hero videos and Lottie animations (a Lottie file is JSON with layers and a frame rate).
  'video/mp4': { extension: 'mp4', signature: (body) => body.length > 12 && body.subarray(4, 12).toString('ascii').includes('ftyp') },
  'video/webm': { extension: 'webm', signature: (body) => body.length > 4 && body[0] === 0x1a && body[1] === 0x45 && body[2] === 0xdf && body[3] === 0xa3 },
  'application/json': { extension: 'json', signature: (body) => { const head = body.toString('utf8', 0, Math.min(body.length, 8192)); return /^\s*\{/.test(head) && /"layers"\s*:/.test(body.toString('utf8')) && /"(?:fr|ip|op|assets)"\s*:/.test(head); } }
};

function decodeDataUrl(value, mimeType) {
  const match = String(value || '').match(/^data:([^;,]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match || match[1].toLowerCase() !== mimeType) return null;
  return Buffer.from(match[2].replace(/\s/g, ''), 'base64');
}

function slug(value) {
  return decodeURIComponent(value || '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 48) || 'asset';
}

function assetCategory(asset) {
  if (/^video\//.test(asset.mimeType || '')) return 'media';
  if (asset.mimeType === 'application/json') return 'animations';
  if (/^(?:font|application\/(?:font-woff|x-font-ttf))/.test(asset.mimeType || '')) return 'fonts';
  const description = `${asset.url || ''} ${asset.alt || ''}`.toLowerCase();
  if (/favicon/.test(description)) return 'icons';
  if (/logo|brand|wordmark/.test(description)) return 'logos';
  if (/icon|sprite/.test(description) || asset.mimeType === 'image/svg+xml') return 'icons';
  if (/background|\bbg\b|hero|banner/.test(description)) return 'images/backgrounds';
  return 'images';
}

function sourcePathReferences(urls = []) {
  const references = [];
  for (const value of urls) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      references.push(`${url.pathname}${url.search}`);
      if (url.search) references.push(url.pathname);
    } catch { /* Data URLs do not have source-relative aliases. */ }
  }
  return [...new Set(references)];
}

function assetReferenceAliases(asset) {
  const aliases = [...(asset.sourcePaths || sourcePathReferences(asset.sourceUrls))];
  for (const sourcePath of asset.sourcePaths || []) {
    const basename = path.basename(sourcePath.split('?')[0]);
    if (basename) aliases.push(`/assets/${basename}`);
  }
  return [...new Set(aliases)];
}

function prepareLocalizedAssets(assets = []) {
  const byHash = new Map();
  for (const asset of assets) {
    const type = MIME_TYPES[asset.mimeType];
    if (!type) continue;
    const body = asset.bodyBase64 ? Buffer.from(asset.bodyBase64, 'base64') : decodeDataUrl(asset.dataUrl, asset.mimeType);
    if (!body?.length || !type.signature(body)) continue;
    const hash = createHash('sha256').update(body).digest('hex');
    const existing = byHash.get(hash);
    if (existing) {
      existing.sourceUrls = [...new Set([...existing.sourceUrls, ...(asset.sourceUrls || []), asset.url].filter(Boolean))];
      existing.sourcePaths = sourcePathReferences(existing.sourceUrls);
      existing.pages = [...new Set([...(existing.pages || []), ...(asset.pages || [])])];
      existing.associations = [...(existing.associations || []), ...(asset.associations || [])].slice(0, 100);
      continue;
    }
    let basename = 'asset';
    try { basename = path.basename(new URL(asset.url).pathname); } catch { /* Data URLs use a generic name. */ }
    const localPath = `public/assets/${assetCategory(asset)}/${slug(basename)}-${hash.slice(0, 10)}.${type.extension}`;
    byHash.set(hash, {
      ...asset,
      hash,
      sourceUrls: [...new Set(asset.sourceUrls || [asset.url])],
      sourcePaths: sourcePathReferences(asset.sourceUrls || [asset.url]),
      localPath,
      publicPath: `/${localPath.slice('public/'.length)}`,
      content: body.toString('base64'),
      encoding: 'base64'
    });
  }
  return [...byHash.values()].map((asset, index) => ({ ...asset, token: `__VEAVE_CLONE_ASSET_${index}__` }));
}

// A reference counts only as a WHOLE path or URL: "/logo.png" must not match inside "/brand/logo.png" or "/logo.png.bak",
// otherwise one asset's alias rewrites a different asset's reference and the images get swapped.
const PATH_CHAR = /[A-Za-z0-9_\-.%]/;
function replaceWholeReference(text, needle, replacement) {
  if (!needle || !text.includes(needle)) return text;
  let result = '';
  let from = 0;
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, from)) {
    const before = index === 0 ? '' : text[index - 1];
    const after = text[index + needle.length] || '';
    const startsLikeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(needle);
    const leftOk = startsLikeUrl ? !PATH_CHAR.test(before) : (!before || (!PATH_CHAR.test(before) && before !== '/'));
    const rightOk = !after || !PATH_CHAR.test(after);
    result += text.slice(from, index) + (leftOk && rightOk ? replacement : needle);
    from = index + needle.length;
  }
  return result + text.slice(from);
}

function replaceAssetReferences(content, assets) {
  let result = String(content || '');
  const pathOwners = new Map();
  for (const asset of assets) {
    for (const sourcePath of assetReferenceAliases(asset)) {
      if (!pathOwners.has(sourcePath)) pathOwners.set(sourcePath, new Set());
      pathOwners.get(sourcePath).add(asset.publicPath);
    }
  }
  for (const asset of assets) result = result.split(asset.token).join(asset.publicPath);
  // Longest reference first, so a full URL is replaced before any shorter path inside it can be.
  const references = [];
  for (const asset of assets) {
    for (const sourceUrl of asset.sourceUrls) references.push([sourceUrl, asset.publicPath]);
    for (const sourcePath of assetReferenceAliases(asset)) {
      if (pathOwners.get(sourcePath)?.size === 1) references.push([sourcePath, asset.publicPath]);
    }
  }
  references.sort((a, b) => b[0].length - a[0].length);
  for (const [needle, publicPath] of references) result = replaceWholeReference(result, needle, publicPath);
  return result;
}

function buildAssetPlacementQueue(assets = [], pages = []) {
  const pageOrder = new Map(pages.map((page, index) => [page.path, index]));
  const queue = [];
  for (const asset of assets) {
    const associations = asset.associations?.length
      ? asset.associations
      : (asset.pages?.length
        ? asset.pages.map((page) => ({ page, section: null, selector: null, source: 'page-resource', rect: null, style: null }))
        : [{ page: null, section: null, selector: null, source: 'shared-resource', rect: null, style: null }]);
    for (const association of associations) {
      queue.push({
        id: `${asset.token}:${queue.length}`,
        order: 0,
        status: 'pending',
        token: asset.token,
        publicPath: asset.publicPath,
        sourceUrls: asset.sourceUrls,
        sourcePaths: asset.sourcePaths || sourcePathReferences(asset.sourceUrls),
        mimeType: asset.mimeType,
        alt: association.alt || asset.alt || '',
        width: asset.width || null,
        height: asset.height || null,
        page: association.page || asset.pages?.[0] || null,
        section: association.section || null,
        element: association.element || null,
        selector: association.selector || null,
        source: association.source || null,
        rect: association.rect || null,
        style: association.style || null
      });
    }
  }
  queue.sort((a, b) => {
    const pageDifference = (pageOrder.get(a.page) ?? Number.MAX_SAFE_INTEGER) - (pageOrder.get(b.page) ?? Number.MAX_SAFE_INTEGER);
    if (pageDifference) return pageDifference;
    const yDifference = (a.rect?.documentY ?? Number.MAX_SAFE_INTEGER) - (b.rect?.documentY ?? Number.MAX_SAFE_INTEGER);
    if (yDifference) return yDifference;
    return String(a.selector || a.publicPath).localeCompare(String(b.selector || b.publicPath));
  });
  return queue.map((item, index) => ({ ...item, order: index }));
}

function materializeLocalizedAssets(files = [], assets = [], placementQueue = []) {
  if (!assets.length) return files;
  const sourceFiles = files.map((file) => file.encoding === 'base64'
    ? file
    : { ...file, content: replaceAssetReferences(file.content, assets) });
  // The manifest says which file is which and where it is used. Lists are capped: it used to repeat every URL, alias and
  // association of every asset, which for a large site was several megabytes of JSON.
  const manifestLib = require('./assetManifest');
  const mappings = assets.map((asset) => ({
    id: manifestLib.assetIdFor(asset),
    role: manifestLib.classifyAssetRole(asset),
    shared: manifestLib.isSharedAsset(asset),
    referenceUrls: (asset.sourceUrls || []).slice(0, 5),
    referencePaths: (asset.sourcePaths || sourcePathReferences(asset.sourceUrls)).slice(0, 5),
    referenceAliases: assetReferenceAliases(asset).slice(0, 8),
    localFile: asset.localPath,
    publicPath: asset.publicPath,
    mimeType: asset.mimeType,
    width: asset.width || null,
    height: asset.height || null,
    pages: (asset.pages || []).slice(0, 20),
    associations: (asset.associations || []).slice(0, 3).map(({ page, section, selector, source }) => ({ page, section: section?.heading || section?.tag || null, selector, source })),
    usedBy: sourceFiles.filter((file) => file.encoding !== 'base64' && String(file.content).includes(asset.publicPath)).map((file) => file.path)
  }));
  const binaryFiles = assets.map((asset) => ({
    path: asset.localPath,
    content: asset.content,
    encoding: 'base64',
    language: 'binary'
  }));
  const manifest = {
    path: 'src/assets/asset-map.json',
    content: JSON.stringify({
      generatedAt: new Date().toISOString(),
      assets: mappings,
      unavailable: placementQueue.filter((item) => item.status === 'unavailable').slice(0, 100).map(({ sourceUrls, page, selector, alt }) => ({ originalUrl: (sourceUrls || [])[0] || null, page, selector, alt: alt || '' })),
      placementQueue: placementQueue.map((item) => {
        const usedBy = sourceFiles
          .filter((file) => item.publicPath && file.encoding !== 'base64' && String(file.content).includes(item.publicPath))
          .map((file) => file.path);
        return { id: item.id, order: item.order, page: item.page, publicPath: item.publicPath || null, alt: item.alt || '', status: item.status === 'unavailable' ? 'unavailable' : (usedBy.length ? 'applied' : 'pending'), usedBy };
      })
    }, null, 2),
    language: 'json'
  };
  const replacedPaths = new Set([...binaryFiles, manifest].map((file) => file.path));
  return [...sourceFiles.filter((file) => !replacedPaths.has(file.path)), ...binaryFiles, manifest];
}

function localizeGeneratedRemoteImages(files = [], assets = [], pagePath = '/') {
  const pageAssets = assets.filter((asset) => asset.publicPath && /^image\//i.test(asset.mimeType || '') && asset.pages?.includes(pagePath));
  const imageAssets = pageAssets.length
    ? pageAssets
    : assets.filter((asset) => asset.publicPath && /^image\//i.test(asset.mimeType || ''));
  if (!imageAssets.length) return files;

  const localPathFor = (remoteUrl) => {
    const captured = assets.find((asset) => asset.publicPath && (asset.url === remoteUrl || asset.sourceUrls?.includes(remoteUrl)));
    if (captured) return captured.publicPath;
    return remoteUrl;
  };

  return files.map((file) => {
    if (file.encoding === 'base64') return file;
    let content = String(file.content || '');
    content = content.replace(/(\b(?:src|poster)\s*=\s*["'])(https?:\/\/[^"']+)(["'])/gi, (_, before, url, after) => `${before}${localPathFor(url)}${after}`);
    content = content.replace(/(\b(?:src|poster)\s*=\s*\{\s*["'])(https?:\/\/[^"']+)(["']\s*\})/gi, (_, before, url, after) => `${before}${localPathFor(url)}${after}`);
    content = content.replace(/(\b(?:src|image|imageUrl|thumbnail|backgroundImage)\s*:\s*["'])(https?:\/\/[^"']+)(["'])/gi, (_, before, url, after) => `${before}${localPathFor(url)}${after}`);
    content = content.replace(/(url\(\s*["']?)(https?:\/\/[^"')\s]+)(["']?\s*\))/gi, (_, before, url, after) => `${before}${localPathFor(url)}${after}`);
    return { ...file, content };
  });
}

function removeRemoteStylesheetImports(files = []) {
  return files.map((file) => {
    if (file.encoding === 'base64' || !/\.(?:css|scss|sass|less)$/i.test(file.path || '')) return file;
    const content = String(file.content || '')
      .replace(/@import\s+(?:url\(\s*)?(["'])https?:\/\/.*?\1\s*\)?\s*;/gi, '')
      .replace(/@import\s+url\(\s*https?:\/\/[^)\s]+\s*\)\s*;/gi, '')
      .replace(/@import\s+(?:url\(\s*(?:(['"])\s*\1|)\s*\)|(['"])\s*\2)\s*;?/gi, '');
    return content === file.content ? file : { ...file, content };
  });
}

function repairMissingLocalImageReferences(files = [], assets = [], pagePath = '/', report = null) {
  const availablePaths = new Set(files
    .filter((file) => file.encoding === 'base64' && file.path?.startsWith('public/'))
    .map((file) => `/${file.path.slice('public/'.length)}`));
  const { neutralPlaceholder } = require('./assetManifest');
  let currentFile = '';
  const validPathFor = (localPath) => {
    if (availablePaths.has(localPath)) return localPath;
    // Never keep an invented path and never swap in another image: use a neutral blank so the layout keeps its place,
    // and report the missing asset.
    if (report) report.push({ file: currentFile, reference: localPath, page: pagePath, reason: 'the referenced asset was not captured' });
    return neutralPlaceholder(0, 0);
  };

  return files.map((file) => {
    if (file.encoding === 'base64' || file.path === 'src/assets/asset-map.json') return file;
    currentFile = file.path;
    let content = String(file.content || '');
    content = content.replace(/(\b(?:src|poster)\s*=\s*["'])(\/assets\/[^"']+)(["'])/gi, (_, before, localPath, after) => `${before}${validPathFor(localPath)}${after}`);
    content = content.replace(/(\b(?:src|poster)\s*=\s*\{\s*["'])(\/assets\/[^"']+)(["']\s*\})/gi, (_, before, localPath, after) => `${before}${validPathFor(localPath)}${after}`);
    content = content.replace(/(\b(?:src|image|imageUrl|thumbnail|backgroundImage)\s*:\s*["'])(\/assets\/[^"']+)(["'])/gi, (_, before, localPath, after) => `${before}${validPathFor(localPath)}${after}`);
    content = content.replace(/(url\(\s*["']?)(\/assets\/[^"')\s]+)(["']?\s*\))/gi, (_, before, localPath, after) => `${before}${validPathFor(localPath)}${after}`);
    // A link to a document that was not downloaded (budget, size, invented name) must not point at a missing file.
    const linkTarget = (localPath) => (availablePaths.has(localPath) ? localPath : '#');
    content = content.replace(/(\bhref\s*=\s*["'])(\/assets\/[^"'#?]+)([^"']*["'])/gi, (_, before, localPath, after) => `${before}${linkTarget(localPath)}${availablePaths.has(localPath) ? after : after.replace(/^[^"']*/, '')}`);
    content = content.replace(/(\bhref\s*=\s*\{\s*["'])(\/assets\/[^"'#?]+)([^"']*["']\s*\})/gi, (_, before, localPath, after) => `${before}${linkTarget(localPath)}${availablePaths.has(localPath) ? after : after.replace(/^[^"']*/, '')}`);
    content = content.replace(/(\b(?:href|url|link|file|pdf|document)\s*:\s*["'])(\/assets\/[^"'#?]+)([^"']*["'])/gi, (_, before, localPath, after) => `${before}${linkTarget(localPath)}${availablePaths.has(localPath) ? after : after.replace(/^[^"']*/, '')}`);
    return { ...file, content };
  });
}

function unresolvedAssetTokens(files = []) {
  return files
    .filter((file) => file.encoding !== 'base64' && file.path !== 'src/assets/asset-map.json' && /__VEAVE_CLONE_ASSET_\d+__/.test(String(file.content || '')))
    .map((file) => file.path);
}

function validateLocalizedAssetReferences(files = []) {
  const available = new Set(files
    .filter((file) => file.path?.startsWith('public/assets/'))
    .map((file) => `/${file.path.slice('public/'.length)}`));
  const missing = [];
  const remote = [];
  for (const file of files) {
    if (file.encoding === 'base64' || file.path === 'src/assets/asset-map.json') continue;
    // Components that embed captured HTML keep it in a JSON-escaped string literal (src=\"https://...\"). Unescape first so
    // those references are checked like any other and a trailing backslash is not mistaken for part of a path.
    const content = String(file.content || '').replace(/\\(["'\/])/g, '$1');
    for (const match of content.matchAll(/\/assets\/[^\s"'`)},;]+/g)) {
      const publicPath = match[0].split(/[?#]/)[0];
      if (!available.has(publicPath)) missing.push({ file: file.path, reference: publicPath });
    }
    const patterns = [
      /\b(?:src|poster)\s*=\s*["'](https?:\/\/[^"']+)["']/gi,
      /\b(?:src|poster)\s*=\s*\{\s*["'](https?:\/\/[^"']+)["']\s*\}/gi,
      /url\(\s*["']?(https?:\/\/[^"')\s]+)["']?\s*\)/gi
    ];
    for (const pattern of patterns) {
      for (const match of content.matchAll(pattern)) remote.push({ file: file.path, reference: match[1] });
    }
  }
  const unique = (items) => [...new Map(items.map((item) => [`${item.file}\u0000${item.reference}`, item])).values()];
  return { missing: unique(missing), remote: unique(remote) };
}

function localizeInternalRouteLinks(files = [], capture = {}) {
  const replacements = new Map();
  for (const page of capture.pages || []) {
    if (page.captureStatus !== 'captured' || !page.url || !page.path) continue;
    replacements.set(page.url, page.path);
    try {
      const parsed = new URL(page.url);
      replacements.set(`${parsed.origin}${parsed.pathname}${parsed.search}`, page.path);
      if (parsed.pathname !== '/') replacements.set(`${parsed.origin}${parsed.pathname}/${parsed.search}`, page.path);
    } catch { /* Capture URLs are validated before this stage. */ }
  }
  const ordered = [...replacements.entries()].sort((a, b) => b[0].length - a[0].length);
  return files.map((file) => {
    if (file.encoding === 'base64' || file.path === 'src/assets/asset-map.json') return file;
    let content = String(file.content || '');
    for (const [remoteUrl, localPath] of ordered) content = content.split(remoteUrl).join(localPath);
    return { ...file, content };
  });
}

/**
 * After pages are added to an existing clone: menu and footer links that were left as placeholders ("/", "#" or empty) because
 * their page did not exist yet are pointed at the new page whose name matches the link text, and the new pages are listed in
 * src/data/routes.js. Only placeholder links are touched; a link that already goes somewhere is never changed.
 * `pages` are captured pages ({ path, title }). Returns { files, wired: [{ label, path }], listed: [paths] }.
 */
function wireNavigationLinks(files = [], pages = []) {
  const slug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const targets = [];
  for (const page of pages) {
    if (!page?.path || page.path === '/') continue;
    const keys = new Set([slug(page.path.split('/').filter(Boolean).pop())]);
    const titleTail = slug(String(page.title || '').split(/\s*[\u2014\u2013|]\s*/).pop());
    if (titleTail.length > 2) keys.add(titleTail);
    keys.delete('');
    targets.push({ path: page.path, keys: [...keys], pathSlug: slug(page.path) });
  }
  // A placeholder link takes any unambiguous match. A link that already points at ANOTHER page of the site is only moved when the
  // link text is exactly the new page's name (a "Conferences" entry that was sent to the Research page).
  const resolve = (label, current) => {
    const wanted = slug(label);
    if (wanted.length < 3) return null;
    const placeholder = ['', '/', '#'].includes(String(current).trim());
    const exact = targets.filter((target) => target.keys.includes(wanted));
    if (exact.length === 1) {
      if (placeholder) return exact[0].path;
      return /^\/[^/]/.test(String(current).trim()) && slug(current) !== exact[0].pathSlug ? exact[0].path : null;
    }
    if (exact.length > 1 || !placeholder || wanted.length < 6) return null;
    const loose = targets.filter((target) => target.pathSlug.includes(wanted));
    return loose.length === 1 ? loose[0].path : null;
  };
  const wired = [];
  const note = (label, target) => { wired.push({ label: label.trim(), path: target }); return target; };
  let next = files.map((file) => {
    if (file.encoding === 'base64' || (file.blob && !file.content) || !/^src\/.+\.(jsx?|tsx?)$/.test(file.path) || file.path === 'src/data/routes.js') return file;
    let content = String(file.content || '');
    const original = content;
    // ['Label', '/']
    content = content.replace(/(\[\s*)(['"`])([^'"`\n]{1,60})\2(\s*,\s*)(['"`])([^'"`\n]*)\5(\s*[\],])/g, (match, open, q, label, comma, q2, value, close) => {
      const target = resolve(label, value);
      return target ? `${open}${q}${label}${q}${comma}${q2}${note(label, target)}${q2}${close}` : match;
    });
    // { label: 'Label', href: '/' } in any property order
    content = content.replace(/\{[^{}]*\}/g, (block) => {
      const labelMatch = block.match(/\b(?:label|name|title|text)\s*:\s*(['"`])([^'"`\n]{1,60})\1/);
      if (!labelMatch) return block;
      return block.replace(/(\b(?:href|to|path|url|link)\s*:\s*)(['"`])([^'"`\n]*)\2/, (match, key, q, value) => {
        const target = resolve(labelMatch[2], value);
        return target ? `${key}${q}${note(labelMatch[2], target)}${q}` : match;
      });
    });
    // <Link to="/">Label</Link> and <a href="#">Label</a>
    content = content.replace(/(<(?:Link|NavLink|a)\b[^>]*?\b(?:to|href)=)(['"])([^'"]*)\2([^>]*>)\s*([^<{}\n]{1,60}?)\s*</g, (match, head, q, value, tail, label) => {
      const target = resolve(label, value);
      return target ? `${head}${q}${note(label, target)}${q}${tail}${label}<` : match;
    });
    return content === original ? file : { ...file, content };
  });
  const listed = [];
  next = next.map((file) => {
    if (file.path !== 'src/data/routes.js' || (file.blob && !file.content)) return file;
    const content = String(file.content || '');
    const close = content.lastIndexOf('];');
    if (!/export\s+const\s+routes\s*=\s*\[/.test(content) || close < 0) return file;
    const missing = pages.filter((page) => page?.path && page.path !== '/' && !content.includes(`'${page.path}'`) && !content.includes(`"${page.path}"`));
    if (!missing.length) return file;
    const rows = missing.map((page) => {
      const label = String(page.title || '').split(/\s*[\u2014\u2013|]\s*/).pop().trim() || page.path;
      listed.push(page.path);
      return `  { path: ${JSON.stringify(page.path)}, title: ${JSON.stringify(page.title || label)}, label: ${JSON.stringify(label)}, pageType: ${JSON.stringify(page.pageType || 'other')} },\n`;
    }).join('');
    return { ...file, content: `${content.slice(0, close)}${rows}${content.slice(close)}` };
  });
  return { files: next, wired, listed };
}

module.exports = { wireNavigationLinks, MIME_TYPES, prepareLocalizedAssets, materializeLocalizedAssets, replaceAssetReferences, buildAssetPlacementQueue, localizeGeneratedRemoteImages, removeRemoteStylesheetImports, repairMissingLocalImageReferences, unresolvedAssetTokens, validateLocalizedAssetReferences, localizeInternalRouteLinks };
