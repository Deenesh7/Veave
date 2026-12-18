const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validateFilePaths } = require('./generationPipeline');
const dependencyCache = require('./dependencyCache');
const sandbox = require('./dockerSandbox');

// The worker returns the built site inside its result line (base64), so the limit must exceed 1.4x the artifact limit.
const OUTPUT_LIMIT = Number.parseInt(process.env.VEAVE_WORKER_OUTPUT_LIMIT_BYTES, 10) || 128 * 1024 * 1024;

function docker(args, { signal, onEvent, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { shell: false, windowsHide: true });
    // The lines that carry a result or an event are always kept; everything else (build output, a runaway log) only up to a few MB.
    const collector = sandbox.createOutputCollector({
      hardLimit: OUTPUT_LIMIT,
      onLine: (line) => { if (line.startsWith('VEAVE_EVENT ')) { try { onEvent?.(JSON.parse(line.slice(12))); } catch { /* Final result is authoritative. */ } } }
    });
    let failure;
    // A container is stopped by name: killing the Docker CLI only asks the container to stop, and a program that ignores that would run on.
    const named = args.includes('--name') ? args[args.indexOf('--name') + 1] : null;
    const fail = (error) => {
      failure = failure || error;
      if (named) { try { spawn('docker', ['rm', '-f', named], { shell: false, windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch { /* the cleanup at the end of the run removes it */ } }
      child.kill('SIGKILL');
    };
    const abort = () => fail(Object.assign(new Error('Validation cancelled'), { name: 'AbortError' }));
    const timer = setTimeout(() => fail(Object.assign(new Error(`Docker command timed out after ${timeout}ms`), { timedOut: true, timeoutMs: timeout })), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const take = (chunk) => { if (!collector.push(chunk)) fail(new Error('Worker output limit exceeded')); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error) => { failure = error; });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else resolve({ code, output: collector.text() });
    });
  });
}

// Installation is the only network-enabled phase. Disallow git/file/URL specs and
// non-registry lockfile URLs so npm cannot fetch code from the host/private network.
// npm runs the scripts of a package.json at install time and around `npm run`. Nothing may run at install (the install step has a
// network and the registry's packages are not trusted), and the only commands that run are the ones the pipeline asks for (build, preview)
// with nothing hooked in front of or behind them. The commands themselves must not fetch anything: the build has no network anyway, so
// a script that tries is refused early with a reason instead of failing later.
const INSTALL_HOOKS = new Set(['preinstall', 'install', 'postinstall', 'prepublish', 'prepublishOnly', 'prepare', 'preprepare', 'postprepare', 'prepack', 'postpack', 'dependencies']);
const FETCHING = /\b(?:curl|wget|nc|ncat|netcat|ssh|scp|sftp|ftp|telnet|powershell|pwsh)\b|https?:\/\/|\bnpx\b|\bnpm\s+(?:i|install|add|exec|x|update|publish)\b|\b(?:pnpm|yarn|bun|corepack)\b|\|\s*(?:ba|z)?sh\b/i;
function scriptsPolicy(pkg) {
  if (pkg.scripts === undefined) return;
  if (!pkg.scripts || typeof pkg.scripts !== 'object' || Array.isArray(pkg.scripts)) throw new Error('package.json "scripts" must be an object of commands.');
  for (const [name, command] of Object.entries(pkg.scripts)) {
    if (INSTALL_HOOKS.has(name)) throw new Error(`The "${name}" script runs automatically when packages are installed, which is not allowed. Remove it from package.json.`);
    if (/^(?:pre|post)/.test(name) && Object.prototype.hasOwnProperty.call(pkg.scripts, name.replace(/^(?:pre|post)/, ''))) throw new Error(`The "${name}" script would run by itself around "${name.replace(/^(?:pre|post)/, '')}", which is not allowed. Put the commands in "${name.replace(/^(?:pre|post)/, '')}" itself.`);
    if (typeof command !== 'string' || command.length > 2000 || FETCHING.test(command)) throw new Error(`The "${name}" script must be a plain build command that does not download anything (found: ${String(command).slice(0, 80)}).`);
  }
}

