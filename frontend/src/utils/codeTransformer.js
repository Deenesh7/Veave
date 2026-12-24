export function repairAndSanitizeReactCode(code) {
  if (!code) return '';
  let str = String(code);

  // 1. Strip TypeScript interfaces: interface Foo { ... }
  // Only real declarations: at the start of a line, with the body brace right after the name (or `extends ...`).
  // An unanchored match deleted everything from the word "interface" inside JSX text (e.g. "a modern interface
  // carefully designed...") up to the next closing brace, truncating the component.
  str = str.replace(/^[ \t]*(?:export\s+)?(?:declare\s+)?interface\s+\w+(?:<[^>\n{]*>)?(?:\s+extends\s+[^{\n]+)?\s*\{[\s\S]*?\n[ \t]*\}[ \t]*/gm, '');

  // 2. Strip TypeScript types: type Foo = ...;  (same rule: a declaration starts a line and `=` follows the name)
  str = str.replace(/^[ \t]*(?:export\s+)?(?:declare\s+)?type\s+\w+(?:<[^>\n=]*>)?\s*=\s*[^;]+;/gm, '');

  // 3. Strip const NAME: Type[] =
  str = str.replace(/:\s*[A-Z]\w*(?:\[\])?\s*=/g, ' =');

  // 4. Strip generic arguments in hooks: useState<...>
  str = str.replace(/useState<[^>]+>\(/g, 'useState(');
  str = str.replace(/useRef<[^>]+>\(/g, 'useRef(');
  str = str.replace(/useCallback<[^>]+>\(/g, 'useCallback(');
  str = str.replace(/useMemo<[^>]+>\(/g, 'useMemo(');

  // (Removed Rule 5 as it breaks JS objects. Babel typescript preset handles types natively.)

  // 6. Fix className={px-4 py-2 ... ${...}} without backticks
  str = str.replace(/className=\{([a-zA-Z0-9_\-\[\]\/\#\:\.]+(?:\s+[a-zA-Z0-9_\-\[\]\/\#\:\.]+)*\s*\$\{[\s\S]*?\})\}/g, 'className={`$1`}');

  // 7. Fix function calls with unquoted template literal: triggerToast(Viewing ${...})
  str = str.replace(/([a-zA-Z0-9_]+)\(\s*([A-Za-z][^'"`\(\)]*\$\{[^}]+\}[^'"`\(\)]*)\)/g, '$1(`$2`)');

  // 8. Fix empty ternary expressions {isAudioMuted ? : } or {cond ? : }
  str = str.replace(/\{\s*isAudioMuted\s*\?\s*:\s*\}/g, '{isAudioMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}');
  // Only an empty ternary consequent (`cond ? : alt`); never touch regex groups like (?:...) or optional TS props.
  str = str.replace(/(?<=\s)\?\s+:(?=\s)/g, '? null :');

  // 9. Fix stray "avatar" line in JSX
  str = str.replace(/^[ \t]*"avatar"[ \t]*$/gm, '{/* avatar */}');

  // 10. Strictly sanitize and eliminate any purple / violet / fuchsia / lavender classes and hex codes
  str = str.replace(/\b(text|bg|border|ring|fill|stroke|from|to|via)-purple-(\d+)\b/g, '$1-blue-$2');
  str = str.replace(/\b(text|bg|border|ring|fill|stroke|from|to|via)-violet-(\d+)\b/g, '$1-indigo-$2');
  str = str.replace(/\b(text|bg|border|ring|fill|stroke|from|to|via)-fuchsia-(\d+)\b/g, '$1-sky-$2');
  str = str.replace(/#(?:7C3AED|8B5CF6|A855F7|C084FC|E9D5FF|A78BFA)\b/gi, '#18181B');

  return str;
}

function extractCodeFromJsonOrTruncated(str) {
  if (!str) return '';
  const match = str.match(/"(?:src\/)?App\.jsx"\s*:\s*"/);
  if (!match) return null;
  const startIndex = match.index + match[0].length;
  let inner = str.slice(startIndex);

  const closingMatch = inner.match(/(?<!\\)"\s*(?:,|\})/);
  if (closingMatch) {
    inner = inner.slice(0, closingMatch.index);
  } else {
    if (inner.endsWith('\\')) inner = inner.slice(0, -1);
    if (inner.endsWith('"')) inner = inner.slice(0, -1);
  }

  for (let i = 0; i <= 20; i++) {
    try {
      const candidate = '"' + inner.slice(0, inner.length - i) + '"';
      return JSON.parse(candidate);
    } catch (e) {}
  }

  return inner
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

export function cleanSourceCode(content) {
  if (!content) return '';
  let str = String(content).trim();
  if ((str.startsWith('{') && str.endsWith('}')) || (str.startsWith('```json') && str.endsWith('```'))) {
    try {
      const cleanJson = str.replace(/```json/gi, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson);
      if (parsed['src/App.jsx'] && typeof parsed['src/App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['src/App.jsx'].trim());
      if (parsed['App.jsx'] && typeof parsed['App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['App.jsx'].trim());
      if (parsed.code && typeof parsed.code === 'string') return repairAndSanitizeReactCode(parsed.code.trim());
      if (parsed.react && typeof parsed.react === 'string') return repairAndSanitizeReactCode(parsed.react.trim());
      if (parsed.component && typeof parsed.component === 'string') return repairAndSanitizeReactCode(parsed.component.trim());
      if (parsed.app && typeof parsed.app === 'string') return repairAndSanitizeReactCode(parsed.app.trim());
    } catch (e) {}
  }
  str = str.replace(/^```(?:jsx|tsx|javascript|typescript|react)?\s*\n?/i, '')
           .replace(/\n?```\s*$/i, '')
           .trim();
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed['src/App.jsx'] && typeof parsed['src/App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['src/App.jsx'].trim());
      if (parsed['App.jsx'] && typeof parsed['App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['App.jsx'].trim());
      if (parsed.code && typeof parsed.code === 'string') return repairAndSanitizeReactCode(parsed.code.trim());
      if (parsed.react && typeof parsed.react === 'string') return repairAndSanitizeReactCode(parsed.react.trim());
      if (parsed.component && typeof parsed.component === 'string') return repairAndSanitizeReactCode(parsed.component.trim());
      if (parsed.app && typeof parsed.app === 'string') return repairAndSanitizeReactCode(parsed.app.trim());
    } catch (e) {}
  }
  if (str.startsWith('{') && (str.includes('"src/App.jsx"') || str.includes('"App.jsx"'))) {
    try {
      const parsed = JSON.parse(str);
      if (parsed['src/App.jsx']) return repairAndSanitizeReactCode(parsed['src/App.jsx'].trim());
      if (parsed['App.jsx']) return repairAndSanitizeReactCode(parsed['App.jsx'].trim());
    } catch (e) {}
    const extracted = extractCodeFromJsonOrTruncated(str);
    if (extracted) return repairAndSanitizeReactCode(extracted.trim());
  }
  return repairAndSanitizeReactCode(str);
}

const PREVIEW_ASSET_MIME_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon',
  // A video the owner uploaded plays behind a section: its path is redirected to the asset server like a picture's.
  mp4: 'video/mp4', webm: 'video/webm'
};
// A video is not embedded into a document (as base64 it would make the page several times its size): it is only reachable by URL.
const MAX_EMBEDDED_VIDEO_BASE64 = 1.5 * 1024 * 1024;
const isVideoMime = (mimeType) => /^video\//.test(mimeType || '');

// A text SVG under public/ (templates ship their pictures this way) is an image asset like any other: its bytes are its UTF-8 text.
function previewAssetBase64(file) {
  if (file?.encoding === 'base64') return file.content || '';
  if (typeof file?.content !== 'string' || !file.content || !/\.svg$/i.test(file.path || '')) return null;
  return typeof Buffer !== 'undefined' ? Buffer.from(file.content, 'utf8').toString('base64') : btoa(unescape(encodeURIComponent(file.content)));
}

export function inlinePreviewAssets(files = []) {
  const replacements = [];
  for (const file of files) {
    if (!file.path?.startsWith('public/')) continue;
    const base64 = previewAssetBase64(file);
    if (base64 === null) continue;
    const extension = file.path.split('.').pop()?.toLowerCase();
    const mimeType = PREVIEW_ASSET_MIME_TYPES[extension];
    if (!mimeType || !base64) continue;
    if (isVideoMime(mimeType) && base64.length > MAX_EMBEDDED_VIDEO_BASE64) continue;
    const publicPath = `/${file.path.slice('public/'.length)}`;
    const dataUrl = `data:${mimeType};base64,${base64}`;
    replacements.push([publicPath, dataUrl], [file.path, dataUrl]);
  }
  if (!replacements.length) return files;
  replacements.sort((a, b) => b[0].length - a[0].length);
  return files.map((file) => {
    if (file?.encoding === 'base64') return file;
    let content = String(file?.content || '');
    for (const [assetPath, dataUrl] of replacements) content = content.split(assetPath).join(dataUrl);
    return { ...file, content };
  });
}

// `includeAll` (used when assets are served by URL, not embedded): every public picture/font is known to the shim, whether or not a
// source file spells its path out. Pictures that are only named in JSON data (a cloned site's scraped content, an asset map) or built
// from pieces at run time were otherwise left unresolved, so they broke in the stored preview while the browser-compiled one showed them.
function collectReferencedPreviewAssets(files = [], { allowEmptyContent = false, includeAll = false } = {}) {
  const assets = [];
  const textFiles = files.filter((file) => file && file.encoding !== 'base64' && /\.(?:jsx?|tsx?|css|html)$/i.test(file.path || ''));
  const corpus = textFiles.map((file) => String(file.content || '')).join('\n');
  for (const file of files) {
    if (!file?.path?.startsWith('public/')) continue;
    const base64 = previewAssetBase64(file);
    if (base64 === null) continue;
    if (!base64 && !allowEmptyContent) continue;
    const mimeType = PREVIEW_ASSET_MIME_TYPES[file.path.split('.').pop()?.toLowerCase()];
    if (!mimeType) continue;
    if (isVideoMime(mimeType) && !includeAll && base64.length > MAX_EMBEDDED_VIDEO_BASE64) continue;
    const publicPath = `/${file.path.slice('public/'.length)}`;
    if (!includeAll && !corpus.includes(publicPath)) continue;
    assets.push({ publicPath, mimeType, base64 });
  }
  return assets;
}

function replacePreviewAssetPaths(content, assets, assetBase = '') {
  let result = content;
  for (const asset of assets) {
    if (!result.includes(asset.publicPath)) continue;
    // External mode points at the asset server; inline mode embeds the bytes as a data URL.
    const replacement = assetBase ? `${assetBase}${asset.publicPath}` : `data:${asset.mimeType};base64,${asset.base64}`;
    result = result.split(asset.publicPath).join(replacement);
  }
  return result;
}

// External mode: asset bytes are NOT embedded. The shim only knows which public paths exist and rewrites
// references to `${assetBase}${path}`, so the document stays small and the browser caches the files.
function buildExternalAssetShim(assets, assetBase) {
  if (!assets.length) return '';
  const paths = JSON.stringify(Object.fromEntries(assets.map((asset) => [asset.publicPath, 1]))).replace(/</g, '\\u003c');
  const base = JSON.stringify(assetBase).replace(/</g, '\\u003c');
  return `<script>
    (function() {
      var known = ${paths};
      var base = ${base};
      function resolve(value) {
        if (typeof value !== 'string' || !value) return value;
        var key = value.split('?')[0].split('#')[0];
        if (key.charAt(0) !== '/') key = '/' + key;
        return known[key] ? base + key : value;
      }
      function fixSrcset(value) {
        return String(value).split(',').map(function(part) {
          var bits = part.trim().split(/\\s+/); bits[0] = resolve(bits[0]); return bits.join(' ');
        }).join(', ');
      }
      function fixStyle(value) {
        return String(value).replace(/url\\((['"]?)([^)'"]+)\\1\\)/g, function(_, q, u) { return 'url(' + q + resolve(u) + q + ')'; });
      }
      var nativeSetAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function(name, value) {
        var lower = String(name).toLowerCase();
        if (lower === 'src' || lower === 'poster') value = resolve(value);
        else if (lower === 'srcset') value = fixSrcset(value);
        else if (lower === 'style') value = fixStyle(value);
        return nativeSetAttribute.call(this, name, value);
      };
      function fixElement(el) {
        if (!el || el.nodeType !== 1) return;
        ['src', 'poster'].forEach(function(attr) {
          var v = el.getAttribute(attr); var r = resolve(v);
          if (v && r !== v) nativeSetAttribute.call(el, attr, r);
        });
        var srcset = el.getAttribute('srcset');
        if (srcset) { var fixedSet = fixSrcset(srcset); if (fixedSet !== srcset) nativeSetAttribute.call(el, 'srcset', fixedSet); }
        var style = el.getAttribute('style');
        if (style && style.indexOf('url(') !== -1) nativeSetAttribute.call(el, 'style', fixStyle(style));
      }
      function scan(root) {
        fixElement(root);
        if (root.querySelectorAll) root.querySelectorAll('[src],[srcset],[poster],[style]').forEach(fixElement);
      }
      new MutationObserver(function(records) {
        records.forEach(function(r) {
          if (r.type === 'attributes') fixElement(r.target);
          else r.addedNodes.forEach(scan);
        });
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'srcset', 'poster', 'style'] });
    })();
  <\/script>`;
}

function buildPreviewAssetShim(assets) {
  if (!assets.length) return '';
  const map = {};
  for (const asset of assets) map[asset.publicPath] = [asset.mimeType, asset.base64];
  const json = JSON.stringify(map).replace(/</g, '\\u003c');
  return `<script>
    (function() {
      var assets = ${json};
      var urls = {};
      function resolve(value) {
        if (typeof value !== 'string' || value.indexOf('assets/') === -1) return value;
        var key = value.split('?')[0].split('#')[0];
        if (key.charAt(0) !== '/') key = '/' + key;
        var entry = assets[key];
        if (!entry) return value;
        if (!urls[key]) {
          var bin = atob(entry[1]); var bytes = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          urls[key] = URL.createObjectURL(new Blob([bytes], { type: entry[0] }));
        }
        return urls[key];
      }
      function fixSrcset(value) {
        return String(value).split(',').map(function(part) {
          var bits = part.trim().split(/\\s+/); bits[0] = resolve(bits[0]); return bits.join(' ');
        }).join(', ');
      }
      function fixStyle(value) {
        return String(value).replace(/url\\((['"]?)([^)'"]+)\\1\\)/g, function(_, q, u) { return 'url(' + q + resolve(u) + q + ')'; });
      }
      var nativeSetAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function(name, value) {
        var lower = String(name).toLowerCase();
        if (lower === 'src' || lower === 'poster') value = resolve(value);
        else if (lower === 'srcset') value = fixSrcset(value);
        else if (lower === 'style') value = fixStyle(value);
        return nativeSetAttribute.call(this, name, value);
      };
      function fixElement(el) {
        if (!el || el.nodeType !== 1) return;
        ['src', 'poster'].forEach(function(attr) {
          var v = el.getAttribute(attr); var r = resolve(v);
          if (v && r !== v) nativeSetAttribute.call(el, attr, r);
        });
        var srcset = el.getAttribute('srcset');
        if (srcset && srcset.indexOf('assets/') !== -1) { var fixedSet2 = fixSrcset(srcset); if (fixedSet2 !== srcset) nativeSetAttribute.call(el, 'srcset', fixedSet2); }
        var style = el.getAttribute('style');
        if (style && style.indexOf('assets/') !== -1) nativeSetAttribute.call(el, 'style', fixStyle(style));
      }
      function scan(root) {
        fixElement(root);
        if (root.querySelectorAll) root.querySelectorAll('[src],[srcset],[poster],[style]').forEach(fixElement);
      }
      new MutationObserver(function(records) {
        records.forEach(function(r) {
          if (r.type === 'attributes') fixElement(r.target);
          else r.addedNodes.forEach(scan);
        });
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'srcset', 'poster', 'style'] });
    })();
  <\/script>`;
}

/**
 * @param {object} [options]
 * @param {string} [options.assetBase] When set (e.g. a URL or a placeholder token), images/fonts under public/ are referenced
 *   as `${assetBase}/path` instead of being embedded as base64. Used for stored, precompiled previews.
 */
/**
 * Reads the project's tailwind.config.js (`export default {...}` or `module.exports = {...}`) and returns its `theme`
 * so the preview can generate the same custom colours (bg-surface, text-fg, ...) as a real build. The file is the
 * project's own code, which the preview iframe runs anyway; it is evaluated with no access to anything but plain
 * JavaScript. Returns null when absent or not evaluable.
 */
// The preview injects the project's CSS as plain CSS (no Tailwind build step), so `@layer components { ... }` becomes a native
// cascade layer, and layered rules always lose to the preview's unlayered reset (`* { padding: 0 }`): every .btn or .card would
// silently lose its padding and borders. Unwrapping the block keeps the rules exactly as a Tailwind build would emit them.
export function unwrapCssLayers(css = '') {
  let out = '';
  let i = 0;
  const opener = /@layer\s+[\w-]+(?:\s*,\s*[\w-]+)*\s*\{/g;
  for (;;) {
    opener.lastIndex = i;
    const match = opener.exec(css);
    if (!match) break;
    let depth = 1;
    let j = match.index + match[0].length;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') depth -= 1;
      j += 1;
    }
    if (depth !== 0) break;
    out += css.slice(i, match.index) + css.slice(match.index + match[0].length, j - 1);
    i = j;
  }
  return out + css.slice(i);
}

export function extractTailwindConfig(files) {
  const file = (files || []).find((f) => f && /^tailwind\.config\.(?:js|cjs|mjs|ts)$/.test(f.path) && typeof f.content === 'string');
  if (!file) return null;
  try {
    const body = file.content
      .replace(/^\s*import\s[^\n]*\n/gm, '')
      .replace(/export\s+default\s+/, 'return ')
      .replace(/module\.exports\s*=\s*/, 'return ');
    const config = new Function(`"use strict"; ${body}`)();
    return config && typeof config === 'object' ? { theme: config.theme || {} } : null;
  } catch {
    return null;
  }
}

// ---- Component identity -------------------------------------------------------------------------------------------
// The preview rewrites every module (imports, exports, wrapper) before Babel sees it, so Babel's line numbers are not the
// project's. buildLineMap aligns the rewritten module with the original file; veaveSourcePlugin uses that map to give every
// JSX element a React __source pointing at the ORIGINAL file and line, and marks component definitions with their file.
// veaveComponentRuntime (inside the preview) turns the React fiber tree into a registry of pages, sections and components
// with stable IDs. The plugin and the runtime are serialised with toString(), so they must not use anything outside themselves.

/** Runs of "transformedLine:originalLine:count" covering every line of `transformed` (1-based). */
export function buildLineMap(original, transformed) {
  const source = String(original || '').split('\n');
  const output = String(transformed || '').split('\n');
  const mapped = new Array(output.length).fill(0);
  let next = 0;
  for (let i = 0; i < output.length; i += 1) {
    const key = output[i].trim();
    if (!key) continue;
    // Short lines ("}", ");") are everywhere: only accept them right after the previous match.
    const end = Math.min(source.length, next + (key.length < 4 ? 3 : 400));
    for (let k = next; k < end; k += 1) {
      if (source[k].trim() === key) { mapped[i] = k + 1; next = k + 1; break; }
    }
  }
  // A line the transform rewrote at its start ("export default function X" -> "function X", "export default () =>" ->
  // "var __default_x = () =>") still ends like the original: match it by common suffix between its matched neighbours.
  const suffix = (a, b) => {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
    return n;
  };
  let lower = 0;
  for (let i = 0; i < output.length; i += 1) {
    if (mapped[i]) { lower = mapped[i]; continue; }
    const key = output[i].trim();
    if (key.length < 6) continue;
    let upper = source.length + 1;
    for (let j = i + 1; j < output.length; j += 1) if (mapped[j]) { upper = mapped[j]; break; }
    let best = 0;
    let bestScore = 0;
    for (let k = lower + 1; k < upper && k - lower <= 50; k += 1) {
      const candidate = source[k - 1].trim();
      const score = suffix(key, candidate);
      if (score > bestScore && (score >= 8 || score === Math.min(key.length, candidate.length))) { best = k; bestScore = score; }
    }
    if (best) { mapped[i] = best; lower = best; }
  }
  // Lines the transform changed (rewritten imports, stripped exports) take their position from their neighbours.
  let prevIndex = -1;
  let prevLine = 0;
  for (let i = 0; i <= output.length; i += 1) {
    if (i < output.length && !mapped[i]) continue;
    const nextLine = i < output.length ? mapped[i] : source.length + 1;
    for (let g = 1; g < i - prevIndex; g += 1) mapped[prevIndex + g] = Math.max(1, Math.min(prevLine + g, nextLine - 1, source.length));
    prevIndex = i;
    prevLine = nextLine;
  }
  const runs = [];
  for (let i = 0; i < output.length; i += 1) {
    const line = mapped[i] || 1;
    const last = runs[runs.length - 1];
    if (last && last[0] + last[2] === i + 1 && last[1] + last[2] === line) last[2] += 1;
    else runs.push([i + 1, line, 1]);
  }
  return runs.map((run) => run.join(':')).join(';');
}

/** Babel plugin: exact source positions for JSX elements and component definitions (see above). Never throws. */
export function veaveSourcePlugin(babel) {
  var t = babel.types;
  function readHeader(code) {
    var match = /@veave-file (\S+) @veave-map (\S*)/.exec(code || '');
    if (!match) return null;
    var fileName = match[1];
    try { fileName = decodeURIComponent(match[1]); } catch (e) {}
    var runs = [];
    match[2].split(';').forEach(function (part) {
      var n = part.split(':');
      if (n.length === 3) runs.push([Number(n[0]), Number(n[1]), Number(n[2])]);
    });
    // The module body starts three lines below the header comment (see the module <script> template).
    return { fileName: fileName, first: code.slice(0, match.index).split('\n').length + 3, runs: runs };
  }
  function originalLine(info, scriptLine) {
    var line = scriptLine - info.first + 1;
    if (line < 1) return null;
    for (var i = info.runs.length - 1; i >= 0; i--) {
      var run = info.runs[i];
      if (run[0] <= line) return line - run[0] < run[2] ? run[1] + line - run[0] : run[1] + run[2] - 1;
    }
    return line;
  }
  function location(info, loc) {
    if (!info || !loc) return null;
    var line = originalLine(info, loc.start.line);
    if (!line) return null;
    var column = loc.start.column + 1 - (loc.start.line === info.first ? 8 : 0);
    return { line: line, column: column > 0 ? column : 1 };
  }
  function displayName(info, name) {
    if (name.indexOf('__default_') !== 0) return name;
    var base = info.fileName.split('/').pop().replace(/\.\w+$/, '');
    return base === 'index' ? (info.fileName.split('/').slice(-2, -1)[0] || base) : base;
  }
  function isComponentName(name) { return /^[A-Z]/.test(name) || name.indexOf('__default_') === 0; }
  function isComponentInit(node) {
    if (!node) return false;
    if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'ClassExpression') return true;
    if (node.type === 'CallExpression') {
      var callee = node.callee;
      var name = callee.type === 'Identifier' ? callee.name : (callee.type === 'MemberExpression' && callee.property && callee.property.name);
      return name === 'memo' || name === 'forwardRef' || name === 'lazy';
    }
    return false;
  }
  // try { Object.defineProperty(Name, '__veaveSource', { value: {...}, configurable: true }); } catch (e) {}
  function marker(info, name, loc) {
    var at = location(info, loc);
    if (!at) return null;
    var value = t.objectExpression([
      t.objectProperty(t.identifier('name'), t.stringLiteral(displayName(info, name))),
      t.objectProperty(t.identifier('fileName'), t.stringLiteral(info.fileName)),
      t.objectProperty(t.identifier('lineNumber'), t.numericLiteral(at.line))
    ]);
    var define = t.callExpression(t.memberExpression(t.identifier('Object'), t.identifier('defineProperty')), [
      t.identifier(name), t.stringLiteral('__veaveSource'),
      t.objectExpression([t.objectProperty(t.identifier('value'), value), t.objectProperty(t.identifier('configurable'), t.booleanLiteral(true))])
    ]);
    return t.tryStatement(t.blockStatement([t.expressionStatement(define)]), t.catchClause(t.identifier('__veaveError'), t.blockStatement([])));
  }
  function inStatementList(path) {
    return path.parentPath && (path.parentPath.isProgram() || path.parentPath.isBlockStatement()) && Array.isArray(path.container);
  }
  return {
    name: 'veave-source',
    pre: function () {
      try { this.veave = readHeader(this.file.code); } catch (e) { this.veave = null; }
    },
    visitor: {
      JSXOpeningElement: function (path) {
        try {
          var attributes = path.node.attributes;
          for (var i = 0; i < attributes.length; i++) {
            if (attributes[i].type === 'JSXAttribute' && attributes[i].name && attributes[i].name.name === '__source') return;
          }
          var at = location(this.veave, path.node.loc);
          if (!at) return;
          attributes.push(t.jsxAttribute(t.jsxIdentifier('__source'), t.jsxExpressionContainer(t.objectExpression([
            t.objectProperty(t.identifier('fileName'), t.stringLiteral(this.veave.fileName)),
            t.objectProperty(t.identifier('lineNumber'), t.numericLiteral(at.line)),
            t.objectProperty(t.identifier('columnNumber'), t.numericLiteral(at.column))
          ]))));
        } catch (e) {}
      },
      'FunctionDeclaration|ClassDeclaration': function (path) {
        try {
          var node = path.node;
          if (!this.veave || !node.id || !isComponentName(node.id.name) || !inStatementList(path)) return;
          if (node.type === 'ClassDeclaration' && !node.superClass) return;
          var statement = marker(this.veave, node.id.name, node.loc);
          if (statement) path.insertAfter(statement);
        } catch (e) {}
      },
      VariableDeclaration: function (path) {
        try {
          if (!this.veave || !inStatementList(path)) return;
          var statements = [];
          var self = this;
          path.node.declarations.forEach(function (declarator) {
            if (!declarator.id || declarator.id.type !== 'Identifier' || !isComponentName(declarator.id.name) || !isComponentInit(declarator.init)) return;
            var statement = marker(self.veave, declarator.id.name, declarator.loc || path.node.loc);
            if (statement) statements.push(statement);
          });
          if (statements.length) path.insertAfter(statements);
        } catch (e) {}
      }
    }
  };
}

/**
 * Runs inside the preview. Builds window.__veaveIdentity: stable IDs for every component instance and DOM element, the
 * component registry (pages, sections, components with file, parent, children, props, DOM nodes) and the lookup used when
 * an element is clicked. IDs come from the position in the React tree (component names, keys and child positions), never
 * from line numbers or counters, so they survive re-renders, text and style edits and rebuilding the preview.
 */
export function veaveComponentRuntime() {
  if (window.__veaveIdentity) return;
  var COMPONENT_TAGS = { 0: true, 1: true, 2: true, 11: true, 14: true, 15: true };
  var HOST = 5;
  var HOST_ROOT = 3;
  var MEMO = 14;
  var STRUCTURAL = { section: 'section', header: 'header', nav: 'nav', footer: 'footer', form: 'form', main: 'main', article: 'article', aside: 'aside' };
  var SECTION_KINDS = { section: true, header: true, nav: true, footer: true };
  var MAX_NODES = 4000;
  var registry = null;
  var dirty = true;
  var timer = null;
  var version = 0;

  function hash(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function slug(name) {
    return String(name || 'x').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'x';
  }
  function route() { try { return (window.__veavePathname && window.__veavePathname()) || '/'; } catch (e) { return '/'; } }
  function fiberOf(el) {
    if (!el) return null;
    var keys = Object.keys(el);
    for (var i = 0; i < keys.length; i++) if (keys[i].indexOf('__reactFiber$') === 0) return el[keys[i]];
    return null;
  }
  // A DOM node keeps whichever of React's two fiber copies created it; use the one in the committed tree.
  function latest(fiber) {
    if (!fiber || !fiber.alternate) return fiber;
    var top = fiber;
    while (top.return) top = top.return;
    return top.tag === HOST_ROOT && top.stateNode && top.stateNode.current !== top ? fiber.alternate : fiber;
  }
  function rootFiber() {
    var container = document.getElementById('root');
    if (!container) return null;
    var keys = Object.keys(container);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('__reactContainer$') === 0) {
        var f = container[keys[i]];
        return (f && f.stateNode && f.stateNode.current) || f;
      }
    }
    return null;
  }
  function metaOf(fiber) {
    var candidates = [fiber.elementType, fiber.type];
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (!c || (typeof c !== 'function' && typeof c !== 'object')) continue;
      if (c.__veaveSource) return c.__veaveSource;
      if (c.render && c.render.__veaveSource) return c.render.__veaveSource;
      if (c.type && c.type.__veaveSource) return c.type.__veaveSource;
    }
    return null;
  }
  // Only components written in the project count (library and preview-harness components are transparent).
  function isComponent(fiber) {
    if (!fiber || !COMPONENT_TAGS[fiber.tag] || !metaOf(fiber)) return false;
    if (fiber.tag === MEMO && fiber.child && COMPONENT_TAGS[fiber.child.tag] && metaOf(fiber.child)) return false;
    return true;
  }
  function nameOf(fiber) {
    var meta = metaOf(fiber);
    if (meta && meta.name) return meta.name;
    var type = fiber.type;
    if (typeof type === 'string') return type;
    return (type && (type.displayName || type.name || (type.render && (type.render.displayName || type.render.name)))) || 'Anonymous';
  }
  function segment(fiber) {
    var type = fiber.type;
    var label;
    if (typeof type === 'string') label = type;
    else if (isComponent(fiber)) label = nameOf(fiber);
    else if (type && (typeof type === 'function' || typeof type === 'object')) label = type.displayName || type.name || ('#' + fiber.tag);
    else label = '#' + fiber.tag;
    return label + '[' + (fiber.key != null ? 'k=' + fiber.key : fiber.index) + ']';
  }
  function nearestComponent(fiber) {
    while (fiber && !isComponent(fiber)) fiber = fiber.return;
    return fiber || null;
  }
  // Path from the enclosing component (or the root) down to `fiber`, plus that component.
  function localPath(fiber) {
    var parts = [];
    var f = fiber;
    while (f && !isComponent(f)) { if (f.tag !== HOST_ROOT) parts.push(segment(f)); f = f.return; }
    return { owner: f || null, path: parts.reverse().join('/') };
  }
  function componentId(fiber, cache) {
    if (cache && cache.has(fiber)) return cache.get(fiber);
    var up = localPath(fiber.return);
    var parentId = up.owner ? componentId(up.owner, cache) : 'root';
    var id = 'vc-' + slug(nameOf(fiber)) + '-' + hash(parentId + '>' + up.path + '/' + segment(fiber));
    if (cache) cache.set(fiber, id);
    return id;
  }
  function elementId(fiber, cache) {
    var up = localPath(fiber);
    return 've-' + hash((up.owner ? componentId(up.owner, cache) : 'root') + '>' + up.path);
  }
  // The React keys around an element, outermost first: which data record of each list it is drawn from. Only keys the author wrote
  // count (React gives a key to nothing else). Each link names its list (where the keyed JSX is written, below the parent item) and
  // keeps the array position only as fallback evidence.
  function itemChainOf(fiber) {
    var keyed = [];
    for (var f = fiber; f && f.tag !== HOST_ROOT; f = f.return) { if (f.key !== null && f.key !== undefined) keyed.unshift(f); }
    var parent = 'root';
    return keyed.map(function (f) {
      var s = f._debugSource;
      var where = s && s.fileName ? s.fileName + ':' + (s.lineNumber || 0) + ':' + (s.columnNumber || 0) : segment(f).replace(/\[.*$/, '');
      var group = 'vg-' + hash(parent + '>' + where);
      parent = group + '=' + String(f.key);
      return { group: group, key: String(f.key), index: f.index };
    });
  }
  // The host elements between an element and its nearest keyed ancestor (or its component): where inside the item it sits.
  function elementPathOf(fiber) {
    var parts = [];
    for (var f = fiber; f && f.tag !== HOST_ROOT; f = f.return) {
      if (f !== fiber && ((f.key !== null && f.key !== undefined) || isComponent(f))) break;
      if (f.tag === HOST && typeof f.type === 'string') parts.unshift(f.type + '[' + f.index + ']');
      if (f === fiber && f.key !== null && f.key !== undefined) break;
    }
    return parts.join('/');
  }
  function sourceOf(fiber) {
    for (var f = fiber; f; f = f.return) {
      var s = f._debugSource;
      if (s && s.fileName) return { fileName: s.fileName, lineNumber: s.lineNumber || null, columnNumber: s.columnNumber || null };
    }
    return null;
  }
  // The component whose JSX created this element (React's owner), which is where the element is written.
  function ownerOf(fiber) {
    var f = fiber._debugOwner;
    while (f && !isComponent(f)) f = f._debugOwner;
    return f || nearestComponent(fiber.return);
  }
  function firstHostTag(fiber) {
    for (var f = fiber.child; f; f = f.child) {
      if (f.tag === HOST && typeof f.type === 'string') return f.type;
      if (isComponent(f)) return null;
    }
    return null;
  }
  function isRouter(fiber) {
    var rr = window.ReactRouterDOM;
    return Boolean(rr && fiber.type && (fiber.type === rr.Routes || fiber.type === rr.RouterProvider));
  }
  function kindOf(name, file, rootTag, isPage) {
    if (isPage) return 'page';
    var n = String(name || '').toLowerCase();
    if (/^(site|main|page|app|top)?(header|navbar|nav|navigation|topbar|appbar|menubar)$/.test(n)) return 'header';
    if (/^(site|main|page|app)?footer$/.test(n)) return 'footer';
    if (/(layout|shell|provider)$/.test(n) || n === 'app') return 'layout';
    if (/(form|^signup|^signin|^login|^register|^subscribe|^newsletter)/.test(n) || rootTag === 'form') return 'form';
    if (/(card|tile)$/.test(n)) return 'card';
    if (/(modal|dialog|drawer|popover)$/.test(n)) return 'overlay';
    if (/(button|btn)$/.test(n) || rootTag === 'button') return 'button';
    if (/(section|hero|banner|features?|pricing|testimonials?|faq|cta|about|services|gallery|team|stats|partners|contact|showcase|portfolio|blog|process|timeline|benefits|integrations|logos|clients|steps|highlights|intro|overview)/.test(n)) return 'section';
    if (rootTag === 'section') return 'section';
    if (rootTag === 'header' || rootTag === 'nav') return 'header';
    if (rootTag === 'footer') return 'footer';
    return 'component';
  }
  function isPageFiber(fiber, name, file, routerAbove) {
    return Boolean(routerAbove || /(^|\/)(pages|views|screens|routes)\//i.test(file || '') || /Page$/.test(name));
  }
  function safeValue(value, depth) {
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return value.length > 160 ? value.slice(0, 160) + '…' : value;
    if (typeof value === 'function') return '[function]';
    if (typeof value !== 'object') return String(value);
    if (value.$$typeof) return '[element]';
    if (typeof Node !== 'undefined' && value instanceof Node) return '[node]';
    if (depth > 1) return Array.isArray(value) ? '[array(' + value.length + ')]' : '[object]';
    if (Array.isArray(value)) return value.slice(0, 8).map(function (item) { return safeValue(item, depth + 1); });
    var out = {};
    Object.keys(value).slice(0, 12).forEach(function (key) { out[key] = safeValue(value[key], depth + 1); });
    return out;
  }
  function safeProps(props) {
    if (!props || typeof props !== 'object') return {};
    var out = {};
    var keys = Object.keys(props).filter(function (key) { return key !== 'children' && key.indexOf('__') !== 0 && key.indexOf('data-veave') !== 0; });
    keys.slice(0, 16).forEach(function (key) { out[key] = safeValue(props[key], 0); });
    if (props.children != null) out.children = typeof props.children === 'string' ? safeValue(props.children, 0) : '[children]';
    return out;
  }
  function stamp(el, name, value) {
    if (!el || !el.setAttribute) return;
    if (value) { if (el.getAttribute(name) !== value) el.setAttribute(name, value); }
    else if (el.hasAttribute(name)) el.removeAttribute(name);
  }
  function locationText(src) {
    return src ? src.fileName + ':' + (src.lineNumber || 0) + ':' + (src.columnNumber || 0) : '';
  }

  function stampIdentity(el, fiber, eid, cid, src) {
    var chain = itemChainOf(fiber);
    var last = chain.length ? chain[chain.length - 1] : null;
    stamp(el, 'data-veave-element-id', eid);
    stamp(el, 'data-veave-component-id', cid);
    stamp(el, 'data-veave-source-file', src ? src.fileName : '');
    stamp(el, 'data-veave-item-key', last ? last.key : '');
    stamp(el, 'data-veave-repeat-group', last ? last.group : '');
    stamp(el, 'data-veave-item-chain', chain.length ? JSON.stringify(chain) : '');
    stamp(el, 'data-veave-element-path', elementPathOf(fiber));
  }

  function build() {
    var root = rootFiber();
    var pageId = 'page:' + route();
    var nodes = [];
    var byId = {};
    var cache = new Map();
    var pageComponentId = null;
    var sectionStamps = [];
    var alias = {};
    if (!root) return null;

    function add(node) {
      if (nodes.length >= MAX_NODES) return false;
      if (byId[node.id]) node.id = node.id + '-' + nodes.length;
      byId[node.id] = node;
      nodes.push(node);
      if (node.parentId && byId[node.parentId]) byId[node.parentId].childrenIds.push(node.id);
      return true;
    }
    function walk(fiber, ctx) { for (var f = fiber; f; f = f.sibling) visit(f, ctx); }
    function visit(fiber, ctx) {
      if (isComponent(fiber)) {
        var meta = metaOf(fiber);
        var name = nameOf(fiber);
        var page = !ctx.pageNodeId && isPageFiber(fiber, name, meta.fileName, ctx.routerAbove);
        var kind = kindOf(name, meta.fileName, firstHostTag(fiber), page);
        var node = {
          id: componentId(fiber, cache), type: 'component', name: name, kind: kind,
          filePath: meta.fileName, line: meta.lineNumber || null, usage: fiber._debugSource ? sourceOf(fiber) : null,
          parentId: ctx.parentId, childrenIds: [], props: safeProps(fiber.memoizedProps), key: fiber.key != null ? String(fiber.key) : null,
          pageId: pageId, sectionId: null, parentSectionId: ctx.sectionId, domIds: [], rootTag: null, isPage: page, depth: ctx.depth
        };
        node.sectionId = SECTION_KINDS[kind] ? node.id : ctx.sectionId;
        if (page) pageComponentId = node.id;
        if (!add(node)) return;
        walk(fiber.child, { parentId: node.id, component: node, topLevel: true, pageNodeId: page ? node.id : ctx.pageNodeId, routerAbove: false, sectionId: node.sectionId, depth: ctx.depth + 1 });
        return;
      }
      if (fiber.tag === HOST && typeof fiber.type === 'string') {
        var el = fiber.stateNode;
        var eid = elementId(fiber, cache);
        var src = sourceOf(fiber);
        var next = { parentId: ctx.parentId, component: ctx.component, topLevel: false, pageNodeId: ctx.pageNodeId, routerAbove: ctx.routerAbove, sectionId: ctx.sectionId, depth: ctx.depth };
        if (ctx.topLevel && ctx.component) {
          ctx.component.domIds.push(eid);
          if (!ctx.component.rootTag) ctx.component.rootTag = fiber.type;
        }
        var structural = STRUCTURAL[fiber.type];
        if (structural) {
          var label = fiber.type + (el && el.id ? '#' + el.id : '');
          var sectionNode = {
            id: eid, type: 'element', name: label, kind: structural, filePath: src ? src.fileName : null, line: src ? src.lineNumber : null, usage: src,
            parentId: ctx.parentId, childrenIds: [], props: null, key: fiber.key != null ? String(fiber.key) : null,
            pageId: pageId, sectionId: SECTION_KINDS[structural] ? eid : ctx.sectionId, parentSectionId: ctx.sectionId,
            domIds: [eid], rootTag: fiber.type, isPage: false, depth: ctx.depth, componentRoot: Boolean(ctx.topLevel && ctx.component),
            ownerId: ctx.component ? ctx.component.id : null
          };
          if (add(sectionNode)) {
            next.parentId = sectionNode.id;
            next.sectionId = sectionNode.sectionId;
            next.depth = ctx.depth + 1;
          }
        }
        if (el && el.setAttribute) {
          stamp(el, 'data-veave-id', eid);
          stamp(el, 'data-veave-cid', ctx.component ? ctx.component.id : '');
          stamp(el, 'data-veave-src', locationText(src));
          // The identity of this rendered element: stable across reloads as long as the keys of its data are (see stampIdentity).
          stampIdentity(el, fiber, eid, ctx.component ? ctx.component.id : '', src);
          sectionStamps.push([el, next.sectionId]);
        }
        walk(fiber.child, next);
        return;
      }
      walk(fiber.child, isRouter(fiber) ? { parentId: ctx.parentId, component: ctx.component, topLevel: ctx.topLevel, pageNodeId: ctx.pageNodeId, routerAbove: true, sectionId: ctx.sectionId, depth: ctx.depth } : ctx);
    }
    walk(root.child, { parentId: null, component: null, topLevel: false, pageNodeId: null, routerAbove: false, sectionId: null, depth: 0 });

    // A section tag that is the only root of a component is that component (Hero renders <section>): keep one node, not two.
    nodes.forEach(function (node) {
      if (node.type !== 'component' || node.domIds.length !== 1) return;
      var element = byId[node.domIds[0]];
      // Only when everything the component renders is inside that element (App rendering <Navbar/> next to its <footer> is not a footer).
      if (!element || !element.componentRoot || element.parentId !== node.id || node.childrenIds.length !== 1) return;
      if (node.kind === 'component') node.kind = element.kind === 'nav' ? 'header' : element.kind;
      if (SECTION_KINDS[node.kind]) node.sectionId = node.id;
      node.childrenIds = node.childrenIds.filter(function (id) { return id !== element.id; }).concat(element.childrenIds);
      element.childrenIds.forEach(function (id) { if (byId[id]) byId[id].parentId = node.id; });
      element.merged = true;
      alias[element.id] = node.id;
    });
    nodes = nodes.filter(function (node) { return !node.merged; });
    var merged = {};
    nodes.forEach(function (node) { merged[node.id] = node; });
    // Section membership is recomputed top-down after merging.
    nodes.forEach(function (node) {
      var parent = node.parentId ? merged[node.parentId] : null;
      node.parentId = parent ? parent.id : null;
      node.parentSectionId = parent ? parent.sectionId : null;
      if (!SECTION_KINDS[node.kind]) node.sectionId = node.parentSectionId;
      else node.sectionId = node.id;
    });
    sectionStamps.forEach(function (entry) {
      var target = entry[1] ? merged[alias[entry[1]] || entry[1]] : null;
      stamp(entry[0], 'data-veave-section', (target && target.sectionId) || '');
    });
    if (pageComponentId && alias[pageComponentId]) pageComponentId = alias[pageComponentId];
    if (document.body) stamp(document.body, 'data-veave-page', pageId);

    version += 1;
    registry = {
      version: version, route: route(), pageId: pageId, pageComponentId: pageComponentId || (nodes[0] && nodes[0].id) || null,
      builtAt: Date.now(), truncated: nodes.length >= MAX_NODES, nodes: nodes, byId: merged
    };
    dirty = false;
    return registry;
  }

  function publish() {
    var built = build();
    if (!built) return;
    try {
      window.parent.postMessage({ type: 'veave-component-registry', registry: {
        version: built.version, route: built.route, pageId: built.pageId, pageComponentId: built.pageComponentId,
        builtAt: built.builtAt, truncated: built.truncated, nodes: built.nodes
      } }, '*');
    } catch (e) {}
  }
  function schedule() {
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(publish, 150);
  }
  function fresh() {
    if (dirty || !registry) build();
    return registry;
  }
  function info(fiber, cache) {
    var reg = fresh();
    var id = componentId(fiber, cache);
    var node = reg && reg.byId[id];
    var meta = metaOf(fiber) || {};
    return {
      id: id, name: nameOf(fiber), kind: node ? node.kind : kindOf(nameOf(fiber), meta.fileName, firstHostTag(fiber), false),
      filePath: meta.fileName || null, line: meta.lineNumber || null, usage: fiber._debugSource ? sourceOf(fiber) : null,
      parentId: node ? node.parentId : null, sectionId: node ? node.sectionId : null, domIds: node ? node.domIds.slice() : []
    };
  }

  // Everything the editor needs to know about one clicked DOM element.
  function describe(el) {
    var fiber = latest(fiberOf(el));
    if (!fiber || fiber.tag !== HOST) return null;
    var reg = fresh();
    var cache = new Map();
    var eid = elementId(fiber, cache);
    var src = sourceOf(fiber);
    var render = nearestComponent(fiber.return);
    var owner = ownerOf(fiber);
    var trail = [];
    for (var f = render; f; f = nearestComponent(f.return)) {
      var item = info(f, cache);
      trail.unshift({ id: item.id, name: item.name, kind: item.kind, filePath: item.filePath, usageFile: item.usage ? item.usage.fileName : null, usageLine: item.usage ? item.usage.lineNumber : null });
    }
    var component = render ? info(render, cache) : null;
    var ownerInfo = owner ? info(owner, cache) : component;
    var sectionHost = el.closest ? el.closest('[data-veave-section]') : null;
    var sectionId = (sectionHost && sectionHost.getAttribute('data-veave-section')) || (component && component.sectionId) || null;
    var section = sectionId && reg ? reg.byId[sectionId] : null;
    return {
      elementId: eid,
      componentId: component ? component.id : null,
      componentName: component ? component.name : null,
      componentKind: component ? component.kind : null,
      componentFile: component ? component.filePath : null,
      componentLine: component ? component.line : null,
      componentUsageFile: component && component.usage ? component.usage.fileName : null,
      componentUsageLine: component && component.usage ? component.usage.lineNumber : null,
      componentDomIds: component ? component.domIds : [],
      componentParentId: component ? component.parentId : null,
      isComponentRoot: Boolean(component && component.domIds.indexOf(eid) > -1),
      ownerComponentId: ownerInfo ? ownerInfo.id : null,
      ownerComponentName: ownerInfo ? ownerInfo.name : null,
      sourceFile: src ? src.fileName : (ownerInfo && ownerInfo.filePath) || null,
      sourceLine: src ? src.lineNumber : null,
      sourceColumn: src ? src.columnNumber : null,
      sourceExact: Boolean(src),
      pageId: reg ? reg.pageId : 'page:' + route(),
      pageComponentId: reg ? reg.pageComponentId : null,
      sectionId: sectionId,
      sectionName: section ? section.name : null,
      sectionKind: section ? section.kind : null,
      componentPath: trail,
      componentTrail: trail.map(function (part) { return part.name; }).join(' > ')
    };
  }
  function nodeById(id) {
    var reg = fresh();
    return (reg && reg.byId[id]) || null;
  }
  function elementsOf(id) {
    var node = nodeById(id);
    if (!node) return [];
    var ids = node.domIds.length ? node.domIds : [];
    // A component that renders no element of its own (only other components) is shown by its children's elements.
    if (!ids.length) {
      var stack = node.childrenIds.slice();
      while (stack.length && ids.length < 50) {
        var child = nodeById(stack.shift());
        if (!child) continue;
        if (child.domIds.length) ids = ids.concat(child.domIds); else stack = stack.concat(child.childrenIds);
      }
    }
    var out = [];
    ids.forEach(function (domId) {
      var found = document.querySelector('[data-veave-id="' + domId + '"]');
      if (found) out.push(found);
    });
    return out;
  }
  function rectOf(id) {
    var els = elementsOf(id);
    var box = null;
    els.forEach(function (node) {
      var r = node.getBoundingClientRect();
      if (!r.width && !r.height) return;
      if (!box) box = { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
      else { box.top = Math.min(box.top, r.top); box.left = Math.min(box.left, r.left); box.right = Math.max(box.right, r.right); box.bottom = Math.max(box.bottom, r.bottom); }
    });
    return box ? { top: box.top, left: box.left, width: box.right - box.left, height: box.bottom - box.top } : null;
  }
  function elementIdFor(el) {
    var fiber = latest(fiberOf(el));
    return fiber && fiber.tag === HOST ? elementId(fiber, new Map()) : null;
  }

  // The short form sent with template-studio edits: where the element is written and the components around it.
  function locate(el) {
    var d = null;
    try { d = describe(el); } catch (e) { d = null; }
    if (!d || !d.sourceFile || !d.sourceLine) return null;
    // What the element is and does, so the server can check the reported place against the current source and find the element again
    // when lines have moved. Nothing here is trusted on its own.
    var evidence = {};
    try {
      var cls = el.className && el.className.baseVal !== undefined ? el.className.baseVal : (el.className || '');
      var attrs = {};
      ['id', 'href', 'type', 'role', 'aria-label', 'name', 'placeholder', 'alt', 'src', 'data-veave-section'].forEach(function (key) { var v = el.getAttribute && el.getAttribute(key); if (v) attrs[key] = String(v).slice(0, 160); });
      var handlers = [];
      ['onclick', 'onsubmit', 'onchange', 'oninput'].forEach(function (key) { if (typeof el[key] === 'function') handlers.push('on' + key.slice(2).replace(/^./, function (c) { return c.toUpperCase(); })); });
      var siblings = el.parentElement ? Array.prototype.filter.call(el.parentElement.children, function (node) { return node.tagName === el.tagName && String(node.className) === String(el.className); }) : [];
      var repeatNodes = siblings;
      if (repeatNodes.length <= 1 && el.getAttribute) {
        var ownSrc = el.getAttribute('data-veave-src');
        if (ownSrc) {
          var scope = (el.closest && el.closest('[data-veave-section]')) || document;
          var sameTagSrc = Array.prototype.filter.call(scope.querySelectorAll(el.tagName), function (node) { return node.getAttribute('data-veave-src') === ownSrc; });
          if (sameTagSrc.length <= 1 && scope !== document) sameTagSrc = Array.prototype.filter.call(document.querySelectorAll(el.tagName), function (node) { return node.getAttribute('data-veave-src') === ownSrc; });
          if (sameTagSrc.length > 1) repeatNodes = sameTagSrc;
        }
      }
      evidence = {
        tag: el.tagName ? el.tagName.toLowerCase() : null,
        text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        classes: String(cls).replace(/\s+/g, ' ').trim().slice(0, 240),
        attrs: attrs, handlers: handlers,
        repeatIndex: repeatNodes.length > 1 ? repeatNodes.indexOf(el) : null,
        repeatTotal: repeatNodes.length > 1 ? repeatNodes.length : null
      };
    } catch (e) { evidence = {}; }
    var written = el.getAttribute && el.getAttribute('data-veave-src');
    var copies = written ? Array.prototype.filter.call(document.querySelectorAll(el.tagName), function (node) { return node.getAttribute('data-veave-src') === written; }) : [];
    return {
      srcIndex: copies.indexOf(el), srcTotal: copies.length,
      tag: evidence.tag, text: evidence.text, classes: evidence.classes, attrs: evidence.attrs, handlers: evidence.handlers, repeatIndex: evidence.repeatIndex, repeatTotal: evidence.repeatTotal,
      file: d.sourceFile, line: d.sourceLine, column: d.sourceColumn, component: d.ownerComponentName || d.componentName,
      componentId: d.componentId, elementId: d.elementId, sectionId: d.sectionId, pageId: d.pageId,
      identity: identityOf(el, d),
      trail: d.componentPath.map(function (part) { return { name: part.name, file: part.filePath, usageFile: part.usageFile, usageLine: part.usageLine }; })
    };
  }

  // The identity of the rendered element for the server: where it is written, which component instance and which data record draw it.
  // The server checks every part against the current project files before it changes anything.
  function identityOf(el, d) {
    var fiber = latest(fiberOf(el));
    if (!fiber || fiber.tag !== HOST) return null;
    d = d || describe(el);
    if (!d) return null;
    var chain = itemChainOf(fiber);
    var last = chain.length ? chain[chain.length - 1] : null;
    var siblings = last && el.parentElement ? el.parentElement.children.length : null;
    return {
      pageId: d.pageId, sourceFile: d.sourceFile, sourceLine: d.sourceLine, sourceColumn: d.sourceColumn,
      componentPath: d.componentPath.map(function (part) { return { id: part.id, name: part.name, file: part.filePath }; }),
      componentInstanceId: d.componentId, repeatGroupId: last ? last.group : null,
      itemKey: last ? last.key : null, itemChain: chain, itemIndex: last ? last.index : null, itemCount: siblings,
      elementId: d.elementId, elementPath: elementPathOf(fiber), elementType: el.tagName ? el.tagName.toLowerCase() : null
    };
  }

  window.__veaveIdentity = {
    identity: identityOf, describe: describe, locate: locate, build: build, publish: publish, registry: fresh, node: nodeById,
    elementsOf: elementsOf, rectOf: rectOf, elementIdFor: elementIdFor
  };

  function observe() {
    var container = document.getElementById('root');
    if (!container || typeof MutationObserver === 'undefined') return;
    new MutationObserver(schedule).observe(container, { childList: true, subtree: true });
    window.addEventListener('popstate', schedule);
    schedule();
  }
  if (document.getElementById('root')) observe();
  else document.addEventListener('DOMContentLoaded', observe);
}

export function buildPreviewHTML(files, dependencies = [], options = {}) {
  const assetBase = options.assetBase || '';
  if (!files || files.length === 0) {
    return '<html><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#09090b;color:#71717a;font-family:Inter,system-ui,sans-serif"><p>No files to preview</p></body></html>';
  }

  // Assets are NOT inlined into source files: pasting base64 images into every
  // JSX/JS module made the modules megabytes large and Babel standalone choked
  // (blank preview). CSS gets data URLs for referenced assets only; JS/JSX keeps
  // short paths and a runtime shim resolves them to blob URLs.
  const previewAssets = collectReferencedPreviewAssets(files, { allowEmptyContent: Boolean(assetBase), includeAll: Boolean(assetBase) });
  const previewFiles = files.map((file) => (
    file?.path?.endsWith('.css') && file.encoding !== 'base64'
      ? { ...file, content: replacePreviewAssetPaths(String(file.content || ''), previewAssets, assetBase) }
      : file
  ));
  const cssFiles = previewFiles.filter((f) => f.path.endsWith('.css'));
  const cssContent = cssFiles.map((f) => f.content || '').join('\n');

  const jsFiles = previewFiles.filter((f) => {
    if (!f?.path) return false;
    // Skip config files
    if (f.path.endsWith('.config.js') || f.path.endsWith('.config.ts')) return false;
    // Skip the project entry point — the preview harness below has its own
    // ReactDOM.createRoot bootstrap. Executing the exported main.jsx would
    // double-render (or render before App is registered → blank iframe).
    if (/(^|\/)main\.(jsx|js|tsx|ts)$/.test(f.path)) return false;
    return f.path.endsWith('.jsx') || f.path.endsWith('.js') || f.path.endsWith('.tsx') || f.path.endsWith('.ts');
  });

  const sortedFiles = sortFilesByDependency(jsFiles);

  const fileScripts = sortedFiles
    .map((file) => {
      const transformed = transformFileContent(file);
      // The header comment carries the line map for veaveSourcePlugin; the module body must start exactly three lines below it.
      const header = `@veave-file ${encodeURIComponent(file.path)} @veave-map ${buildLineMap(file.content, transformed)}`;
      return `
    <script type="text/babel" data-presets="react,typescript" data-plugins="veave-source,transform-class-properties,transform-object-rest-spread,transform-flow-strip-types" data-filename="${file.path}">
    // Module: ${file.path} ${header}
    (function() {
      try {
        ${transformed}
      } catch(e) {
        console.error('Error in ${file.path}:', e);
        window.parent.postMessage({type:'preview-error', error:{message: 'Error in ${file.path}: ' + e.message}}, '*');
      }
    })();
    </script>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <base target="_self" />
  <link rel="preconnect" href="https://unpkg.com" crossorigin />
  <link rel="preconnect" href="https://cdn.tailwindcss.com" crossorigin />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  ${assetBase ? buildExternalAssetShim(previewAssets, assetBase) : buildPreviewAssetShim(previewAssets)}
  <script>
    // srcdoc/sandboxed previews cannot change location.pathname (it stays "srcdoc"
    // and history.pushState throws), so every route rendered Home. Keep a virtual
    // path instead and route history/location reads through it.
    (function() {
      // A rebuilt preview of one page of a site starts on that page (the studio sets window.__veaveInitialRoute before this runs).
      var virtualPath = '/';
      // Do not change the line above: the server's render check replaces it to open a given route.
      if (typeof window.__veaveInitialRoute === 'string' && window.__veaveInitialRoute.charAt(0) === '/' && window.__veaveInitialRoute.charAt(1) !== '/') virtualPath = window.__veaveInitialRoute.split(/[?#]/)[0];
      window.__veavePathname = function() { return virtualPath; };
      // A page opened by navigation starts at its top, also when the scrolling happens in a container instead of the window.
      function scrollPageToTop() {
        try {
          window.scrollTo(0, 0);
          if (document.documentElement) document.documentElement.scrollTop = 0;
          if (document.body) document.body.scrollTop = 0;
          var all = document.querySelectorAll('body *');
          for (var i = 0; i < all.length && i < 3000; i++) {
            var el = all[i];
            if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight) el.scrollTop = 0;
          }
        } catch (e) {}
      }
      function setPath(url) {
        if (typeof url !== 'string' || !url) return;
        var before = virtualPath;
        try { virtualPath = new URL(url, 'http://preview.local' + virtualPath).pathname || '/'; } catch (e) {}
        if (virtualPath !== before && !/#./.test(url)) {
          scrollPageToTop();
          // The new page renders after this call, and may be shorter or taller: scroll again once it is in the DOM.
          setTimeout(scrollPageToTop, 0);
          setTimeout(scrollPageToTop, 60);
          setTimeout(scrollPageToTop, 250);
        }
      }
      history.pushState = function(state, title, url) { setPath(url); };
      history.replaceState = function(state, title, url) { setPath(url); };
    })();
  <\/script>
  <script>
    // The preview iframe is sandboxed without allow-same-origin, so touching localStorage/sessionStorage throws
    // "The document is sandboxed" and crashes apps that read a saved theme/cart/token while rendering. Fall back
    // to in-memory storage so such sites render exactly as they would on a real page.
    (function() {
      function memoryStorage() {
        var data = {};
        return {
          getItem: function(k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
          setItem: function(k, v) { data[String(k)] = String(v); },
          removeItem: function(k) { delete data[k]; },
          clear: function() { data = {}; },
          key: function(i) { return Object.keys(data)[i] || null; },
          get length() { return Object.keys(data).length; }
        };
      }
      ['localStorage', 'sessionStorage'].forEach(function(name) {
        var usable = true;
        try { var s = window[name]; s.getItem('__veave'); } catch (e) { usable = false; }
        if (!usable) {
          try { Object.defineProperty(window, name, { configurable: true, value: memoryStorage() }); } catch (e) {}
        }
      });
    })();
  <\/script>
  <title>Preview</title>
  <script src="https://unpkg.com/react@18/umd/react.development.js"><\/script>
  <script src="https://unpkg.com/react-dom@18/umd/react-dom.development.js"><\/script>
  <script>window.react = window.React;<\/script>
  <script src="https://unpkg.com/lucide-react@0.424.0/dist/umd/lucide-react.min.js"><\/script>
  <script src="https://unpkg.com/framer-motion@11.5.4/dist/framer-motion.js"><\/script>
  <script src="https://unpkg.com/gsap@3.12.5/dist/gsap.min.js"><\/script>
  <script src="https://unpkg.com/gsap@3.12.5/dist/ScrollTrigger.min.js"><\/script>
  <script src="https://unpkg.com/@babel/standalone@7/babel.min.js"><\/script>
  <script>if (window.Babel && window.Babel.registerPlugin) { try { window.Babel.registerPlugin('veave-source', ${veaveSourcePlugin.toString()}); } catch (e) {} }<\/script>
  <script src="https://cdn.tailwindcss.com"><\/script>
  ${(() => { const cfg = extractTailwindConfig(files); return cfg ? `<script>window.tailwind = window.tailwind || {}; window.tailwind.config = ${JSON.stringify(cfg).replace(/</g, '\\u003c')};<\/script>` : ''; })()}
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap" rel="stylesheet" />
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: 'Inter', system-ui, -apple-system, sans-serif; }
    body[data-veave-inspect="true"] * {
      cursor: pointer !important;
    }
    body[data-veave-inspect="true"] input,
    body[data-veave-inspect="true"] textarea,
    body[data-veave-inspect="true"] [contenteditable="true"] {
      cursor: text !important;
    }
    body[data-veave-inspect="true"] div[class*="bg-gradient-"][class*="inset-0"]:empty,
    body[data-veave-inspect="true"] div[class*="backdrop-"][class*="inset-0"]:empty,
    body[data-veave-inspect="true"] div.absolute.inset-0:empty,
    body[data-veave-inspect="true"] [class*="pointer-events-none"] {
      pointer-events: none !important;
    }
    .veave-inspect-highlight {
      outline: 2px dashed #2563EB !important;
      outline-offset: 2px !important;
      transition: outline 0.05s ease-out;
    }
    .veave-inspect-selected {
      outline: 2.5px solid #2563EB !important;
      outline-offset: 2px !important;
      box-shadow: 0 0 0 4px rgba(37,99,235,0.2) !important;
    }
    @keyframes veave_spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    ${unwrapCssLayers(cssContent).replace(/@tailwind\s+(base|components|utilities);?/g, '').replace(/@import\s+[^;]+;/g, '').replace(/@apply\s+([^;]+);/g, (_, classes) => `/* @apply ${classes} */`)}
  </style>
</head>
<body data-veave-inspect="true">
  <div id="root">
    <div style="height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#FAFBFD;color:#71717a;font-family:Inter,system-ui,sans-serif;">
      <div style="width:36px;height:36px;border:3px solid #E2E8F0;border-top-color:#27272A;border-radius:50%;animation:veave_spin 0.8s linear infinite;margin-bottom:12px;"></div>
      <div style="font-size:12px;font-weight:600;color:#64748B;letter-spacing:0.02em;">Loading canvas...</div>
    </div>
  </div>

  <script>
    (function() {
      function currentPath() { var value = window.__veavePathname() || '/'; return value.charAt(0) === '/' ? value : '/'; }
      var RouterContext = React.createContext({ path: currentPath(), navigate: function() {} });
      // The values of the route's parameters (/listings/:id on /listings/mbbs gives { id: 'mbbs' }), set by the Routes that matched.
      var ParamsContext = React.createContext({});
      function paramsOf(pattern, pathname) {
        var patternParts = String(pattern || '').replace(/\\\/$/, '').split('/').filter(Boolean);
        var pathParts = String(pathname || '').replace(/\\\/$/, '').split('/').filter(Boolean);
        var out = {};
        patternParts.forEach(function(part, index) {
          if (part === '*') { out['*'] = pathParts.slice(index).join('/'); return; }
          if (part.charAt(0) === ':') { try { out[part.slice(1).replace(/\\?$/, '')] = decodeURIComponent(pathParts[index] || ''); } catch (e) { out[part.slice(1)] = pathParts[index] || ''; } }
        });
        return out;
      }
      function matches(pattern, pathname) {
        if (!pattern || pattern === '*') return true;
        var cleanPattern = String(pattern).replace(/\\\/$/, '') || '/';
        var cleanPath = String(pathname).replace(/\\\/$/, '') || '/';
        if (cleanPattern === cleanPath) return true;
        var patternParts = cleanPattern.split('/').filter(Boolean);
        var pathParts = cleanPath.split('/').filter(Boolean);
        if (patternParts[patternParts.length - 1] === '*') {
          var base = patternParts.slice(0, -1);
          return pathParts.length >= base.length && base.every(function(part, index) { return part.charAt(0) === ':' || part === pathParts[index]; });
        }
        if (patternParts.length !== pathParts.length) return false;
        return patternParts.every(function(part, index) { return part.charAt(0) === ':' || part === pathParts[index]; });
      }
      function BrowserRouter(props) {
        var state = React.useState(currentPath());
        var path = state[0], setPath = state[1];
        React.useEffect(function() {
          var update = function() { setPath(currentPath()); };
          window.addEventListener('popstate', update);
          return function() { window.removeEventListener('popstate', update); };
        }, []);
        var navigate = function(to, options) {
          if (typeof to === 'number') { window.history.go(to); return; }
          var next = typeof to === 'string' ? to : (to && to.pathname) || '/';
          window.history[options && options.replace ? 'replaceState' : 'pushState']({}, '', next);
          setPath(currentPath());
          window.dispatchEvent(new PopStateEvent('popstate'));
        };
        return React.createElement(RouterContext.Provider, { value: { path: path, navigate: navigate } }, props.children);
      }
      function HashRouter(props) { return React.createElement(BrowserRouter, props); }
      function MemoryRouter(props) { return React.createElement(BrowserRouter, props); }
      function Route() { return null; }
      function Routes(props) {
        var path = React.useContext(RouterContext).path;
        var routes = React.Children.toArray(props.children);
        var selected = routes.find(function(route) { return route && route.props && route.props.path && route.props.path !== '*' && matches(route.props.path, path); }) ||
          routes.find(function(route) { return route && route.props && route.props.index && path === '/'; }) ||
          routes.find(function(route) { return route && route.props && (route.props.path === '*' || !route.props.path); });
        if (!selected) return null;
        var params = Object.assign({}, React.useContext(ParamsContext), selected.props.path ? paramsOf(selected.props.path, path) : {});
        return React.createElement(ParamsContext.Provider, { value: params }, selected.props.element || null);
      }
      function Link(props) {
        var router = React.useContext(RouterContext);
        var next = Object.assign({}, props);
        var to = next.to || '/';
        delete next.to;
        var original = next.onClick;
        next.href = typeof to === 'string' ? to : to.pathname;
        next.onClick = function(event) {
          if (original) original(event);
          if (!event.defaultPrevented && !event.metaKey && !event.ctrlKey) { event.preventDefault(); router.navigate(to); }
        };
        return React.createElement('a', next, props.children);
      }
      function NavLink(props) {
        var path = React.useContext(RouterContext).path;
        var active = matches(props.to, path);
        var next = Object.assign({}, props, {
          className: typeof props.className === 'function' ? props.className({ isActive: active, isPending: false }) : props.className,
          children: typeof props.children === 'function' ? props.children({ isActive: active, isPending: false }) : props.children
        });
        return React.createElement(Link, next);
      }
      function useNavigate() { return React.useContext(RouterContext).navigate; }
      function useLocation() { var path = React.useContext(RouterContext).path; return { pathname: path, search: window.location.search, hash: window.location.hash, state: null }; }
      function useParams() { return React.useContext(ParamsContext); }
      function useSearchParams() {
        var navigate = useNavigate();
        var params = new URLSearchParams(window.location.search);
        return [params, function(next) { var value = next instanceof URLSearchParams ? next.toString() : new URLSearchParams(next).toString(); navigate(window.location.pathname + (value ? '?' + value : '')); }];
      }
      function Navigate(props) { var navigate = useNavigate(); React.useEffect(function() { navigate(props.to, { replace: props.replace !== false }); }, [props.to]); return null; }
      function Redirect(props) { return React.createElement(Navigate, props); }
      function Outlet() { return null; }
      function ScrollRestoration() { return null; }
      function useHistory() { var navigate = useNavigate(); return { push: navigate, replace: function(to) { navigate(to, { replace: true }); }, go: navigate, goBack: function() { navigate(-1); } }; }
      function createBrowserRouter(routes) { return { routes: routes || [] }; }
      function RouterProvider(props) {
        var route = (props.router && props.router.routes || []).find(function(item) { return matches(item.path, window.__veavePathname()); });
        return route ? React.createElement(ParamsContext.Provider, { value: paramsOf(route.path, window.__veavePathname()) }, route.element || null) : null;
      }
      window.ReactRouterDOM = { BrowserRouter: BrowserRouter, Router: BrowserRouter, StaticRouter: BrowserRouter,
        HashRouter: HashRouter, MemoryRouter: MemoryRouter, Routes: Routes, Switch: Routes, Route: Route,
        Link: Link, NavLink: NavLink, Navigate: Navigate, Redirect: Redirect, Outlet: Outlet,
        ScrollRestoration: ScrollRestoration, useNavigate: useNavigate, useHistory: useHistory,
        useLocation: useLocation, useParams: useParams, useSearchParams: useSearchParams,
        createBrowserRouter: createBrowserRouter, RouterProvider: RouterProvider };
    })();
  <\/script>

  <script>(${veaveComponentRuntime.toString()})();<\/script>

  <script>
    window.__modules = {};
    window.__require = function(path) {
      if (!path) return null;
      var p = path.replace(/^\\.\\//,'').replace(/\\.jsx$/,'').replace(/\\.js$/,'');
      return window.__modules[p]
        || window.__modules['src/' + p]
        || window.__modules[p + '/index']
        || window.__modules['src/' + p + '/index']
        || window.__modules[p + '.jsx']
        || window.__modules['src/' + p + '.jsx']
        || window.__modules[p.replace('src/','')]
        || null;
    };

    // Universal automated navigation history tracker
    (function() {
      if (!window.React || !window.React.useState) return;
      var origUseState = window.React.useState;
      var hookMetaMap = new WeakMap();
      var lastInteractionTime = 0;

      function recordInteraction() {
        lastInteractionTime = Date.now();
      }
      window.addEventListener('click', recordInteraction, true);
      window.addEventListener('pointerup', recordInteraction, true);
      window.addEventListener('touchend', recordInteraction, true);
      window.addEventListener('keydown', function(e) {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') {
          recordInteraction();
        }
      }, true);

      var history = window.__veaveHistory = {
        stack: [],
        isRestoring: false,
        pendingBatch: null,
        batchTimer: null,
        pushStep: function(restoreFn) {
          if (this.isRestoring) return;
          
          // Only record if triggered by user interaction (or recent navigation event within 600ms)
          if (Date.now() - lastInteractionTime > 600) {
            return;
          }

          var activeEl = document.activeElement;
          var activeTag = activeEl && activeEl.tagName ? activeEl.tagName.toLowerCase() : '';
          if (activeTag === 'textarea' || (activeTag === 'input' && activeEl.type !== 'radio' && activeEl.type !== 'checkbox' && activeEl.type !== 'button' && activeEl.type !== 'submit')) {
            return;
          }

          var now = Date.now();
          if (!this.pendingBatch) {
            this.pendingBatch = {
              restorations: [],
              scroll: { x: window.scrollX, y: window.scrollY },
              timestamp: now
            };
            this.stack.push(this.pendingBatch);
            
            var self = this;
            clearTimeout(this.batchTimer);
            this.batchTimer = setTimeout(function() {
              self.pendingBatch = null;
            }, 80);
          }
          
          this.pendingBatch.restorations.push(restoreFn);

          try {
            window.parent.postMessage({
              type: 'preview-history-changed',
              canGoBack: this.stack.length > 0,
              depth: this.stack.length
            }, '*');
          } catch(e) {}
        },
        back: function() {
          if (this.stack.length === 0) {
            try {
              window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
            } catch(e) {}
            return false;
          }

          var step = this.stack.pop();
          if (step && step.restorations && step.restorations.length > 0) {
            this.isRestoring = true;
            try {
              for (var i = step.restorations.length - 1; i >= 0; i--) {
                try {
                  step.restorations[i]();
                } catch(err) {}
              }
              if (step.scroll) {
                window.scrollTo({ left: step.scroll.x, top: step.scroll.y, behavior: 'smooth' });
              }
            } finally {
              var self = this;
              setTimeout(function() {
                self.isRestoring = false;
              }, 40);
            }

            try {
              window.parent.postMessage({
                type: 'preview-history-changed',
                canGoBack: this.stack.length > 0,
                depth: this.stack.length
              }, '*');
            } catch(e) {}
            return true;
          }
          return false;
        }
      };

      window.React.useState = function(initialState) {
        var result = origUseState.apply(this, arguments);
        var val = result[0];
        var setVal = result[1];

        var meta = hookMetaMap.get(setVal);
        if (!meta) {
          meta = {
            val: val,
            setVal: setVal,
            wrappedSetVal: function(nextVal) {
              if (history.isRestoring) {
                return meta.setVal(nextVal);
              }
              var prev = meta.val;
              var computedNext = (typeof nextVal === 'function') ? nextVal(prev) : nextVal;
              if (prev !== computedNext) {
                history.pushStep(function() {
                  meta.val = prev;
                  try {
                    meta.setVal(prev);
                  } catch(e) {}
                });
              }
              return meta.setVal(nextVal);
            }
          };
          hookMetaMap.set(setVal, meta);
        } else {
          meta.val = val;
        }

        return [val, meta.wrappedSetVal];
      };
    })();

    // Lucide icon SVG factory with common icon shapes
    window.__lucideIcon = function(name, defaultPath) {
      return function LucideIcon(props) {
        // The real icon from the lucide-react library loaded above; the hand-drawn shapes below are only a fallback.
        var library = window.LucideReact;
        var Real = !defaultPath && library && typeof name === 'string' ? (library[name] || library[name + 'Icon'] || library[String(name).replace(/Icon$/, '')]) : null;
        if (Real) return React.createElement(Real, props);
        var size = (props && props.size) || 20;
        var color = (props && props.color) || 'currentColor';
        var className = (props && props.className) || '';
        var strokeWidth = (props && props.strokeWidth) || 2;
        var fill = (props && props.fill) || 'none';

        // Predefined common SVGs for key icons
        var inner = defaultPath;
        if (!inner) {
          if (name === 'Play') inner = React.createElement('polygon', {points:'5 3 19 12 5 21 5 3'});
          else if (name === 'Star') inner = React.createElement('polygon', {points:'12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2'});
          else if (name === 'Heart') inner = React.createElement('path', {d:'M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z'});
          else if (name === 'Search') inner = React.createElement('g', null, React.createElement('circle', {cx:11,cy:11,r:8}), React.createElement('path', {d:'m21 21-4.3-4.3'}));
          else if (name === 'Flame' || name === 'Sparkles' || name === 'Zap') inner = React.createElement('polygon', {points:'13 2 3 14 12 14 11 22 21 10 12 10 13 2'});
          else if (name === 'Trophy') inner = React.createElement('path', {d:'M6 9H4.5a2.5 2.5 0 0 1 0-5H6m12 5h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.45 1-1 1H8c-.55 0-1 .45-1 1v1c0 .55.45 1 1 1h8c.55 0 1-.45 1-1v-1c0-.55-.45-1-1-1h-1c-.55 0-1-.45-1-1v-2.34M18 4H6v6a6 6 0 0 0 12 0V4Z'});
          else if (name === 'Gamepad2') inner = React.createElement('path', {d:'M6 11h4m-2-2v4m7-2h.01m2.99-2h.01M18 13h.01M14 6h-4a2 2 0 0 0-2 2l-4 7a2 2 0 0 0 1.7 3h12.6a2 2 0 0 0 1.7-3l-4-7a2 2 0 0 0-2-2Z'});
          else if (name === 'X') inner = React.createElement('path', {d:'M18 6 6 18M6 6l12 12'});
          else if (name === 'CheckCircle2' || name === 'Check') inner = React.createElement('path', {d:'M20 6 9 17l-5-5'});
          // Unknown icon and no library: keep the space, draw nothing (an empty circle looked like a broken bullet).
          else inner = null;
        }

        return React.createElement('svg', {
          width: size, height: size, viewBox: '0 0 24 24',
          fill: fill, stroke: color, strokeWidth: strokeWidth,
          strokeLinecap: 'round', strokeLinejoin: 'round',
          className: className, 'aria-label': name
        }, inner);
      };
    };

    window.onerror = function(msg, url, line, col, error) {
      var detail = error && (error.stack || error.message);
      window.parent.postMessage({type:'preview-error', error:{message: detail || String(msg), source: url || '', line: line, column: col}}, '*');
      return true;
    };

    window.addEventListener('unhandledrejection', function(e) {
      var reason = e.reason && (e.reason.stack || e.reason.message) || String(e.reason);
      window.parent.postMessage({type:'preview-error', error:{message: 'Unhandled promise: ' + reason}}, '*');
    });

    // Comprehensive Visual Inspector & Live Design Editor Engine
    var selectedVisualElement = null;
    var hoveredVisualElement = null;
    var veaveElementIdCounter = 1;

    // Elements rendered by React get their stable identity ID (same after re-renders and rebuilds); anything else
    // (an inserted badge, a duplicate) gets a counter ID.
    function ensureVeaveId(el) {
      if (!el) return '';
      var stable = window.__veaveIdentity ? window.__veaveIdentity.elementIdFor(el) : null;
      if (stable) {
        if (el.dataset.veaveId !== stable) el.dataset.veaveId = stable;
      } else if (!el.dataset.veaveId) {
        el.dataset.veaveId = 'vel-' + (veaveElementIdCounter++);
      }
      return el.dataset.veaveId;
    }

    function getElementPath(el) {
      var path = [];
      var curr = el;
      while (curr && curr !== document.body && curr.id !== 'root') {
        var name = curr.tagName.toLowerCase();
        if (curr.id) name += '#' + curr.id;
        path.unshift(name);
        curr = curr.parentElement;
      }
      return path;
    }

    // Where the element is written: the exact JSX position and the component whose JSX it is (from the identity
    // runtime). Without identity data (a document compiled before it existed) the nearest recorded position is used;
    // file names are never guessed from component names.
    function resolveElementSource(el, identity) {
      if (identity && identity.sourceFile) {
        return {
          componentName: '<' + (identity.ownerComponentName || identity.componentName || 'App') + ' />',
          sourceFile: identity.sourceFile,
          lineNumber: identity.sourceLine,
          exact: identity.sourceExact
        };
      }
      var located = el.closest ? el.closest('[data-veave-src]') : null;
      var parts = located ? String(located.getAttribute('data-veave-src')).split(':') : [];
      if (parts.length >= 3 && parts[0]) {
        return { componentName: '<App />', sourceFile: parts.slice(0, -2).join(':'), lineNumber: Number(parts[parts.length - 2]) || null, exact: false };
      }
      return { componentName: '<App />', sourceFile: 'src/App.jsx', lineNumber: null, exact: false };
    }

    function getEffectiveBgColor(el) {
      var curr = el;
      while (curr && curr !== document && curr.nodeType === 1) {
        var bg = window.getComputedStyle(curr).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          return bg;
        }
        curr = curr.parentElement;
      }
      return '#000000';
    }

    function extractComputedStyleMap(el) {
      if (!el) return {};
      var cs = window.getComputedStyle(el);
      var r = el.getBoundingClientRect();
      var effBg = getEffectiveBgColor(el);
      return {
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        fontStyle: cs.fontStyle,
        textDecorationLine: cs.textDecorationLine || cs.textDecoration,
        textAlign: cs.textAlign,
        color: cs.color,
        backgroundColor: cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent' ? cs.backgroundColor : effBg,
        opacity: cs.opacity,
        borderWidth: cs.borderWidth,
        borderStyle: cs.borderStyle,
        borderColor: cs.borderColor,
        borderRadius: cs.borderRadius,
        borderTopLeftRadius: cs.borderTopLeftRadius,
        borderTopRightRadius: cs.borderTopRightRadius,
        borderBottomRightRadius: cs.borderBottomRightRadius,
        borderBottomLeftRadius: cs.borderBottomLeftRadius,
        width: cs.width && cs.width !== 'auto' ? cs.width : Math.round(r.width) + 'px',
        height: cs.height && cs.height !== 'auto' ? cs.height : Math.round(r.height) + 'px',
        boxWidth: Math.round(r.width),
        boxHeight: Math.round(r.height),
        sizingW: 'fixed',
        sizingH: 'fixed',
        display: cs.display,
        position: cs.position,
        flexDirection: cs.flexDirection,
        justifyContent: cs.justifyContent,
        alignItems: cs.alignItems,
        flexWrap: cs.flexWrap,
        gap: cs.gap,
        paddingTop: cs.paddingTop || '0px',
        paddingRight: cs.paddingRight || '0px',
        paddingBottom: cs.paddingBottom || '0px',
        paddingLeft: cs.paddingLeft || '0px',
        marginTop: cs.marginTop || '0px',
        marginRight: cs.marginRight || '0px',
        marginBottom: cs.marginBottom || '0px',
        marginLeft: cs.marginLeft || '0px',
        objectFit: cs.objectFit || 'cover'
      };
    }

    function buildDOMTree(node, depth) {
      if (!node || node.nodeType !== 1) return null;
      if (node.id === 'root' && depth === 0) {
        var children = [];
        for (var i = 0; i < node.children.length; i++) {
          var c = buildDOMTree(node.children[i], depth + 1);
          if (c) children.push(c);
        }
        return {
          tagName: 'Page',
          elementId: 'root',
          children: children
        };
      }
      if (depth > 6) return null;
      var elId = ensureVeaveId(node);
      var tag = node.tagName.toLowerCase();
      var txt = (node.innerText || '').trim().slice(0, 30);
      var kids = [];
      for (var j = 0; j < node.children.length; j++) {
        var ch = buildDOMTree(node.children[j], depth + 1);
        if (ch) kids.push(ch);
      }
      return {
        tagName: tag,
        elementId: elId,
        text: kids.length === 0 ? txt : '',
        children: kids
      };
    }

    var inspectModeActive = true;
    try {
      window.parent.postMessage({ type: 'preview-inspect-ready', enabled: true }, '*');
    } catch(e) {}

    // Helper: Determine if an element or its ancestor is a real interactive element
    function findInteractiveTarget(el) {
      if (!el || el.nodeType !== 1) return null;
      var interactive = el.closest('button, a[href], input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick], [data-route], [data-navigate]');
      if (interactive) return interactive;
      try {
        var reactPropsKey = Object.keys(el).find(function(k) { return k.startsWith('__reactProps$'); });
        if (reactPropsKey && el[reactPropsKey]) {
          var props = el[reactPropsKey];
          if (props && (props.onClick || props.onChange || props.onSubmit || props.onKeyDown)) {
            return el;
          }
        }
      } catch (e) {}
      return null;
    }

    // Helper: Determine if an element is a generic structural container (div, span, section, article, etc.)
    function isStructuralLayoutElement(el) {
      if (!el || el.nodeType !== 1) return true;
      var tag = el.tagName.toLowerCase();
      var structuralTags = ['div', 'span', 'p', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside'];
      if (structuralTags.includes(tag)) {
        if (findInteractiveTarget(el)) return false;
        return true;
      }
      return false;
    }

    function handleLinkNavigation(anchor, e) {
      if (!anchor) return;
      var href = anchor.getAttribute('href');
      if (!href || href === '#') return;

      if (href.startsWith('#')) {
        e.preventDefault();
        var targetId = href.slice(1);
        var targetEl = document.getElementById(targetId);
        if (targetEl) {
          if (window.__veaveHistory) {
            var prevScroll = { x: window.scrollX, y: window.scrollY };
            window.__veaveHistory.pushStep(function() {
              window.scrollTo({ left: prevScroll.x, top: prevScroll.y, behavior: 'smooth' });
            });
          }
          targetEl.scrollIntoView({ behavior: 'smooth' });
        }
        return;
      }

      // A link to another website must never replace the preview itself (it would leave the app and look broken or blank):
      // it opens in a new tab, exactly like the published site's link would take the visitor away from the page.
      if (/^https?:/i.test(href) || href.indexOf('//') === 0) {
        try {
          var external = new URL(href, window.location.href);
          if (external.origin !== window.location.origin && !e.defaultPrevented && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            // Inside the studio the frame has no permission to open windows: the studio is asked to open the address.
            if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'studio-open-external', url: external.href }, '*');
            else window.open(external.href, '_blank', 'noopener');
          }
        } catch (err) {}
        return;
      }

      if (href.startsWith('/')) {
        e.preventDefault();
        try {
          history.pushState({ path: href }, '', href);
          window.dispatchEvent(new PopStateEvent('popstate', { state: { path: href } }));
        } catch(err) {}
        try {
          window.parent.postMessage({ type: 'preview-route-changed', route: href }, '*');
        } catch(err) {}
      }
    }

    try {
      var origPushState = history.pushState;
      history.pushState = function(state, title, url) {
        var ret = origPushState.apply(this, arguments);
        try {
          var targetRoute = (typeof url === 'string' && url) ? url : window.__veavePathname();
          window.parent.postMessage({ type: 'preview-route-changed', route: targetRoute }, '*');
        } catch(e) {}
        return ret;
      };

      var origReplaceState = history.replaceState;
      history.replaceState = function(state, title, url) {
        var ret = origReplaceState.apply(this, arguments);
        try {
          var targetRoute = (typeof url === 'string' && url) ? url : window.__veavePathname();
          window.parent.postMessage({ type: 'preview-route-changed', route: targetRoute }, '*');
        } catch(e) {}
        return ret;
      };

      window.addEventListener('popstate', function(e) {
        try {
          var r = (e.state && e.state.path) || window.__veavePathname() || '/';
          if (!window.__veaveRouteBack && window.__veaveHistory && typeof window.__veaveHistory.back === 'function') {
            window.__veaveHistory.back();
          }
          window.parent.postMessage({ type: 'preview-route-changed', route: r }, '*');
        } catch(e) {}
      });

      window.addEventListener('hashchange', function() {
        try {
          var h = window.location.hash || '/';
          window.parent.postMessage({ type: 'preview-route-changed', route: h }, '*');
        } catch(e) {}
      });
    } catch(err) {}

    // ---- Visual Edit: choose the element the user MEANS, label it, and describe it for the AI ----
    function veaveNorm(t) {
      return String(t || '').split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(9)).join(' ').trim();
    }
    function veaveRole(el) {
      var tag = el.tagName.toLowerCase();
      var cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : (el.className || '')).toLowerCase();
      if (tag === 'img' || tag === 'picture' || tag === 'svg') return 'Image';
      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') return 'Heading';
      if (tag === 'button' || cls.indexOf('btn') > -1 || cls.indexOf('button') > -1 || el.getAttribute('role') === 'button') return 'Button';
      if (tag === 'a') return 'Link';
      if (tag === 'nav') return 'Navigation';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return 'Input';
      if (tag === 'section' || tag === 'header' || tag === 'footer' || tag === 'main' || tag === 'aside' || tag === 'article') return tag === 'header' || tag === 'footer' ? (tag === 'header' ? 'Header' : 'Footer') : 'Section';
      if (cls.indexOf('card') > -1) return 'Card';
      if (tag === 'p' || tag === 'span' || tag === 'li' || tag === 'label' || tag === 'strong' || tag === 'em' || tag === 'small' || tag === 'blockquote') return 'Text';
      return 'Element';
    }
    // An inline wrapper that holds the WHOLE text of its parent (a span inside a heading) is not a separate design element.
    function pickMeaningfulTarget(el) {
      var inline = ',span,b,strong,i,em,small,mark,u,code,sup,sub,abbr,';
      var textParents = ',h1,h2,h3,h4,h5,h6,p,li,label,blockquote,a,button,figcaption,dt,dd,td,th,';
      var guard = 0;
      while (el && el.parentElement && guard < 4) {
        guard++;
        var tag = ',' + el.tagName.toLowerCase() + ',';
        var parent = el.parentElement;
        var ptag = ',' + parent.tagName.toLowerCase() + ',';
        if (inline.indexOf(tag) < 0) break;
        if (textParents.indexOf(ptag) < 0 && inline.indexOf(ptag) < 0) break;
        var own = veaveNorm(el.innerText || el.textContent);
        var whole = veaveNorm(parent.innerText || parent.textContent);
        if (own && own === whole) { el = parent; } else { break; }
      }
      return el;
    }
    function resolveSelectableTarget(el) {
      if (!el) return el;
      if (el instanceof SVGElement && el.tagName.toLowerCase() !== 'svg') {
        el = el.closest('svg') || el;
      }
      var interactiveParent = el.closest ? el.closest('button, a[href], [role="button"]') : null;
      if (interactiveParent && interactiveParent !== el) { el = interactiveParent; }
      if (el.tagName.toLowerCase() !== 'img') {
        var directImg = el.querySelector ? el.querySelector('img') : null;
        var textContent = veaveNorm(el.innerText || el.textContent);
        if (directImg && !textContent) {
          el = directImg;
        } else if (el.parentElement) {
          var siblingImg = el.parentElement.querySelector('img');
          var cs = window.getComputedStyle(el);
          if (siblingImg && (cs.position === 'absolute' || (typeof el.className === 'string' && el.className.indexOf('absolute') > -1)) && !textContent) {
            el = siblingImg;
          }
        }
      }
      return pickMeaningfulTarget(el);
    }
    var veaveHoverLabel = null;
    function showHoverLabel(el) {
      if (!veaveHoverLabel) {
        veaveHoverLabel = document.createElement('div');
        veaveHoverLabel.setAttribute('data-veave-overlay', 'true');
        veaveHoverLabel.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;background:#18181B;color:#fff;font:600 11px/1 Inter,system-ui,sans-serif;padding:4px 7px;border-radius:6px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.25);';
        document.body.appendChild(veaveHoverLabel);
      }
      var r = el.getBoundingClientRect();
      var owner = '';
      try {
        var cid = el.getAttribute('data-veave-cid');
        var cnode = cid && window.__veaveIdentity ? window.__veaveIdentity.node(cid) : null;
        if (cnode) owner = ' · ' + cnode.name;
      } catch (e) {}
      veaveHoverLabel.textContent = veaveRole(el) + owner + ' · ' + Math.round(r.width) + ' × ' + Math.round(r.height);
      var top = r.top - 24;
      if (top < 4) top = Math.min(r.top + 4, window.innerHeight - 24);
      veaveHoverLabel.style.top = top + 'px';
      veaveHoverLabel.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 150)) + 'px';
      veaveHoverLabel.style.display = 'block';
    }
    function hideHoverLabel() {
      if (veaveHoverLabel) veaveHoverLabel.style.display = 'none';
    }
    function veaveFingerprint(text) {
      var h = 5381;
      for (var i = 0; i < text.length; i++) { h = ((h << 5) + h + text.charCodeAt(i)) | 0; }
      return (h >>> 0).toString(36);
    }
    function describeNeighbours(el) {
      var parents = [];
      var p = el.parentElement;
      while (p && p !== document.body && p.id !== 'root' && parents.length < 3) {
        var pc = String(p.className && p.className.baseVal !== undefined ? p.className.baseVal : (p.className || '')).trim().split(' ').filter(Boolean).slice(0, 3).join('.');
        parents.push(p.tagName.toLowerCase() + (pc ? '.' + pc : ''));
        p = p.parentElement;
      }
      var children = [];
      for (var i = 0; i < el.children.length && children.length < 6; i++) {
        var c = el.children[i];
        children.push(c.tagName.toLowerCase() + (veaveNorm(c.innerText || c.textContent) ? ' "' + veaveNorm(c.innerText || c.textContent).slice(0, 30) + '"' : ''));
      }
      return { parents: parents, children: children, childCount: el.children.length };
    }
    function describeImage(el) {
      var img = el.tagName.toLowerCase() === 'img' ? el : el.querySelector('img');
      var cs = window.getComputedStyle(img || el);
      var info = {};
      if (img) {
        var src = img.currentSrc || img.getAttribute('src') || '';
        info.src = src.indexOf('data:') === 0 ? 'data-url' : src.slice(0, 200);
        info.alt = img.getAttribute('alt') || '';
        info.decorative = img.getAttribute('alt') === '';
        info.naturalWidth = img.naturalWidth;
        info.naturalHeight = img.naturalHeight;
        info.loaded = img.complete && img.naturalWidth > 0;
        var ir = img.getBoundingClientRect();
        info.renderedWidth = Math.round(ir.width);
        info.renderedHeight = Math.round(ir.height);
        info.objectFit = cs.objectFit;
        info.objectPosition = cs.objectPosition;
        if (img.parentElement) {
          var pr = img.parentElement.getBoundingClientRect();
          info.containerWidth = Math.round(pr.width);
          info.containerHeight = Math.round(pr.height);
        }
      }
      var bg = window.getComputedStyle(el).backgroundImage;
      if (bg && bg !== 'none') info.backgroundImage = bg.indexOf('data:') > -1 ? 'data-url' : bg.slice(0, 200);
      return info;
    }

    // scope.componentId: the user selected a whole component (it may render several elements), not one element.
    var selectedComponentScope = null;
    function selectionRect(el) {
      var box = selectedComponentScope && window.__veaveIdentity ? window.__veaveIdentity.rectOf(selectedComponentScope) : null;
      var r = box || el.getBoundingClientRect();
      return { top: r.top, left: r.left, width: r.width, height: r.height };
    }
    function describeIdentity(el) {
      try { return window.__veaveIdentity ? window.__veaveIdentity.describe(el) : null; } catch (e) { return null; }
    }
    function selectComponentById(componentId) {
      var api = window.__veaveIdentity;
      var els = api && componentId ? api.elementsOf(componentId) : [];
      if (!els.length) return false;
      notifySelected(els[0], { componentId: componentId });
      return true;
    }

    function notifySelected(el, scope) {
      if (!el || el === document.body || el.id === 'root') return;
      if (selectedVisualElement) {
        selectedVisualElement.classList.remove('veave-inspect-selected');
      }
      selectedVisualElement = el;
      el.classList.add('veave-inspect-selected');

      var tag = el.tagName.toLowerCase();
      var text = (el.innerText || el.textContent || '').trim();
      var cls = String(el.className || '').replace('veave-inspect-selected','').replace('veave-inspect-highlight','').trim();
      var elId = ensureVeaveId(el);
      var identity = describeIdentity(el);
      var componentNode = scope && scope.componentId && window.__veaveIdentity ? window.__veaveIdentity.node(scope.componentId) : null;
      selectedComponentScope = componentNode ? componentNode.id : null;
      var r = selectionRect(el);
      var path = getElementPath(el);
      var computedMap = extractComputedStyleMap(el);
      var sourceInfo = resolveElementSource(el, identity);
      if (componentNode && componentNode.type === 'component') {
        // A whole component is written where it is defined; where it is used is reported separately.
        sourceInfo = { componentName: '<' + componentNode.name + ' />', sourceFile: componentNode.filePath, lineNumber: componentNode.line, exact: true };
      }

      var subImg = tag === 'img' ? el : el.querySelector('img');
      var imgSrc = (el.getAttribute && el.getAttribute('src')) || (subImg && subImg.getAttribute('src')) || (el.src || (subImg && subImg.src)) || '';
      var imgAlt = (el.getAttribute && el.getAttribute('alt')) || (subImg && subImg.getAttribute('alt')) || '';
      var subAnchor = tag === 'a' ? el : (el.closest('a') || el.querySelector('a'));
      var linkHref = (el.getAttribute && el.getAttribute('href')) || (subAnchor && subAnchor.getAttribute('href')) || '';

      window.parent.postMessage({
        type: 'visual-element-selected',
        element: {
          tagName: tag,
          text: text,
          className: cls,
          id: el.id || '',
          elementId: elId,
          selector: tag + (el.id ? '#' + el.id : (cls ? '.' + cls.split(' ')[0] : '')),
          elementPath: path,
          role: veaveRole(el),
          size: { width: Math.round(r.width), height: Math.round(r.height) },
          route: (window.__veavePathname && window.__veavePathname()) || '/',
          fingerprint: veaveFingerprint(tag + '|' + cls + '|' + text.slice(0, 60) + '|' + path.join('>')),
          parents: describeNeighbours(el).parents,
          children: describeNeighbours(el).children,
          childCount: describeNeighbours(el).childCount,
          responsiveClasses: cls.split(' ').filter(function(c) { return /^(sm|md|lg|xl|2xl):/.test(c); }).slice(0, 12),
          imageInfo: (tag === 'img' || subImg || (window.getComputedStyle(el).backgroundImage || 'none') !== 'none') ? describeImage(el) : undefined,
          sourceComponent: sourceInfo.componentName,
          sourceFile: sourceInfo.sourceFile,
          sourceLine: sourceInfo.lineNumber,
          sourceColumn: identity && !componentNode ? identity.sourceColumn : null,
          sourceExact: Boolean(sourceInfo.exact),
          selectionScope: componentNode ? 'component' : 'element',
          componentId: componentNode ? componentNode.id : (identity && identity.componentId) || null,
          componentName: componentNode ? componentNode.name : (identity && identity.componentName) || null,
          componentKind: componentNode ? componentNode.kind : (identity && identity.componentKind) || null,
          componentFile: componentNode ? componentNode.filePath : (identity && identity.componentFile) || null,
          componentLine: componentNode ? componentNode.line : (identity && identity.componentLine) || null,
          componentUsageFile: componentNode ? (componentNode.usage && componentNode.usage.fileName) || null : (identity && identity.componentUsageFile) || null,
          componentUsageLine: componentNode ? (componentNode.usage && componentNode.usage.lineNumber) || null : (identity && identity.componentUsageLine) || null,
          componentDomIds: componentNode ? componentNode.domIds : (identity && identity.componentDomIds) || [],
          componentParentId: componentNode ? componentNode.parentId : (identity && identity.componentParentId) || null,
          ownerComponentId: identity ? identity.ownerComponentId : null,
          ownerComponentName: identity ? identity.ownerComponentName : null,
          isComponentRoot: identity ? identity.isComponentRoot : false,
          pageId: identity ? identity.pageId : 'page:' + ((window.__veavePathname && window.__veavePathname()) || '/'),
          pageComponentId: identity ? identity.pageComponentId : null,
          sectionId: componentNode ? componentNode.sectionId : (identity && identity.sectionId) || null,
          sectionName: identity ? identity.sectionName : null,
          sectionKind: identity ? identity.sectionKind : null,
          componentPath: identity ? identity.componentPath : [],
          componentTrail: identity ? identity.componentTrail : '',
          rect: r,
          isImage: tag === 'img' || Boolean(imgSrc) || Boolean(subImg),
          attributes: {
            src: imgSrc,
            alt: imgAlt,
            href: linkHref,
            placeholder: (el.getAttribute && el.getAttribute('placeholder')) || ''
          },
          computedStyles: computedMap
        }
      }, '*');
    }

    var isScrollingPreview = false;
    var scrollPreviewTimer = null;

    // Hover highlighting: only active in Edit Mode and not while actively scrolling
    window.addEventListener('mouseover', function(e) {
      if (!inspectModeActive || document.body.dataset.veaveInspect === 'false' || isScrollingPreview) return;
      if (e.target && e.target.closest && e.target.closest('[data-veave-audio]')) return;
      var el = e.target;
      if (!el || el === document.body || el.id === 'root' || (el.getAttribute && el.getAttribute('data-veave-overlay'))) return;
      el = resolveSelectableTarget(el);

      if (hoveredVisualElement && hoveredVisualElement !== el) {
        hoveredVisualElement.classList.remove('veave-inspect-highlight');
      }
      hoveredVisualElement = el;
      el.classList.add('veave-inspect-highlight');
      showHoverLabel(el);

      var r = el.getBoundingClientRect();
      var elId = ensureVeaveId(el);
      window.parent.postMessage({
        type: 'visual-element-hovered',
        element: {
          tagName: el.tagName.toLowerCase(),
          text: (el.innerText || el.textContent || '').trim().slice(0, 40),
          elementId: elId,
          componentId: el.getAttribute('data-veave-cid') || null,
          rect: { top: r.top, left: r.left, width: r.width, height: r.height }
        }
      }, '*');
    }, false);

    window.addEventListener('mouseout', function(e) {
      if (e.target && e.target.classList) {
        e.target.classList.remove('veave-inspect-highlight');
      }
      if (hoveredVisualElement) hoveredVisualElement.classList.remove('veave-inspect-highlight');
      hideHoverLabel();
    }, false);

    // Main Click Handler: Mode-aware
    // NORMAL/PREVIEW MODE: 100% native website interaction (links navigate, buttons click, dropdowns toggle)
    // EDIT MODE: Every element is clickable and selectable for visual inspection and editing!
    window.addEventListener('click', function(e) {
      var el = e.target;
      if (!el) return;
      if (el.closest && el.closest('[data-veave-audio]')) return; // the visitor's audio choice works in every mode, it is not content to edit

      // When clicking empty background outside elements, deselect in Edit Mode
      if (el === document.body || el.id === 'root') {
        if (inspectModeActive && document.body.dataset.veaveInspect !== 'false') {
          if (selectedVisualElement) {
            selectedVisualElement.classList.remove('veave-inspect-selected');
            selectedVisualElement = null;
          }
          window.parent.postMessage({ type: 'clear-inspect-selection' }, '*');
        }
        return;
      }

      // 1. NORMAL/PREVIEW MODE:
      // Return immediately with zero click interception.
      // Anchor links navigate (/about, #section, external), buttons trigger onClick, dropdowns toggle, forms submit.
      if (!inspectModeActive || document.body.dataset.veaveInspect === 'false') {
        if (window.__veaveTextEditHandles && !e.ctrlKey && !e.metaKey && window.__veaveTextEditHandles(el)) {
          return;
        }
        var anchor = el.closest ? el.closest('a') : null;
        if (anchor) {
          handleLinkNavigation(anchor, e);
        }

        var navTarget = el.closest ? el.closest('[data-route], [data-page], [data-nav], [data-tab], [data-view]') : null;
        if (navTarget) {
          var btnRoute = navTarget.getAttribute('data-route') || 
                         navTarget.getAttribute('data-page') || 
                         navTarget.getAttribute('data-nav') || 
                         navTarget.getAttribute('data-tab') ||
                         navTarget.getAttribute('data-view');
          if (btnRoute && btnRoute !== '/' && btnRoute !== 'home' && btnRoute !== 'Main Portal') {
            try {
              var formattedRoute = (btnRoute.startsWith('/') || btnRoute.startsWith('#')) ? btnRoute : ('/' + btnRoute);
              window.parent.postMessage({ type: 'preview-route-changed', route: formattedRoute }, '*');
            } catch(e) {}
          }
        }
        return;
      }

      // 2. EDIT MODE:
      // If Ctrl or Cmd key is pressed, bypass selection to interact directly with the website
      if (e.ctrlKey || e.metaKey) {
        return;
      }

      // In Edit Mode, prevent default navigation/submission so user can inspect and edit the element safely
      e.preventDefault();
      e.stopPropagation();

      // Pick the element the user means: not a bare <path>, not a span that only wraps a heading's text, a button rather than its icon.
      el = resolveSelectableTarget(el);

      // Alt+click selects the whole React component the element belongs to (all of its root elements).
      if (e.altKey) {
        var clickedIdentity = describeIdentity(el);
        if (clickedIdentity && clickedIdentity.componentId && selectComponentById(clickedIdentity.componentId)) return;
      }

      // In Edit Mode, EVERY element clicked is selectable and editable:
      // headings, paragraphs, spans, badges, buttons, links, images, cards, divs, sections, lists, etc.
      notifySelected(el);
    }, true);

    // When scrolling down, dismiss the clicked box and hover highlights so they NEVER follow or come down!
    // It cleanly waits until the next element is clicked.
    window.addEventListener('scroll', function() {
      isScrollingPreview = true;
      clearTimeout(scrollPreviewTimer);
      scrollPreviewTimer = setTimeout(function() {
        isScrollingPreview = false;
      }, 150);

      if (selectedVisualElement) {
        selectedVisualElement.classList.remove('veave-inspect-selected');
        selectedVisualElement = null;
        try {
          window.parent.postMessage({ type: 'clear-inspect-selection' }, '*');
        } catch(e) {}
      }

      if (hoveredVisualElement) {
        hoveredVisualElement.classList.remove('veave-inspect-highlight');
        hoveredVisualElement = null;
      }
      hideHoverLabel();
    }, { passive: true });

    window.addEventListener('resize', function() {
      if (selectedVisualElement) {
        window.parent.postMessage({
          type: 'visual-element-rect-updated',
          rect: selectionRect(selectedVisualElement)
        }, '*');
      }
    }, { passive: true });

    // Double-click inline text editing: ONLY active in Edit Mode on textual elements
    window.addEventListener('dblclick', function(e) {
      if (!inspectModeActive || document.body.dataset.veaveInspect === 'false') return;
      var el = e.target;
      if (!el || el === document.body || el.id === 'root') return;
      if (el instanceof SVGElement) return;

      var tag = el.tagName.toLowerCase();
      var allowedTextTags = [
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 
        'p', 'span', 'label', 'button', 'a', 
        'li', 'td', 'th', 'blockquote', 'div', 
        'strong', 'b', 'em', 'i', 'small', 'caption', 'summary'
      ];
      if (!allowedTextTags.includes(tag)) return;
      if ((tag === 'div' || tag === 'section') && el.children && el.children.length > 2) return;

      e.preventDefault();
      e.stopPropagation();

      var prevOutline = el.style.outline;
      el.contentEditable = "true";
      el.style.outline = "2px solid #52525B";
      el.focus();
      var originalText = (el.innerText || el.textContent || '').trim();

      function onFinish() {
        el.contentEditable = "false";
        el.style.outline = prevOutline;
        el.removeEventListener('blur', onFinish);
        el.removeEventListener('keydown', onKeyDown);
        var newText = (el.innerText || el.textContent || '').trim();
        if (newText !== originalText) {
          window.parent.postMessage({
            type: 'visual-text-edited',
            oldText: originalText,
            newText: newText,
            elementId: el.getAttribute('data-veave-id')
          }, '*');
        }
      }

      function onKeyDown(evt) {
        if (evt.key === 'Enter' && !evt.shiftKey) {
          evt.preventDefault();
          el.blur();
        } else if (evt.key === 'Escape') {
          el.innerText = originalText;
          el.blur();
        }
      }

      el.addEventListener('blur', onFinish);
      el.addEventListener('keydown', onKeyDown);
    }, true);

    function applyLiveStyle(el, prop, value) {
      if (!el || !prop) return;
      try {
        el.style[prop] = value;
        var kebab = prop.replace(/([A-Z])/g, '-$1').toLowerCase();
        el.style.setProperty(kebab, value, 'important');

        var cl = Array.from(el.classList || []);

        // Strip conflicting Tailwind classes to guarantee 100% instant live visual reflection
        if (prop === 'color') {
          cl.forEach(function(c) {
            if (/^text-(zinc|gray|neutral|slate|red|blue|indigo|purple|amber|emerald|rose|green|yellow|orange|cyan|white|black)(-\d+)?$/.test(c)) {
              el.classList.remove(c);
            }
          });
        } else if (prop === 'backgroundColor') {
          cl.forEach(function(c) {
            if (/^bg-(zinc|gray|neutral|slate|red|blue|indigo|purple|amber|emerald|rose|green|yellow|orange|cyan|white|black)(-\d+)?$/.test(c)) {
              el.classList.remove(c);
            }
          });
        } else if (prop === 'fontSize') {
          cl.forEach(function(c) {
            if (/^text-(xs|sm|base|lg|xl|2xl|3xl|4xl|5xl|6xl|7xl|8xl|9xl)$/.test(c)) {
              el.classList.remove(c);
            }
          });
        } else if (prop === 'fontWeight') {
          cl.forEach(function(c) {
            if (/^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/.test(c)) {
              el.classList.remove(c);
            }
          });
        } else if (prop === 'fontStyle') {
          cl.forEach(function(c) {
            if (/^(italic|not-italic)$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'textDecorationLine' || prop === 'textDecoration') {
          cl.forEach(function(c) {
            if (/^(underline|overline|line-through|no-underline)$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'textTransform') {
          cl.forEach(function(c) {
            if (/^(uppercase|lowercase|capitalize|normal-case)$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'textAlign') {
          cl.forEach(function(c) {
            if (/^text-(left|center|right|justify)$/.test(c)) {
              el.classList.remove(c);
            }
          });
        } else if (prop === 'width') {
          cl.forEach(function(c) {
            if (/^w-/.test(c) || /^max-w-/.test(c)) el.classList.remove(c);
          });
          if (value === 'fit-content' || value === 'auto') {
            el.style.setProperty('max-width', 'none', 'important');
            el.style.setProperty('min-width', '0', 'important');
          }
        } else if (prop === 'height') {
          cl.forEach(function(c) {
            if (/^h-/.test(c) || /^max-h-/.test(c)) el.classList.remove(c);
          });
          if (value === 'fit-content' || value === 'auto') {
            el.style.setProperty('max-height', 'none', 'important');
            el.style.setProperty('min-height', '0', 'important');
          }
        } else if (prop.startsWith('padding')) {
          cl.forEach(function(c) {
            if (/^p[trblxy]?-/.test(c) || /^p-/.test(c)) el.classList.remove(c);
          });
        } else if (prop.startsWith('margin')) {
          cl.forEach(function(c) {
            if (/^m[trblxy]?-/.test(c) || /^m-/.test(c)) el.classList.remove(c);
          });
        } else if (prop.startsWith('border') && prop.includes('Radius')) {
          cl.forEach(function(c) {
            if (/^rounded(-[a-z0-9]+)?$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'borderWidth' || prop === 'borderStyle' || prop === 'borderColor') {
          cl.forEach(function(c) {
            if (/^border(-[a-z0-9]+)?$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'display') {
          cl.forEach(function(c) {
            if (/^(block|inline-block|inline|flex|inline-flex|grid|inline-grid|hidden)$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'flexDirection') {
          cl.forEach(function(c) {
            if (/^flex-(row|col|row-reverse|col-reverse)$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'gap') {
          cl.forEach(function(c) {
            if (/^gap(-[a-z0-9]+)?$/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'alignItems') {
          cl.forEach(function(c) {
            if (/^items-/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'justifyContent') {
          cl.forEach(function(c) {
            if (/^justify-/.test(c)) el.classList.remove(c);
          });
        } else if (prop === 'opacity') {
          cl.forEach(function(c) {
            if (/^opacity-/.test(c)) el.classList.remove(c);
          });
        }
      } catch (e) {
        try { el.style[prop] = value; } catch (e2) {}
      }
    }

    // Inbound message listeners for Real-time Visual Editing
    window.addEventListener('message', function(event) {
      if (!event.data) return;

      if (event.data.type === 'toggle-inspect-mode') {
        inspectModeActive = Boolean(event.data.enabled);
        document.body.dataset.veaveInspect = inspectModeActive ? 'true' : 'false';
        if (!inspectModeActive && selectedVisualElement) {
          selectedVisualElement.classList.remove('veave-inspect-selected');
          selectedVisualElement = null;
        }
        if (!inspectModeActive) hideHoverLabel();
        if (!inspectModeActive && hoveredVisualElement) {
          hoveredVisualElement.classList.remove('veave-inspect-highlight');
          hoveredVisualElement = null;
        }
      } else if (event.data.type === 'clear-inspect-selection') {
        if (selectedVisualElement) {
          selectedVisualElement.classList.remove('veave-inspect-selected');
          selectedVisualElement = null;
        }
        if (hoveredVisualElement) {
          hoveredVisualElement.classList.remove('veave-inspect-highlight');
          hoveredVisualElement = null;
        }
      } else if (event.data.type === 'preview-scroll-to-section') {
        // The studio's Content column asks to bring one section of this page into view.
        try {
          var norm = function(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); };
          var qs = function(x) { return document.querySelector(x); };
          var lbl = norm(event.data.label);
          var found = null;
          // The page's own element id (when the section has one) is the exact target; names are only the fallback.
          if (event.data.domId) found = document.getElementById(event.data.domId);
          if (!found && (lbl === 'navigation' || lbl === 'navbar' || lbl === 'nav' || lbl === 'header')) found = qs('nav') || qs('header');
          else if (!found && lbl.indexOf('footer') === 0) found = qs('footer');
          else if (!found && lbl.indexOf('hero') === 0) found = qs('[id*=hero i],[class*=hero i]') || qs('main section') || qs('section') || qs('h1');
          if (!found && lbl) {
            var cands = document.querySelectorAll('h1,h2,h3,h4,section,[id],[aria-label]');
            for (var pass = 0; pass < 2 && !found; pass++) {
              for (var ci = 0; ci < cands.length && !found; ci++) {
                var c = cands[ci];
                var cn = norm(/^H[1-4]$/.test(c.tagName) ? c.textContent : (c.getAttribute('aria-label') || c.id));
                if (cn && (pass === 0 ? cn === lbl : (cn.length > 2 && (cn.indexOf(lbl) > -1 || lbl.indexOf(cn) > -1)))) found = c;
              }
            }
            if (!found) found = qs('[id*="' + lbl.split(' ').join('-') + '" i]') || qs('[class*="' + lbl.split(' ').join('-') + '" i]');
          }
          if (found) {
            var tgt = (/^H[1-4]$/.test(found.tagName) && found.closest('section')) || found;
            tgt.scrollIntoView({ behavior: 'smooth', block: 'start' });
            var oldOutline = tgt.style.outline, oldOffset = tgt.style.outlineOffset;
            tgt.style.outline = '2px solid #5E7B5F';
            tgt.style.outlineOffset = '-2px';
            setTimeout(function() { tgt.style.outline = oldOutline; tgt.style.outlineOffset = oldOffset; }, 1400);
          }
        } catch (e) {}
      } else if (event.data.type === 'preview-restore-route') {
        // The preview was rebuilt (e.g. while the site is still being created); keep the page the user was on.
        try {
          var restoreRoute = event.data.route || '/';
          if (restoreRoute !== window.__veavePathname()) {
            // Showing a page is not "going back": without this flag the popstate below stepped the page back (usually to Home).
            window.__veaveRouteBack = true;
            try {
              window.history.replaceState({ path: restoreRoute }, '', restoreRoute);
              window.dispatchEvent(new PopStateEvent('popstate', { state: { path: restoreRoute } }));
            } finally {
              window.__veaveRouteBack = false;
            }
          }
        } catch (e) {}
      } else if (event.data.type === 'preview-navigate-back') {
        var targetRoute = event.data.route || '/';
        // The studio owns the list of visited pages, so going back means: show the page it names.
        // (Never history.back(): the iframe shares the tab's history, so that could leave the studio.)
        if (targetRoute !== window.__veavePathname()) {
          try {
            window.__veaveRouteBack = true;
            window.history.replaceState({ path: targetRoute }, '', targetRoute);
            window.dispatchEvent(new PopStateEvent('popstate', { state: { path: targetRoute } }));
            window.scrollTo(0, 0);
          } catch (e) {}
          window.__veaveRouteBack = false;
        } else {
          var restored = false;
          if (window.__veaveHistory && typeof window.__veaveHistory.back === 'function') {
            restored = window.__veaveHistory.back();
          }
          if (!restored) {
            try { window.scrollTo({ top: 0, left: 0, behavior: 'smooth' }); } catch (e) {}
          }
        }

        try {
          window.dispatchEvent(new CustomEvent('veave-navigate', { detail: { route: targetRoute } }));
        } catch (e3) {}
        try {
          window.parent.postMessage({ type: 'preview-route-changed', route: targetRoute }, '*');
        } catch (postErr) {}
      } else if (event.data.type === 'apply-visual-style') {
        var target = selectedVisualElement;
        if (event.data.elementId) {
          var found = document.querySelector('[data-veave-id="' + event.data.elementId + '"]');
          if (found) target = found;
        }
        if (target) {
          if (event.data.property) {
            if (event.data.value === undefined || event.data.value === null || event.data.value === '') {
              target.style.removeProperty(event.data.property);
              var kebab = event.data.property.replace(/([A-Z])/g, '-$1').toLowerCase();
              target.style.removeProperty(kebab);
            } else {
              applyLiveStyle(target, event.data.property, event.data.value);
            }
          }
          if (event.data.styles) {
            for (var k in event.data.styles) {
              if (event.data.styles[k] === undefined || event.data.styles[k] === null || event.data.styles[k] === '') {
                target.style.removeProperty(k);
                var kebabK = k.replace(/([A-Z])/g, '-$1').toLowerCase();
                target.style.removeProperty(kebabK);
              } else {
                applyLiveStyle(target, k, event.data.styles[k]);
              }
            }
          }
          // Refresh selection rect
          var r = target.getBoundingClientRect();
          window.parent.postMessage({
            type: 'visual-element-rect-updated',
            rect: { top: r.top, left: r.left, width: r.width, height: r.height }
          }, '*');
        }
      } else if (event.data.type === 'apply-visual-text') {
        var target = selectedVisualElement;
        if (event.data.elementId) {
          var found = document.querySelector('[data-veave-id="' + event.data.elementId + '"]');
          if (found) target = found;
        }
        if (target) {
          var textSpan = target.querySelector('span:not(.veave-badge), p, strong, em, b');
          if (textSpan && textSpan.childNodes.length <= 1) {
            textSpan.textContent = event.data.text;
          } else {
            var textNodeFound = false;
            for (var tn = 0; tn < target.childNodes.length; tn++) {
              if (target.childNodes[tn].nodeType === 3 && target.childNodes[tn].nodeValue.trim().length > 0) {
                target.childNodes[tn].nodeValue = event.data.text;
                textNodeFound = true;
                break;
              }
            }
            if (!textNodeFound) {
              var allKids = target.querySelectorAll('*');
              for (var dk = 0; dk < allKids.length; dk++) {
                var kidTag = allKids[dk].tagName.toLowerCase();
                if (kidTag !== 'svg' && kidTag !== 'path' && allKids[dk].childNodes.length === 1 && allKids[dk].childNodes[0].nodeType === 3) {
                  allKids[dk].textContent = event.data.text;
                  textNodeFound = true;
                  break;
                }
              }
            }
            if (!textNodeFound) {
              target.textContent = event.data.text;
            }
          }
          var r = target.getBoundingClientRect();
          window.parent.postMessage({
            type: 'visual-element-rect-updated',
            rect: { top: r.top, left: r.left, width: r.width, height: r.height }
          }, '*');
        }
      } else if (event.data.type === 'apply-visual-attribute') {
        var target = selectedVisualElement;
        if (event.data.elementId) {
          var found = document.querySelector('[data-veave-id="' + event.data.elementId + '"]');
          if (found) target = found;
        }
        if (target) {
          target.setAttribute(event.data.attr, event.data.value);
          if (event.data.attr === 'src') {
            if (target.tagName.toLowerCase() === 'img') {
              target.src = event.data.value;
            } else {
              var subImg = target.querySelector('img');
              if (subImg) {
                subImg.src = event.data.value;
                subImg.setAttribute('src', event.data.value);
              }
            }
          }
          if (event.data.attr === 'href') {
            target.href = event.data.value;
            if (target.tagName.toLowerCase() !== 'a') {
              var subA = target.querySelector('a') || target.closest('a');
              if (subA) {
                subA.href = event.data.value;
                subA.setAttribute('href', event.data.value);
              }
            }
          }
          if (event.data.attr === 'alt') {
            target.alt = event.data.value;
            if (target.tagName.toLowerCase() !== 'img') {
              var subImg = target.querySelector('img');
              if (subImg) subImg.alt = event.data.value;
            }
          }
          var r = target.getBoundingClientRect();
          window.parent.postMessage({
            type: 'visual-element-rect-updated',
            rect: { top: r.top, left: r.left, width: r.width, height: r.height }
          }, '*');
        }
      } else if (event.data.type === 'delete-visual-element') {
        var target = selectedVisualElement;
        if (event.data.elementId) {
          var found = document.querySelector('[data-veave-id="' + event.data.elementId + '"]');
          if (found) target = found;
        }
        if (target) {
          target.style.display = 'none';
          target.dataset.veaveDeleted = 'true';
          if (selectedVisualElement === target) {
            selectedVisualElement.classList.remove('veave-inspect-selected');
            selectedVisualElement = null;
          }
        }
      } else if (event.data.type === 'restore-visual-element') {
        if (event.data.elementId) {
          var found = document.querySelector('[data-veave-id="' + event.data.elementId + '"]');
          if (found) {
            found.style.display = '';
            delete found.dataset.veaveDeleted;
            found.click();
          }
        }
      } else if (event.data.type === 'duplicate-visual-element') {
        var target = selectedVisualElement;
        if (event.data.elementId) {
          var found = document.querySelector('[data-veave-id="' + event.data.elementId + '"]');
          if (found) target = found;
        }
        if (target && target.parentElement) {
          var clone = target.cloneNode(true);
          delete clone.dataset.veaveId;
          ensureVeaveId(clone);
          target.parentElement.insertBefore(clone, target.nextSibling);
        }
      } else if (event.data.type === 'select-parent-element') {
        if (selectedVisualElement && selectedVisualElement.parentElement && selectedVisualElement.parentElement !== document.body && selectedVisualElement.parentElement.id !== 'root') {
          notifySelected(selectedVisualElement.parentElement);
        }
      } else if (event.data.type === 'select-ancestor-tag') {
        if (selectedVisualElement && event.data.tag) {
          var targetTag = String(event.data.tag).toLowerCase().split('#')[0].split('.')[0].trim();
          var curr = selectedVisualElement.parentElement;
          while (curr && curr !== document.body && curr.id !== 'root') {
            if (curr.tagName && curr.tagName.toLowerCase() === targetTag) {
              notifySelected(curr);
              break;
            }
            curr = curr.parentElement;
          }
        }
      } else if (event.data.type === 'select-visual-element-by-id') {
        var node = document.querySelector('[data-veave-id="' + event.data.elementId + '"]');
        if (node) {
          notifySelected(node);
        }
      } else if (event.data.type === 'select-component') {
        // Select a component (or section) from the registry by its stable ID.
        selectComponentById(event.data.componentId);
      } else if (event.data.type === 'select-parent-component') {
        // One level up the component tree, never a DOM parent that belongs to the same component.
        var api = window.__veaveIdentity;
        if (api && selectedVisualElement) {
          var current = selectedComponentScope ? api.node(selectedComponentScope) : null;
          var startId = current ? current.parentId : (describeIdentity(selectedVisualElement) || {}).componentId;
          for (var hops = 0; startId && hops < 50; hops++) {
            if (selectComponentById(startId)) break;
            var up = api.node(startId);
            startId = up ? up.parentId : null;
          }
        }
      } else if (event.data.type === 'request-component-registry') {
        if (window.__veaveIdentity) window.__veaveIdentity.publish();
      } else if (event.data.type === 'insert-visual-badge') {
        var target = selectedVisualElement;
        var badgeText = event.data.text || 'NEW';
        var badgeColor = event.data.color || 'indigo';
        var colorClasses = {
          indigo: 'bg-[#6366F1]/20 text-[#818cf8] border border-[#6366F1]/40',
          emerald: 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40',
          amber: 'bg-amber-500/20 text-amber-400 border border-amber-500/40',
          rose: 'bg-rose-500/20 text-rose-400 border border-rose-500/40',
          zinc: 'bg-zinc-800 text-zinc-300 border border-zinc-700'
        };
        var cls = colorClasses[badgeColor] || colorClasses.indigo;

        var badge = document.createElement('span');
        badge.className = 'inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold tracking-wide select-none cursor-pointer relative z-20 shadow-xs transition-all ' + cls;
        badge.style.display = 'inline-flex';
        badge.style.margin = '4px 6px';
        badge.style.verticalAlign = 'middle';
        badge.innerText = badgeText;
        if (event.data.badgeId) {
          badge.dataset.veaveId = event.data.badgeId;
        } else {
          ensureVeaveId(badge);
        }

        if (target && target.parentElement) {
          var tag = target.tagName.toLowerCase();
          if (['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'span', 'label', 'a'].includes(tag)) {
            // Insert adjacent to text element with spacing
            target.parentElement.insertBefore(badge, target.nextSibling);
          } else if (tag === 'button') {
            target.appendChild(badge);
          } else {
            // Container element: find heading or insert with margin so it never overlaps absolute overlays
            var heading = target.querySelector('h1, h2, h3, h4, h5, h6, p');
            if (heading && heading.parentElement) {
              heading.parentElement.insertBefore(badge, heading);
            } else {
              target.appendChild(badge);
            }
          }
        } else {
          // No selection: safely insert into hero / main content area without touching fixed navbar
          var rootEl = document.getElementById('root');
          var mainArea = (rootEl && (rootEl.querySelector('[data-section="hero"]') || rootEl.querySelector('#hero') || rootEl.querySelector('main') || rootEl.querySelector('#root > div > div') || rootEl.querySelector('#root > div'))) || document.body;
          var heroHeading = mainArea.querySelector('h1, h2, p');
          if (heroHeading && heroHeading.parentElement) {
            heroHeading.parentElement.insertBefore(badge, heroHeading);
          } else {
            mainArea.appendChild(badge);
          }
        }

        setTimeout(function() {
          badge.click();
        }, 50);
      } else if (event.data.type === 'insert-visual-element') {
        var target = selectedVisualElement;
        var elType = event.data.elementType || 'badge';
        var newEl = document.createElement(elType === 'button' ? 'button' : 'div');
        if (elType === 'button') {
          newEl.className = 'px-4 py-2 bg-zinc-600 hover:bg-zinc-700 text-white rounded-xl text-xs font-bold transition-all shadow-sm cursor-pointer';
          newEl.innerText = event.data.text || 'Action Button';
        } else {
          newEl.className = 'p-4 rounded-xl border border-zinc-200 bg-white shadow-2xs';
          newEl.innerText = event.data.text || 'Container Box';
        }
        ensureVeaveId(newEl);
        if (target && target.parentElement) {
          target.parentElement.insertBefore(newEl, target.nextSibling);
        } else {
          var rootEl = document.getElementById('root');
          (rootEl || document.body).appendChild(newEl);
        }
        setTimeout(function() { newEl.click(); }, 50);
      } else if (event.data.type === 'request-dom-tree') {
        var rootEl = document.getElementById('root');
        if (rootEl) {
          var tree = buildDOMTree(rootEl, 0);
          window.parent.postMessage({
            type: 'dom-tree-ready',
            tree: tree ? [tree] : []
          }, '*');
        }
      }
    });
  <\/script>

  ${fileScripts}

  <script type="text/babel" data-presets="react,typescript">
    try {
      var App = window.__require('src/App') || window.__require('App') || window.__require('src/App.jsx');
      var AppComponent = App && (App.default || App);
      if (AppComponent) {
        var root = ReactDOM.createRoot(document.getElementById('root'));

        class ErrorBoundary extends React.Component {
          constructor(props) { super(props); this.state = { hasError: false, error: null }; }
          static getDerivedStateFromError(error) { return { hasError: true, error }; }
          componentDidCatch(error) {
            window.parent.postMessage({type:'preview-error', error:{message: error.message}}, '*');
          }
          render() {
            if (this.state.hasError) {
              return React.createElement('div', {
                style:{padding:'24px',color:'#ef4444',fontFamily:'monospace',fontSize:'14px',background:'#18181b',minHeight:'100vh'}
              }, React.createElement('h2', {style:{marginBottom:'8px'}}, 'Render Error'),
                 React.createElement('pre', {style:{whiteSpace:'pre-wrap',color:'#a1a1aa'}}, this.state.error?.message));
            }
            return this.props.children;
          }
        }

        var applicationElement = React.createElement(AppComponent);
        if (window.__usesReactRouter && window.ReactRouterDOM && window.ReactRouterDOM.BrowserRouter) {
          applicationElement = React.createElement(window.ReactRouterDOM.BrowserRouter, null, applicationElement);
        }
        root.render(
          React.createElement(ErrorBoundary, null,
            applicationElement
          )
        );
        (function waitForCommittedRender(attempt) {
          requestAnimationFrame(function() {
            var rootElement = document.getElementById('root');
            if (rootElement && rootElement.innerHTML.trim()) {
              window.parent.postMessage({ type: 'preview-rendered', status: 'success' }, '*');
              return;
            }
            if (attempt < 40) {
              setTimeout(function() { waitForCommittedRender(attempt + 1); }, 50);
              return;
            }
            window.parent.postMessage({type:'preview-error', error:{message:'Blank screen detected: the application rendered no visible content.'}}, '*');
            window.parent.postMessage({ type: 'preview-rendered', status: 'blank' }, '*');
          });
        })(0);
      } else {
        document.getElementById('root').innerHTML = '<div style="padding:40px;text-align:center;color:#71717a;font-family:Inter,sans-serif;"><p style="font-size:18px;margin-bottom:8px;">No App Component Found</p><p style="font-size:14px;">Make sure src/App.jsx exports a default component.</p></div>';
        setTimeout(function() {
          window.parent.postMessage({ type: 'preview-rendered', status: 'no-app' }, '*');
        }, 50);
      }
    } catch(e) {
      window.parent.postMessage({type:'preview-error', error:{message: e.message}}, '*');
      window.parent.postMessage({type:'preview-rendered', status: 'error'}, '*');
      document.getElementById('root').innerHTML = '<div style="padding:24px;color:#ef4444;font-family:monospace;font-size:14px;background:#18181b;min-height:100vh"><h2 style="margin-bottom:8px">Boot Error</h2><pre style="white-space:pre-wrap;color:#a1a1aa">' + e.message + '</pre></div>';
    }
  <\/script>
</body>
</html>`;
}

function transformFileContent(file) {
  let content = cleanSourceCode(file.content || '');
  const namedExports = [];

  // Type-only module syntax has no browser runtime representation and cannot
  // remain inside the preview module wrapper.
  content = content
    .replace(/import\s+type\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*/g, '')
    .replace(/export\s+type\s*\{[^}]*\}(?:\s+from\s+['"][^'"]+['"])?;?\s*/g, '')
    .replace(/(?:export\s+)?type\s+\w+(?:\s*<[^;=]+>)?\s*=\s*[\s\S]*?;\s*/g, '')
    .replace(/(?:export\s+)?interface\s+\w+(?:\s+extends\s+[^\{]+)?\s*\{[\s\S]*?\}\s*/g, '');

  // Remove CSS imports
  content = content.replace(/import\s+['"][^'"]*\.css['"];?\s*/g, '');

  // Preview documents cannot change location.pathname; read the virtual path.
  content = content.replace(/\b(?:window\.)?location\.pathname\b/g, 'window.__veavePathname()');

  // Handle: import confetti from 'canvas-confetti'
  content = content.replace(
    /import\s+.*?\s+from\s+['"]canvas-confetti['"];?/g,
    'var confetti = function() {};'
  );

  // Handle: import React from 'react'
  content = content.replace(
    /import\s+React\s*,?\s*(?:\{([^}]*)\})?\s+from\s+['"]react['"];?/g,
    (_, named) => {
      let result = 'var React = window.React;\n';
      if (named) {
        const names = named.split(',').map((n) => n.trim()).filter(Boolean);
        names.forEach((entry) => {
          const parts = entry.split(/\s+as\s+/i);
          result += `var ${parts[1] || parts[0]} = React.${parts[0]};\n`;
        });
      }
      return result;
    }
  );

  // Handle: import { useState, useEffect } from 'react'
  content = content.replace(
    /import\s+\{([^}]+)\}\s+from\s+['"]react['"];?/g,
    (_, imports) => {
      const names = imports.split(',').map((n) => n.trim()).filter(Boolean);
      return names.map((entry) => {
        const parts = entry.split(/\s+as\s+/i);
        return `var ${parts[1] || parts[0]} = React.${parts[0]};`;
      }).join('\n');
    }
  );

  // Handle: import ReactDOM from 'react-dom/client' or 'react-dom'
  content = content.replace(
    /import\s+\w+\s+from\s+['"]react-dom(?:\/client)?['"];?/g,
    'var ReactDOMClient = window.ReactDOM;'
  );

  // Handle: import { ... } from 'lucide-react'
  content = content.replace(
    /import\s+\{([^}]+)\}\s+from\s+['"]lucide-react['"];?/g,
    (_, imports) => {
      const icons = imports.split(',').map((n) => n.trim()).filter(Boolean);
      return icons
        .map(
          (entry) => {
            const parts = entry.split(/\s+as\s+/i);
            return `var ${parts[1] || parts[0]} = window.__lucideIcon('${parts[0]}');`;
          }
        )
        .join('\n');
    }
  );

  // Handle wildcard or default import from lucide-react: import * as Lucide from 'lucide-react'
  content = content.replace(
    /import\s+(?:\*\s+as\s+(\w+)|(\w+))\s+from\s+['"]lucide-react['"];?/g,
    (_, m1, m2) => `var ${m1 || m2} = new Proxy({}, { get: function(_, prop) { return window.__lucideIcon(prop); } });`
  );

  // GSAP is loaded as a global script in the preview (window.gsap, window.ScrollTrigger).
  content = content.replace(
    /import\s+\{([^}]+)\}\s+from\s+['"]gsap(?:\/[\w./-]*)?['"];?/g,
    (_, imports) => imports.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
      const parts = entry.split(/\s+as\s+/i).map((p) => p.trim());
      return `var ${parts[1] || parts[0]} = window['${parts[0]}'] || (window.gsap && window.gsap['${parts[0]}']);`;
    }).join('\n')
  );
  content = content.replace(
    /import\s+(\w+)\s+from\s+['"]gsap(\/[\w./-]*)?['"];?/g,
    (_, name, sub) => `var ${name} = ${sub ? `window['${sub.split('/').pop().replace(/\.js$/, '')}'] || ` : ''}window.gsap;`
  );

  // Framer Motion is loaded as a global script in the preview (window.Motion). If the script could not load
  // (offline), motion.* renders plain elements and AnimatePresence renders its children so the page still shows.
  content = content.replace(
    /import\s+\{([^}]+)\}\s+from\s+['"](?:framer-motion|motion\/react)['"];?/g,
    (_, imports) => imports.split(',').map((entry) => entry.trim()).filter((entry) => entry && !/^type\s+/i.test(entry)).map((entry) => {
      const parts = entry.split(/\s+as\s+/i).map((p) => p.trim());
      const name = parts[0];
      const local = parts[1] || name;
      let fallback = 'function() { return null; }';
      if (name === 'motion') fallback = 'new Proxy({}, { get: function(_, tag) { return function(props) { var p = Object.assign({}, props); ["initial","animate","exit","transition","whileHover","whileTap","whileInView","whileFocus","whileDrag","variants","layout","layoutId","viewport","drag"].forEach(function(k) { delete p[k]; }); return React.createElement(tag, p); }; } })';
      else if (name === 'AnimatePresence') fallback = 'function(props) { return props.children; }';
      else if (name === 'useReducedMotion') fallback = 'function() { return false; }';
      return `var ${local} = (window.Motion && window.Motion['${name}']) || ${fallback};`;
    }).join('\n')
  );
  content = content.replace(
    /import\s+\*\s+as\s+(\w+)\s+from\s+['"](?:framer-motion|motion\/react)['"];?/g,
    (_, name) => `var ${name} = window.Motion || {};`
  );

  // Handle react-router-dom from the local preview runtime.
  content = content.replace(
    /import\s+\{([^}]+)\}\s+from\s+['"]react-router-dom['"];?/g,
    (_, imports) => `window.__usesReactRouter = true;\n` + imports.split(',').map((entry) => {
      const parts = entry.trim().split(/\s+as\s+/i);
      return `var ${parts[1] || parts[0]} = window.ReactRouterDOM['${parts[0]}'];`;
    }).join('\n')
  );
  content = content.replace(
    /import\s+(\w+)\s+from\s+['"]react-router-dom['"];?/g,
    (_, name) => `window.__usesReactRouter = true;\nvar ${name} = window.ReactRouterDOM;`
  );

  // Provide the carousel hook used by generated clones without loading remote packages.
  content = content.replace(
    /import\s+(\w+)\s+from\s+['"]embla-carousel-react['"];?/g,
    (_, name) => `var ${name} = function() { return [function() {}, { scrollPrev: function() {}, scrollNext: function() {}, canScrollPrev: function() { return true; }, canScrollNext: function() { return true; }, on: function() {}, off: function() {} }]; };`
  );

  // Handle: import * as NS from './relative/path'
  content = content.replace(
    /import\s+\*\s+as\s+([\w$]+)\s+from\s+['"](\.[^'"]+)['"];?/g,
    (_, name, path) => `var ${name} = window.__require('${resolveModulePath(file.path, path)}') || {};`
  );

  // Handle: import Default, { A, B as C } from './relative/path'  and  import Default, * as NS from './relative/path'
  content = content.replace(
    /import\s+([\w$]+)\s*,\s*(?:\*\s+as\s+([\w$]+)|\{([^}]*)\})\s+from\s+['"](\.[^'"]+)['"];?/g,
    (_, def, ns, imports, path) => {
      const resolved = resolveModulePath(file.path, path);
      const mod = `__imp_${def}`;
      let result = `var ${mod} = window.__require('${resolved}') || {};\nvar ${def} = ${mod}.default || ${mod};\n`;
      if (ns) result += `var ${ns} = ${mod};\n`;
      else {
        (imports || '').split(',').map((e) => e.trim()).filter((e) => e && !/^type\s+/i.test(e)).forEach((entry) => {
          const parts = entry.split(/\s+as\s+/i).map((p) => p.trim());
          result += `var ${parts[1] || parts[0]} = ${mod}['${parts[0]}'] || ${mod}.default;\n`;
        });
      }
      return result;
    }
  );

  // Handle: import DefaultExport from './relative/path'
  content = content.replace(
    /import\s+([\w$]+)\s+from\s+['"](\.[^'"]+)['"];?/g,
    (_, name, path) => {
      return `var __mod_${name} = window.__require('${resolveModulePath(file.path, path)}');\nvar ${name} = __mod_${name} && (__mod_${name}.default || __mod_${name});`;
    }
  );

  // Handle: import { A, B } from './relative/path'
  content = content.replace(
    /import\s+\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"];?/g,
    (_, imports, path) => {
      const resolved = resolveModulePath(file.path, path);
      const names = imports.split(',').map((entry) => entry.trim()).filter((entry) => entry && !/^type\s+/i.test(entry)).map((entry) => {
        const parts = entry.split(/\s+as\s+/i);
        return { imported: parts[0], local: parts[1] || parts[0] };
      });
      if (!names.length) return '';
      let result = `var __imp_${names[0].local} = window.__require('${resolved}') || {};\n`;
      names.forEach(({ imported, local }) => {
        result += `var ${local} = __imp_${names[0].local}['${imported}'] || __imp_${names[0].local}.default;\n`;
      });
      return result;
    }
  );

  // Handle any remaining imports (npm packages - just stub them)
  content = content.replace(
    /import\s+(?:\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s+from\s+['"][^'"]+['"];?/g,
    '// [import removed - not available in preview]'
  );

  // Handle: export default function Name
  const modulePath = file.path.replace(/\.(?:jsx?|tsx?)$/, '');
  let exportedName = null;

  // Handle re-exports: export { default } from './x', export { A as B } from './x', export * from './x'.
  // These must run before the plain `export { ... }` handler, which would strip the braces and leave a dangling `from`.
  let reExportIndex = 0;
  content = content.replace(
    /export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?/g,
    (_, entries, source) => {
      if (!source.startsWith('.')) return '';
      const id = reExportIndex++;
      const mod = `__reexp_${id}`;
      let result = `var ${mod} = window.__require('${resolveModulePath(file.path, source)}') || {};\n`;
      entries.split(',').map((entry) => entry.trim()).filter((entry) => entry && !/^type\s+/i.test(entry)).forEach((entry, index) => {
        const parts = entry.split(/\s+as\s+/i).map((part) => part.trim());
        const imported = parts[0];
        const exported = parts[1] || parts[0];
        const local = `${mod}_${index}`;
        result += `var ${local} = ${mod}['${imported}']${imported === 'default' ? '' : ` || ${mod}.default`};\n`;
        if (exported === 'default') exportedName = local;
        else namedExports.push({ local, exported });
      });
      return result;
    }
  );
  content = content.replace(
    /export\s*\*\s*from\s*['"]([^'"]+)['"]\s*;?/g,
    (_, source) => {
      if (!source.startsWith('.')) return '';
      const id = reExportIndex++;
      const mod = `__reexp_${id}`;
      return `var ${mod} = window.__require('${resolveModulePath(file.path, source)}') || {};\nObject.keys(${mod}).forEach(function (key) { if (key !== 'default') { (window.__reexports = window.__reexports || {})[key] = ${mod}[key]; } });\n`;
    }
  );

  content = content.replace(
    /export\s+default\s+function\s+([\w$]+)/g,
    (_, name) => {
      exportedName = name;
      return `function ${name}`;
    }
  );

  // Handle: export default class Name
  content = content.replace(
    /export\s+default\s+class\s+([\w$]+)/g,
    (_, name) => {
      exportedName = name;
      return `class ${name}`;
    }
  );

  // Handle: const Name = ... ; export default Name;
  content = content.replace(/export\s+default\s+([\w$]+)\s*;/g, (_, name) => {
    exportedName = name;
    return `// default export: ${name}`;
  });

  // Handle: export default (arrow function or expression)
  if (!exportedName) {
    content = content.replace(/export\s+default\s+/, () => {
      exportedName = '__default_' + modulePath.replace(/[^a-zA-Z0-9]/g, '_');
      return `var ${exportedName} = `;
    });
  }

  // Handle: export const/function (named exports)
  content = content.replace(
    /export\s+(const|let|var|function)\s+([\w$]+)/g,
    (_, keyword, name) => {
      namedExports.push({ local: name, exported: name });
      return `${keyword} ${name}`;
    }
  );

  // Handle runtime export lists after declarations: export { Foo, Bar as Baz }.
  content = content.replace(/export\s*\{([^}]+)\}\s*;?/g, (_, entries) => {
    entries.split(',').map((entry) => entry.trim()).filter(Boolean).forEach((entry) => {
      if (/^type\s+/i.test(entry)) return;
      const parts = entry.split(/\s+as\s+/i);
      namedExports.push({ local: parts[0].trim(), exported: (parts[1] || parts[0]).trim() });
    });
    return '';
  });

  // Auto-detect component name if no export found
  if (!exportedName) {
    const fnMatch = content.match(/(?:function|const)\s+([\w$]+)\s*[\(=]/);
    if (fnMatch) exportedName = fnMatch[1];
  }

  // Register module
  const registeredExports = [];
  if (exportedName) {
    registeredExports.push(`default: typeof ${exportedName} !== 'undefined' ? ${exportedName} : null`);
  }
  namedExports.forEach(({ local, exported }) => {
    registeredExports.push(`'${exported}': typeof ${local} !== 'undefined' ? ${local} : null`);
  });
  const registration = `\nwindow.__modules['${modulePath}'] = { ${registeredExports.join(', ')} };`;

  content += registration;
  return content;
}

function resolveModulePath(currentFile, importPath) {
  const currentDir = currentFile.split('/').slice(0, -1).join('/');
  const parts = importPath.replace(/\.(?:jsx?|tsx?)$/, '').split('/');
  const currentParts = currentDir.split('/').filter(Boolean);

  const resolved = [...currentParts];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.join('/');
}

function sortFilesByDependency(files) {
  const byModulePath = new Map(files.map((file) => [file.path.replace(/\.(?:jsx?|tsx?)$/, ''), file]));
  const roots = [...files].sort((a, b) => {
    const aIsApp = /(^|\/)app\.(?:jsx?|tsx?)$/i.test(a.path);
    const bIsApp = /(^|\/)app\.(?:jsx?|tsx?)$/i.test(b.path);
    if (aIsApp !== bIsApp) return aIsApp ? 1 : -1;
    return a.path.localeCompare(b.path);
  });
  const state = new Map();
  const ordered = [];

  const visit = (file) => {
    const status = state.get(file.path);
    if (status === 'visited' || status === 'visiting') return;
    state.set(file.path, 'visiting');

    const dependencies = [];
    const importRegex = /import\s+(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;
    let match;
    while ((match = importRegex.exec(file.content || '')) !== null) {
      const dependency = byModulePath.get(resolveModulePath(file.path, match[1]));
      if (dependency && dependency.path !== file.path) dependencies.push(dependency);
    }
    dependencies.sort((a, b) => a.path.localeCompare(b.path)).forEach(visit);

    state.set(file.path, 'visited');
    ordered.push(file);
  };

  roots.forEach(visit);
  return ordered;
}
