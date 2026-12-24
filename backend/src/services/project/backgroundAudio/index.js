/** The visitor's audio choice for background videos: see core.js (adding it to a website) and runtime.js (what runs in the page). */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const RUNTIME = fs.readFileSync(path.join(__dirname, 'runtime.js'), 'utf8');
const CORE = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
const VERSION = createHash('sha1').update(RUNTIME).update(CORE).digest('hex').slice(0, 12);

module.exports = { ...require('./core')(RUNTIME), RUNTIME, VERSION };
