/**
 * The rules every container of the validation / build pipeline is started with, and the housekeeping around them. One place, so a
 * container started for a package cache or a proxy gets the same limits as the one that builds the site.
 *
 * The network layout is NOT decided here (executionRunner keeps its own: an internal network with a registry proxy for the install step,
 * no network at all for everything else).
 */
const fs = require('node:fs');
const path = require('node:path');

const SECCOMP_FILE = path.join(__dirname, '../../../runner/seccomp.json');
const LABEL = 'veave.sandbox';
const mb = (value) => value * 1024 * 1024;
const int = (value, fallback) => (Number.isInteger(Number.parseInt(value, 10)) && Number.parseInt(value, 10) > 0 ? Number.parseInt(value, 10) : fallback);

/** The seccomp profile to use: VEAVE_SECCOMP_PROFILE ("default" keeps Docker's own), else the one shipped with the runner. */
function seccompOption() {
  const configured = String(process.env.VEAVE_SECCOMP_PROFILE || '').trim();
  if (configured.toLowerCase() === 'default') return null;
  const file = configured || SECCOMP_FILE;
  return fs.existsSync(file) ? `seccomp=${file}` : null;
}

/**
 * The flags that make a container powerless: no capabilities, no new privileges, a read-only root, the profile above, an explicit
 * unprivileged user, no swap, a limit on memory, processes, open files and the size of any file it writes, no stored logs (its output is
 * read from the attached stream), and the image is never pulled from anywhere (only the one that was checked to be there is run).
 */
function hardenedFlags({ memory = '2g', cpus = '2', pids = 256, user = 'pwuser', tmp = [], shm = null, runId = '' } = {}) {
  const security = seccompOption();
  const apparmor = String(process.env.VEAVE_APPARMOR_PROFILE || '').trim();
  const flags = [
    '--pull=never', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    ...(security ? ['--security-opt', security] : []),
    ...(apparmor ? ['--security-opt', `apparmor=${apparmor}`] : []),
    '--user', user,
    `--memory=${memory}`, `--memory-swap=${memory}`, `--cpus=${cpus}`, `--pids-limit=${pids}`,
    '--ulimit', `nofile=${int(process.env.VEAVE_RUNNER_NOFILE, 8192)}:${int(process.env.VEAVE_RUNNER_NOFILE, 8192)}`,
    '--ulimit', `fsize=${mb(int(process.env.VEAVE_RUNNER_MAX_FILE_MB, 512))}:${mb(int(process.env.VEAVE_RUNNER_MAX_FILE_MB, 512))}`,
    '--ulimit', 'core=0:0',
    '--log-driver', 'none',
    '--label', `${LABEL}=1`, '--label', `veave.created=${Math.floor(Date.now() / 1000)}`
  ];
  if (runId) flags.push('--label', `veave.run=${runId}`);
  if (shm) flags.push(`--shm-size=${shm}`);
  tmp.forEach((spec) => flags.push('--tmpfs', spec));
  return flags;
}

/** `docker volume create` options: the volume is labelled with the run and the time, so a leftover one can be recognised and removed. */
function volumeOptions({ runId = '' } = {}) {
  return ['--label', `${LABEL}=1`, '--label', `veave.created=${Math.floor(Date.now() / 1000)}`, ...(runId ? ['--label', `veave.run=${runId}`] : [])];
}

/**
 * Is the workspace volume still within its size limit? (A volume has no quota of its own, and a tmpfs volume would lose its content
 * between the install and the build container, so the size is measured after the step that fills it.)
 */
async function workspaceWithinLimit({ docker, image, volume, limitMb = int(process.env.VEAVE_WORKSPACE_LIMIT_MB, 3072) }) {
  const script = `let total=0;const walk=(d)=>{for(const e of require('fs').readdirSync(d,{withFileTypes:true})){const p=d+'/'+e.name;try{if(e.isDirectory())walk(p);else if(e.isFile())total+=require('fs').statSync(p).size}catch{}}};walk('/workspace');console.log(total);`;
  const outcome = await docker(['run', '--rm', '--network', 'none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pull=never', '--memory=256m', '--pids-limit=32', '--log-driver', 'none',
    '--user', 'pwuser', '--mount', `type=volume,source=${volume},target=/workspace,readonly`, '--entrypoint', 'node', image, '-e', script], { timeout: 60000 });
  const bytes = Number.parseInt(String(outcome.output).trim().split('\n').pop(), 10);
  if (outcome.code !== 0 || !Number.isFinite(bytes)) return { ok: true, bytes: null }; // not measurable: the timeouts still apply
  return { ok: bytes <= mb(limitMb), bytes, limitMb };
}

