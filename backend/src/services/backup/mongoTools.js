// Runs the MongoDB Database Tools (mongodump, mongorestore) as child processes: never through a shell, and never with a connection string
// on the command line (other users of the host could read it from the process list). The connection string goes into a temporary YAML
// file readable only by its owner and is passed with --config; the file is removed as soon as the tool exits.
//
// Two ways to reach the tools:
//   - native (default): the binaries from BACKUP_TOOLS_DIR, or from PATH. This is the production setup (mongodb-database-tools package).
//   - container: `docker exec` into a running container that has them (BACKUP_TOOLS_CONTAINER), for development machines where the tools
//     live only in the MongoDB container. The config file is written inside the container the same way (owner-only, then removed).
// The archive always travels through the tool's stdout (dump) or stdin (restore), so both modes behave the same.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process'); // looked up per call, so the tests can watch every command line
const { redact } = require('../../config/backupConfig');

class ToolError extends Error {
  constructor(message, { recoverable = true, code = 'BACKUP_TOOL_FAILED' } = {}) { super(message); this.name = 'ToolError'; this.code = code; this.recoverable = recoverable; }
}

const yamlQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

function binary(tools, name) {
  return tools.dir ? path.join(tools.dir, name) : name;
}

const PID_MARK = 'veave-tool-pid:';

/**
 * Runs a command. A run that was stopped (timeout or abort) is reported as stopped whatever its exit code: `docker exec` exits 0 when it is
 * sent SIGTERM, and the tool inside the container keeps running. So in container mode the tool announces its PID on stderr, and stopping
 * kills it inside the container too.
 */
function run(command, args, { input, stdout, timeoutMs, signal, container = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    let stderr = '';
    let out = stdout ? null : '';
    let timedOut = false;
    let stopped = false;
    let innerPid = null;
    const stop = (why) => {
      if (stopped) return;
      stopped = why;
      if (container && innerPid) childProcess.spawn('docker', ['exec', container, 'kill', '-TERM', String(innerPid)], { stdio: 'ignore' }).on('error', () => {});
      // Detach and drain the output: a stalled destination must not keep the stopped process's pipe (and this promise) open forever.
      if (stdout) { child.stdout.unpipe(stdout); child.stdout.resume(); }
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    };
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; stop('timeout'); }, timeoutMs) : null;
    const abort = () => stop('aborted');
    if (signal?.aborted) setImmediate(abort); else signal?.addEventListener('abort', abort, { once: true });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-20000);
      if (container && innerPid === null) {
        const match = new RegExp(`${PID_MARK}(\\d+)`).exec(stderr);
        if (match) { innerPid = Number(match[1]); if (stopped) { const why = stopped; stopped = false; stop(why); } }
      }
    });
    if (stdout) {
      child.stdout.on('error', () => {});
      child.stdout.pipe(stdout, { end: false });
    } else {
      child.stdout.on('data', (chunk) => { out = (out + chunk).slice(-200000); });
    }
    child.stdin.on('error', () => {}); // a tool that exits early closes its stdin; the exit code reports the real failure
    if (input && typeof input.pipe === 'function') input.pipe(child.stdin);
    else child.stdin.end(input ?? undefined);
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(new ToolError(error.code === 'ENOENT' ? `${command} was not found. Install the MongoDB Database Tools or set BACKUP_TOOLS_DIR / BACKUP_TOOLS_CONTAINER.` : `${command} could not start: ${error.message}`, { recoverable: false, code: 'BACKUP_TOOL_MISSING' }));
    });
    child.on('close', (code, killSignal) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const cleanErr = stderr.replace(new RegExp(`${PID_MARK}\\d+\\n?`, 'g'), '');
      resolve({ code, signal: killSignal, timedOut, stopped: stopped || null, stderr: redact(cleanErr), stdout: out });
    });
  });
}

/** Writes the tool config (connection string) where the tool can read it; returns { path, remove() }. */
async function writeToolConfig(tools, uri, workDir) {
  const body = `uri: ${yamlQuote(uri)}\n`;
  if (tools.container) {
    // Settings files left by a run that was killed (no cleanup ran) are removed once they are an hour old.
    const made = await run('docker', ['exec', '-i', tools.container, 'sh', '-c', 'umask 077; find /tmp -maxdepth 1 -name "veave-tools-*" -mmin +60 -exec rm -f {} + 2>/dev/null; f=$(mktemp /tmp/veave-tools-XXXXXXXX) && cat > "$f" && printf %s "$f"'], { input: body, timeoutMs: 60000 });
    const file = String(made.stdout || '').trim();
    if (made.code !== 0 || !file.startsWith('/tmp/veave-tools-')) throw new ToolError(`Could not prepare the tool settings in container ${tools.container}: ${made.stderr.trim()}`, { recoverable: false });
    return { path: file, remove: () => run('docker', ['exec', tools.container, 'rm', '-f', file], { timeoutMs: 60000 }).catch(() => {}) };
  }
  const dir = fs.mkdtempSync(path.join(workDir || os.tmpdir(), 'veave-tools-'));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `${crypto.randomBytes(6).toString('hex')}.yaml`);
  fs.writeFileSync(file, body, { mode: 0o600 });
  return { path: file, remove: async () => { fs.rmSync(dir, { recursive: true, force: true }); } };
}

