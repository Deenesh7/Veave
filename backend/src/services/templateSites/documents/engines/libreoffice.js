/**
 * LibreOffice (MPL-2.0), used as a program: it converts old Office files (.doc, .xls, .ppt) to the current formats so they can be read, and
 * draws a true picture of each slide (through PDF) for presentations. Not required: without it old files are refused with a clear message and
 * slide previews are drawn from the slide's content.
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

let found;
function command() { return process.env.SOFFICE_PATH || 'soffice'; }

function available() {
  if (process.env.DOCUMENT_LIBREOFFICE === 'off') return Promise.resolve(false);
  if (!found) found = new Promise((resolve) => execFile(command(), ['--version'], { timeout: 20000 }, (error) => resolve(!error)));
  return found;
}

const run = (args, timeout) => new Promise((resolve, reject) => execFile(command(), args, { timeout }, (error, stdout, stderr) => (error ? reject(new Error(String(stderr || error.message).slice(0, 300))) : resolve(stdout))));

/** `buffer` of type `from` ('ppt', 'doc', 'xls', 'pptx'...) converted to `to` ('pptx', 'docx', 'xlsx', 'pdf'). */
async function convert(buffer, from, to, { timeoutMs = 180000 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'veave-lo-'));
  try {
    await fs.writeFile(path.join(dir, `in.${from}`), buffer);
    // A private profile folder keeps parallel conversions (and a running desktop LibreOffice) from locking each other.
    await run([`-env:UserInstallation=file://${path.join(dir, 'profile')}`, '--headless', '--convert-to', to, '--outdir', dir, path.join(dir, `in.${from}`)], timeoutMs);
    return await fs.readFile(path.join(dir, `in.${to}`));
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

const OUTPUT_OF = { doc: 'docx', xls: 'xlsx', ppt: 'pptx' };

module.exports = { available, convert, OUTPUT_OF };
