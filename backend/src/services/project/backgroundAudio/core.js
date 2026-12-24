/**
 * Gives a website with background video the visitor's audio choice (runtime.js). It is added where a website is BUILT (every preview,
 * publishing, the ZIP export), not to the saved files: every website gets it, also one made earlier, whichever way the video was added (the
 * section background, the AI, an uploaded file, YouTube), and nobody's page code changes.
 *
 * The browser compiles previews too: scripts/sync-transformer.cjs writes this file and runtime.js to frontend/src/utils/backgroundAudio.js.
 */
module.exports = (RUNTIME) => {
const NAME = 'veave-background-audio.js';
const FILE = `src/${NAME}`;

const CODE = /^(?!.*(?:^|\/)node_modules\/).*\.(?:jsx?|tsx?|html)$/;
const textOf = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : '');
// Any video at all: whether it is a background is decided in the page, where its real settings are known (they may come from data or props).
const hasBackgroundVideo = (files) => files.some((file) => CODE.test(file.path) && /<video\b|createElement\(\s*['"]video|data-veave-bg=|youtube(?:-nocookie)?\.com\/embed\/[^"'`\s]*autoplay=1/i.test(textOf(file)));

/** The module that starts the site: the one index.html names, or the usual names. */
function entryOf(files) {
  const named = /<script\b[^>]*\bsrc=["']\/?(?:\.\/)?(src\/[^"'?]+)["']/i.exec(textOf(files.find((file) => file.path === 'index.html')))?.[1];
  return [named, 'src/main.jsx', 'src/main.tsx', 'src/main.js', 'src/main.ts', 'src/index.jsx', 'src/index.tsx', 'src/index.js'].map((name) => name && files.find((file) => file.path === name)).find((file) => textOf(file)) || null;
}

// An earlier build of this feature wrote a module into the saved files of a website; it must not run beside this one.
const LEGACY = 'src/veave-video-sound.js';
const withoutLegacy = (files) => (files.some((file) => file.path === LEGACY || /veave-video-sound/.test(/^src\/[^/]+$/.test(file.path) ? textOf(file) : ''))
  ? files.filter((file) => file.path !== LEGACY).map((file) => (/^src\/[^/]+$/.test(file.path) && textOf(file).includes('veave-video-sound') ? { ...file, content: file.content.replace(/^import ['"]\.\/veave-video-sound\.js['"];\r?\n/gm, '') } : file))
  : files);

/** The files to build: with the audio choice when the website has background video. Pure; adding it twice changes nothing. */
function withBackgroundAudio(input) {
  const files = withoutLegacy(input || []);
  if (!hasBackgroundVideo(files)) return files;
  const entry = entryOf(files);
  if (!entry) return files;
  const depth = entry.path.split('/').length - 2;
  const line = `import '${depth ? '../'.repeat(depth) : './'}${NAME}';\n`;
  return [
    ...files.filter((file) => file.path !== FILE).map((file) => (file === entry && !file.content.includes(NAME) ? { ...file, content: line + file.content } : file)),
    { path: FILE, content: RUNTIME, language: 'javascript' }
  ];
}

return { withBackgroundAudio, hasBackgroundVideo, FILE };
};