function command(tools, name, args) {
  // In a container the tool is started through sh, which reports its PID (on stderr; stdout may carry the archive) and then becomes the tool.
  return tools.container
    ? { command: 'docker', args: ['exec', '-i', tools.container, 'sh', '-c', `echo "${PID_MARK}$$" >&2; exec "$@"`, 'sh', name, ...args], container: tools.container }
    : { command: binary(tools, name), args, container: null };
}

/** "100.19.1" from `mongodump --version`. */
async function toolsVersion(tools) {
  const { command: cmd, args, container } = command(tools, 'mongodump', ['--version']);
  const result = await run(cmd, args, { timeoutMs: 60000, container });
  const match = /mongodump version:\s*r?([0-9][0-9.]*)/.exec(`${result.stdout}\n${result.stderr}`);
  if (result.code !== 0 || !match) throw new ToolError(`Could not read the mongodump version: ${result.stderr.trim() || 'no output'}`, { recoverable: false, code: 'BACKUP_TOOL_MISSING' });
  return match[1];
}

/**
 * Streams a gzip archive of one database into `output` (a writable stream). Resolves with the tool's log on success; throws ToolError
 * when the tool fails, times out or is killed. The caller decides what the bytes are worth: an exit code of 0 proves nothing by itself.
 */
async function dump({ tools, uri, database, output, oplog = false, timeoutMs, workDir, signal }) {
  const config = await writeToolConfig(tools, uri, workDir);
  try {
    const args = [`--config=${config.path}`, '--archive', '--gzip', ...(oplog ? ['--oplog'] : [`--db=${database}`])];
    const { command: cmd, args: full, container } = command(tools, 'mongodump', args);
    const result = await run(cmd, full, { stdout: output, timeoutMs, signal, container });
    if (result.timedOut) throw new ToolError(`mongodump did not finish within ${Math.round(timeoutMs / 60000)} minutes and was stopped.`);
    if (result.stopped) throw new ToolError('mongodump was stopped before it finished.');
    if (result.code !== 0) throw new ToolError(`mongodump failed (exit ${result.code ?? result.signal}): ${lastLines(result.stderr)}`);
    return { log: result.stderr };
  } finally {
    await config.remove();
  }
}

/**
 * Restores the collections of `sourceDatabase` from a gzip archive (a readable stream) into `targetDatabase`. It never drops anything:
 * no --drop, and the caller has already proven the target database is empty. Throws ToolError on any failure.
 */
async function restore({ tools, uri, input, sourceDatabase, targetDatabase, timeoutMs, workDir, signal }) {
  const config = await writeToolConfig(tools, uri, workDir);
  try {
    const args = [
      `--config=${config.path}`, '--archive', '--gzip',
      `--nsInclude=${sourceDatabase}.*`, `--nsFrom=${sourceDatabase}.*`, `--nsTo=${targetDatabase}.*`,
      '--stopOnError', '--numInsertionWorkersPerCollection=2'
    ];
    const { command: cmd, args: full, container } = command(tools, 'mongorestore', args);
    const result = await run(cmd, full, { input, timeoutMs, signal, container });
    if (result.timedOut) throw new ToolError(`mongorestore did not finish within ${Math.round(timeoutMs / 60000)} minutes and was stopped.`);
    if (result.stopped) throw new ToolError('mongorestore was stopped before it finished.');
    if (result.code !== 0) throw new ToolError(`mongorestore failed (exit ${result.code ?? result.signal}): ${lastLines(result.stderr)}`);
    const failed = /(\d+) document\(s\) failed to restore/.exec(result.stderr);
    if (failed && Number(failed[1]) > 0) throw new ToolError(`mongorestore reported ${failed[1]} document(s) that failed to restore.`, { recoverable: false });
    return { log: result.stderr };
  } finally {
    await config.remove();
  }
}

const lastLines = (text) => String(text || '').trim().split('\n').slice(-5).join(' | ') || 'no output';

module.exports = { dump, restore, toolsVersion, ToolError };