/**
 * Collects what a container prints without keeping all of it: the lines that carry a result or an event are always kept (they are what
 * the pipeline reads); everything else (build output, warnings, a runaway log) is kept up to `noiseLimit` bytes, then dropped.
 */
function createOutputCollector({ hardLimit, noiseLimit = mb(int(process.env.VEAVE_RUNNER_LOG_LIMIT_MB, 4)), onLine = null } = {}) {
  const kept = [];
  let pending = '';
  let total = 0;
  let noise = 0;
  let droppedNoise = 0;
  const keepLine = (line) => {
    const important = line.startsWith('VEAVE_RESULT ') || line.startsWith('VEAVE_EVENT ');
    if (important) { kept.push(line); onLine?.(line); return; }
    if (noise + line.length + 1 > noiseLimit) { droppedNoise += line.length + 1; return; }
    noise += line.length + 1; kept.push(line);
  };
  return {
    /** Returns false when the hard limit is passed (the caller stops the container). */
    push(chunk) {
      const text = chunk.toString();
      total += text.length;
      if (hardLimit && total > hardLimit) return false;
      pending += text;
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) { keepLine(pending.slice(0, newline)); pending = pending.slice(newline + 1); }
      // A line with no end that grows without limit is noise too.
      if (pending.length > noiseLimit && !pending.startsWith('VEAVE_RESULT ') && !pending.startsWith('VEAVE_EVENT ')) { droppedNoise += pending.length; pending = ''; }
      return true;
    },
    text() { return `${kept.join('\n')}${pending ? `\n${pending}` : ''}${droppedNoise ? `\n[${droppedNoise} bytes of output were dropped]` : ''}`; },
    get dropped() { return droppedNoise; }
  };
}

/**
 * Removes what an earlier run left behind (the server was stopped while it ran, the Docker CLI was killed): containers, volumes and
 * networks that carry the sandbox label or the old name prefix and are older than `maxAgeMs`. Never touches the package caches.
 */
async function sweepStale({ docker, maxAgeMs = 60 * 60 * 1000, now = Date.now(), log = () => {} } = {}) {
  const removed = { containers: 0, volumes: 0, networks: 0 };
  const ageOf = (created) => now - created;
  try {
    // containers
    const ps = await docker(['ps', '-a', '--filter', 'name=veave-validation-', '--format', '{{.Names}}\t{{.CreatedAt}}'], { timeout: 20000 });
    for (const line of ps.output.split('\n').filter(Boolean)) {
      const [name, created] = line.split('\t');
      if (name && ageOf(Date.parse(String(created).replace(/ \+\d{4}.*$/, ''))) > maxAgeMs) { await docker(['rm', '-f', name], { timeout: 20000 }).catch(() => {}); removed.containers += 1; }
    }
    // volumes: named by the run (old runs have the prefix and no label)
    const volumes = await docker(['volume', 'ls', '-q', '--filter', 'name=veave-validation-'], { timeout: 20000 });
    for (const name of volumes.output.split('\n').map((item) => item.trim()).filter(Boolean)) {
      const info = await docker(['volume', 'inspect', '--format', '{{.CreatedAt}}', name], { timeout: 20000 });
      if (ageOf(Date.parse(info.output.trim())) > maxAgeMs) { await docker(['volume', 'rm', '-f', name], { timeout: 20000 }).catch(() => {}); removed.volumes += 1; }
    }
    // networks
    const networks = await docker(['network', 'ls', '--filter', 'name=veave-validation-', '--format', '{{.Name}}'], { timeout: 20000 });
    for (const name of networks.output.split('\n').map((item) => item.trim()).filter(Boolean)) {
      const info = await docker(['network', 'inspect', '--format', '{{.Created}}', name], { timeout: 20000 });
      if (ageOf(Date.parse(info.output.trim())) > maxAgeMs) { await docker(['network', 'rm', name], { timeout: 20000 }).catch(() => {}); removed.networks += 1; }
    }
    if (removed.containers + removed.volumes + removed.networks) log(`Removed leftovers of earlier validation runs: ${removed.containers} containers, ${removed.volumes} volumes, ${removed.networks} networks.`);
  } catch { /* housekeeping never stops a run */ }
  return removed;
}

module.exports = { hardenedFlags, volumeOptions, workspaceWithinLimit, createOutputCollector, sweepStale, seccompOption, LABEL, SECCOMP_FILE };
