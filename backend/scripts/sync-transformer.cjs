// Keeps the backend's own copy of the frontend preview transformer current. The backend must be deployable
// without the frontend folder (e.g. in a container where only backend/ exists), so it ships this copy.
const fs = require('node:fs');
const path = require('node:path');
const src = path.resolve(__dirname, '../../frontend/src/utils/codeTransformer.js');
const dest = path.resolve(__dirname, '../src/vendor/codeTransformer.mjs');
if (fs.existsSync(src)) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest) || fs.readFileSync(src, 'utf8') !== fs.readFileSync(dest, 'utf8')) {
    fs.copyFileSync(src, dest);
    console.log('Synced codeTransformer.mjs from frontend');
  }
}

// The other way round: the visitor's audio choice is kept in the backend, and the frontend, which compiles previews in the browser, gets a copy.
const audio = path.resolve(__dirname, '../src/services/project/backgroundAudio');
const audioDest = path.resolve(__dirname, '../../frontend/src/utils/backgroundAudio.js');
if (fs.existsSync(path.dirname(audioDest))) {
  const copy = `// Written by backend/scripts/sync-transformer.cjs from backend/src/services/project/backgroundAudio. Do not edit it here.
const RUNTIME = ${JSON.stringify(fs.readFileSync(path.join(audio, 'runtime.js'), 'utf8'))};

${fs.readFileSync(path.join(audio, 'core.js'), 'utf8').replace('module.exports = (RUNTIME) =>', 'const create = (RUNTIME) =>')}
const { withBackgroundAudio } = create(RUNTIME);
export { withBackgroundAudio };
`;
  if (!fs.existsSync(audioDest) || fs.readFileSync(audioDest, 'utf8') !== copy) {
    fs.writeFileSync(audioDest, copy);
    console.log('Synced backgroundAudio.js to frontend');
  }
}