function dependencyPolicy(files) {
  const pkg = JSON.parse(files.find((file) => file.path === 'package.json')?.content || '{}');
  const specs = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
  for (const [name, version] of Object.entries(specs)) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) ||
        typeof version !== 'string' || !/^[\d\s.^~<>=|*xXv-]+$/.test(version)) {
      throw new Error(`Dependency ${name} must use an explicit npm registry version/range, not a URL, git, file or tag spec.`);
    }
  }
  scriptsPolicy(pkg);
  if (pkg.workspaces) throw new Error('Workspace dependencies require a dedicated runner; this runner supports a single npm project.');
  if (pkg.overrides || pkg.resolutions) throw new Error('Dependency overrides require a dedicated dependency policy.');
  for (const file of files.filter((item) => item.path === 'package-lock.json')) {
    const lock = JSON.parse(file.content);
    const inspect = (value) => {
      if (!value || typeof value !== 'object') return;
      for (const [key, entry] of Object.entries(value)) {
        if (key === 'resolved' && typeof entry === 'string') {
          const url = new URL(entry);
          if (url.origin !== 'https://registry.npmjs.org' || url.username || url.password) {
            throw new Error('Lockfile downloads must use https://registry.npmjs.org only.');
          }
        } else if (key === 'link' && entry) throw new Error('Linked dependencies are not supported.');
        else inspect(entry);
      }
    };
    inspect(lock);
  }
}

// What an earlier run left behind (the server was stopped while it ran) is removed: when the first run starts, then once every half hour.
let lastSweep = 0;
function sweepOnce() {
  if (Date.now() - lastSweep < 30 * 60 * 1000) return;
  lastSweep = Date.now();
  sandbox.sweepStale({ docker, log: () => {} }).catch(() => {});
}

function decodeVisualReference(value) {
  if (typeof value !== 'string') throw new Error('Screenshot reference must be a base64 data URL.');
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) throw new Error('Screenshot reference must be a PNG, JPEG, or WebP base64 data URL.');
  const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('Screenshot reference must be between 1 byte and 5 MiB.');
  const png = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
  const webp = buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  const expected = match[1] === 'image/png' ? png : match[1] === 'image/jpeg' ? jpeg : webp;
  if (!expected) throw new Error('Screenshot reference content does not match its declared image type.');
  return { buffer, mimeType: match[1] };
}

