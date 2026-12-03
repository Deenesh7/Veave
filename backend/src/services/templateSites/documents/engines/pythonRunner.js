/**
 * Talks to the Python extraction worker (backend/python/veave_extract.py) over stdin/stdout, one JSON line per request.
 * The worker keeps its models loaded between requests and is stopped after a quiet period. Three lanes keep a long layout analysis from
 * blocking quick requests: 'heavy' (Docling), 'ocr' (PaddleOCR) and 'light' (python-pptx, BeautifulSoup, health).
 */
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const logger = require('../../../../utils/logger');

const SCRIPT = path.join(__dirname, '../../../../../python/veave_extract.py');
const IDLE_MS = Number.parseInt(process.env.VEAVE_PYTHON_IDLE_MS, 10) || 5 * 60 * 1000;
const lanes = new Map();
let healthCache = null;

function pythonPath() {
  if (process.env.VEAVE_ENGINES_PYTHON === 'off') return null;
  if (process.env.VEAVE_PYTHON) return process.env.VEAVE_PYTHON;
  const venv = path.join(__dirname, '../../../../../python/.venv/bin/python');
  return fs.existsSync(venv) ? venv : 'python3';
}

const childEnv = () => ({ ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK: 'True', TOKENIZERS_PARALLELISM: 'false' });

class Lane {
  constructor(name) { this.name = name; this.child = null; this.pending = new Map(); this.next = 1; this.buffer = ''; this.idle = null; this.queue = Promise.resolve(); }

  start() {
    const python = pythonPath();
    if (!python) throw Object.assign(new Error('The Python engines are switched off.'), { code: 'ENGINE_OFF' });
    const child = spawn(python, [SCRIPT], { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let at;
      while ((at = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const waiting = this.pending.get(message.id);
        if (!waiting) continue;
        this.pending.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.ok) waiting.resolve(message.result); else waiting.reject(Object.assign(new Error(message.error || 'The Python engine failed.'), { code: 'ENGINE_FAILED' }));
      }
    });
    child.stderr.on('data', (chunk) => { if (process.env.VEAVE_PYTHON_DEBUG) logger.info(`[python:${this.name}] ${String(chunk).trim().slice(-400)}`); });
    const fail = (error) => {
      for (const waiting of this.pending.values()) { clearTimeout(waiting.timer); waiting.reject(error); }
      this.pending.clear();
      if (this.child === child) this.child = null;
    };
    child.on('error', (error) => fail(Object.assign(new Error(`The Python engine could not start: ${error.message}`), { code: 'ENGINE_UNAVAILABLE' })));
    child.on('exit', (code) => fail(Object.assign(new Error(`The Python engine stopped (exit ${code}).`), { code: 'ENGINE_FAILED' })));
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.unref?.();
    this.child = child;
    return child;
  }

  call(cmd, args, { timeoutMs = 120000, signal } = {}) {
    const run = () => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }));
      let child = this.child;
      try { child = child || this.start(); } catch (error) { return reject(error); }
      clearTimeout(this.idle);
      const id = this.next++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        reject(Object.assign(new Error(`The ${cmd} engine took too long.`), { code: 'ENGINE_TIMEOUT' }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const onAbort = () => { this.pending.delete(id); clearTimeout(timer); try { child.kill('SIGKILL'); } catch { /* gone */ } reject(Object.assign(new Error('Cancelled'), { code: 'CANCELLED' })); };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`, (error) => { if (error) { this.pending.delete(id); clearTimeout(timer); reject(Object.assign(new Error(error.message), { code: 'ENGINE_UNAVAILABLE' })); } });
    }).finally(() => {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => this.stop(), IDLE_MS);
      this.idle.unref?.();
    });
    // One request at a time per lane (the worker is a single loop).
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  stop() { clearTimeout(this.idle); const child = this.child; this.child = null; if (child) { try { child.kill(); } catch { /* gone */ } } }
}

const lane = (name) => { if (!lanes.has(name)) lanes.set(name, new Lane(name)); return lanes.get(name); };
const LANE_OF = { docling: 'heavy', paddleocr: 'ocr', pymupdf: 'heavy', pptx: 'light', html: 'light', health: 'light' };
const call = (cmd, args, options) => lane(LANE_OF[cmd] || 'light').call(cmd, args, options);

/** Which Python engines can be used right now: { python, engines: { docling: '2.x' | null, ... } }. Cached for a minute. */
function health({ refresh = false } = {}) {
  if (!refresh && healthCache && Date.now() - healthCache.at < 60000) return healthCache.value;
  const python = pythonPath();
  const value = new Promise((resolve) => {
    if (!python) return resolve({ python: null, engines: {} });
    execFile(python, [SCRIPT, 'health'], { env: childEnv(), timeout: 30000 }, (error, stdout) => {
      if (error) return resolve({ python: null, engines: {}, error: String(error.message).slice(0, 200) });
      try { resolve(JSON.parse(stdout.trim().split('\n').pop())); } catch { resolve({ python: null, engines: {} }); }
    });
  });
  healthCache = { at: Date.now(), value };
  return value;
}

async function has(engine) { const info = await health(); return Boolean(info.engines?.[engine]); }

function shutdown() { for (const item of lanes.values()) item.stop(); }
process.once('exit', shutdown);

module.exports = { call, health, has, shutdown, pythonPath };