// mode "validate" (default): build + preview + browser checks, artifacts returned in the result (5 MB limit).
// mode "build": build only for publishing; the site is written to `outputDirectory` (mounted at /output).
async function executeProject(files, { signal, onEvent, visualReference, visualThreshold, mode: pipelineMode = 'validate', outputDirectory, viewports = null, maxRoutes = null } = {}) {
  const paths = validateFilePaths(files);
  if (paths.length) return { ok: false, diagnostics: paths };
  try { dependencyPolicy(files); }
  catch (error) { return { ok: false, blocked: true, diagnostics: [{ category: 'dependency-policy', path: 'package.json', message: error.message }] }; }
  const image = process.env.VEAVE_RUNNER_IMAGE || 'veave-validator:1';
  sweepOnce();
  let directory;
  let referenceDirectory;
  let resourcesCreated = false;
  let savingPackages = null;
  let activeMode = 'setup';
  const name = `veave-validation-${randomUUID()}`;
  const volume = `${name}-files`;
  const network = `${name}-network`;
  const proxy = `${name}-registry`;
  try {
    const available = await docker(['image', 'inspect', image], { signal });
    if (available.code !== 0) throw new Error(`Validation worker unavailable. Start Docker Desktop and run npm run runner:build in backend.\n${available.output}`);
    // The packages of the same package.json / lock file are restored from the cache instead of being installed again.
    const depsKey = dependencyCache.dependencyKey(files, image);
    const reuseDeps = pipelineMode !== 'build' && await dependencyCache.isReady({ docker, image, key: depsKey });
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'veave-validation-'));
    // mkdtemp makes the folder private (0700). The worker container runs as another user (pwuser) and must be able to read it.
    await fs.chmod(directory, 0o755);
    const dirs = new Set(files.map((file) => path.dirname(path.join(directory, file.path))));
    await Promise.all([...dirs].map((dir) => fs.mkdir(dir, { recursive: true, mode: 0o755 })));
    for (let index = 0; index < files.length; index += 64) {
      await Promise.all(files.slice(index, index + 64).map((file) => fs.writeFile(
        path.join(directory, file.path),
        file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content,
        { mode: 0o644 }
      )));
    }
    if (visualReference) {
      const decoded = decodeVisualReference(visualReference);
      referenceDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'veave-reference-'));
      await fs.chmod(referenceDirectory, 0o755);
      await fs.writeFile(path.join(referenceDirectory, 'reference-image'), decoded.buffer, { mode: 0o444 });
    }
    const created = await docker(['volume', 'create', ...sandbox.volumeOptions({ runId: name }), volume], { signal });
    if (created.code !== 0) throw new Error(created.output);
    resourcesCreated = true;
    if (!reuseDeps) {
    const net = await docker(['network', 'create', '--internal', '--label', `${sandbox.LABEL}=1`, '--label', `veave.run=${name}`, network], { signal });
    if (net.code !== 0) throw new Error(net.output);
    // The proxy is the one container with a route out. It is as powerless as the others, and it only tunnels to the npm registry.
    const proxyStart = await docker(['run', '-d', '--rm', '--name', proxy, '--network', 'bridge',
      ...sandbox.hardenedFlags({ memory: '64m', cpus: '0.5', pids: 32, runId: name }),
      '--entrypoint', 'node', image, '/runner/registryProxy.cjs'], { signal });
    if (proxyStart.code !== 0) throw new Error(proxyStart.output);
    const connected = await docker(['network', 'connect', '--alias', 'registry-proxy', network, proxy], { signal });
    if (connected.code !== 0) throw new Error(connected.output);
    }
    let installed;
    for (const mode of ['install', pipelineMode]) {
      activeMode = mode;
      const args = ['run', '--rm', '--name', name, '--init',
        ...sandbox.hardenedFlags({ memory: '2g', cpus: '2', pids: 256, shm: '256m', runId: name, tmp: ['/tmp:rw,nosuid,nodev,size=512m', '/home/pwuser:rw,nosuid,nodev,size=64m,uid=1000,gid=1000'] }),
        '--mount', `type=volume,source=${volume},target=/workspace`,
        '--network', mode === 'install' && !reuseDeps ? network : 'none'];
      if (mode === 'install' && reuseDeps) args.push('--mount', `type=volume,source=${dependencyCache.volumeFor(depsKey)},target=/deps,readonly`, '-e', 'VEAVE_DEPS_REUSE=1');
      if (mode === 'validate' && Array.isArray(viewports) && viewports.length) args.push('-e', `VEAVE_VIEWPORTS=${viewports.filter((name) => name === 'desktop' || name === 'mobile').join(',')}`);
      if (mode === 'validate' && Number.isInteger(maxRoutes) && maxRoutes >= 0) args.push('-e', `VEAVE_MAX_ROUTES=${maxRoutes}`);
      if (mode !== 'install') args.push('-e', `VEAVE_ARTIFACT_LIMIT_BYTES=${Number.parseInt(process.env.VEAVE_ARTIFACT_LIMIT_BYTES, 10) || 48 * 1024 * 1024}`);
      if (mode === 'install') args.push('--mount', `type=bind,source=${directory},target=/input,readonly`);
      if (mode === 'build') {
        if (!outputDirectory) throw new Error('Build mode needs an output directory.');
        args.push('--mount', `type=bind,source=${outputDirectory},target=/output`);
      }
      if (mode === 'validate' && referenceDirectory) {
        args.push('--mount', `type=bind,source=${referenceDirectory},target=/reference,readonly`,
          '-e', 'VEAVE_VISUAL_REFERENCE=/reference/reference-image',
          '-e', `VEAVE_VISUAL_THRESHOLD=${visualThreshold || process.env.SCREENSHOT_VISUAL_THRESHOLD || '0.82'}`);
      }
      args.push(image, mode);
      const outcome = await docker(args, { signal, onEvent, timeout: mode === 'install' ? 300000 : mode === 'build' ? 420000 : 960000 });
      const lines = outcome.output.split('\n').filter((item) => item.startsWith('VEAVE_RESULT '));
      if (lines.length !== 1) throw new Error(`Validation worker returned ${lines.length} result records (exit ${outcome.code}).\n${outcome.output}`);
      const result = JSON.parse(lines[0].slice(13));
      if (typeof result.ok !== 'boolean' || !Array.isArray(result.diagnostics) || !Array.isArray(result.checks)) {
        throw new Error('Invalid worker result schema');
      }
      if (!result.ok || outcome.code !== 0) return { ...result, ok: false, exitCode: outcome.code };
       const required = mode === 'install'
         ? ['install', 'dependencies']
         : mode === 'build' ? ['build', 'artifacts']
         : ['syntax', 'build', 'preview', 'browser', ...(referenceDirectory ? ['visual'] : []), 'artifacts'];
      if (required.some((name) => !result.checks.some((check) => check.name === name && check.status === 'passed'))) {
        throw new Error('Worker omitted a required validation stage.');
      }
      if (mode === 'install') {
        // What the packages filled the workspace with is measured before anything else runs in it.
        const size = await sandbox.workspaceWithinLimit({ docker, image, volume });
        if (!size.ok) return { ok: false, blocked: true, diagnostics: [{ category: 'resource-limit', stage: 'install', path: 'package.json', message: `The installed packages take ${Math.round(size.bytes / 1048576)} MB, more than the ${size.limitMb} MB allowed. Remove dependencies that are not needed.` }] };
        installed = result;
        if (!reuseDeps && pipelineMode !== 'build') savingPackages = dependencyCache.save({ docker, image, key: depsKey, workspaceVolume: volume, log: (message) => onEvent?.({ type: 'cache', message }) });
      } else return { ...result, checks: [...installed.checks, ...result.checks] };
    }
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    // Timeouts and an unavailable runner are environment problems, reported as such (never as a source error).
    if (error.timedOut) {
      return { ok: false, blocked: true, infrastructure: true, diagnostics: [{ category: 'timeout', stage: activeMode, timedOut: true, timeoutMs: error.timeoutMs, path: null, message: error.message }] };
    }
    return { ok: false, blocked: true, infrastructure: true, diagnostics: [{ category: 'infrastructure', stage: activeMode, path: null, message: error.message }] };
  } finally {
    // Remove by our unique name even if the docker CLI was cancelled or timed out.
    await (savingPackages || Promise.resolve()).catch(() => {});
    if (resourcesCreated) {
      await docker(['rm', '-f', name, proxy], { timeout: 10000 }).catch(() => {});
      await docker(['volume', 'rm', '-f', volume], { timeout: 10000 }).catch(() => {});
      await docker(['network', 'rm', network], { timeout: 10000 }).catch(() => {});
    }
    if (directory) await fs.rm(directory, { force: true, recursive: true });
    if (referenceDirectory) await fs.rm(referenceDirectory, { force: true, recursive: true });
  }
}

let dockerAvailabilityCache = { available: null, checkedAt: 0 };

async function isDockerAvailable() {
  const now = Date.now();
  if (dockerAvailabilityCache.available !== null && (now - dockerAvailabilityCache.checkedAt) < 15000) {
    return dockerAvailabilityCache.available;
  }
  try {
    const image = process.env.VEAVE_RUNNER_IMAGE || 'veave-validator:1';
    const result = await docker(['image', 'inspect', image], { timeout: 2000 });
    const available = result.code === 0;
    dockerAvailabilityCache = { available, checkedAt: now };
    return available;
  } catch {
    dockerAvailabilityCache = { available: false, checkedAt: now };
    return false;
  }
}

module.exports = { docker, executeProject, dependencyPolicy, scriptsPolicy, isDockerAvailable, decodeVisualReference };
